// ============================================================
// email_m.html 前端逻辑（Vite 入口模块）— 定制化回复版本
//
// 与参考项目的差异：
//   1. Unread / Read 的 Reply 都使用页面内“定制化邮件编辑界面”（Quill 富文本），
//      通过后端 /api/send-reply 直接发送，不再打开 Amazon Connect CCP 回复。
//   2. 顶部 Amazon Connect logo 打开的 CCP 仅用于电话 / Chat 实时渠道，
//      并用于座席登录（拿到 username/userId，供后端创建回复联系使用）。
//   3. 正在编辑但尚未发送的邮件会按 contactId 保存草稿，切换联系再切回可继续编辑。
//
// amazon-connect-streams 通过 CDN <script> 注入全局 connect
// Quill 通过 CDN <script> 注入全局 Quill
// ============================================================

// ============================================================
// 配置常量（CCP 初始化用；如需切换实例请修改这里）
// ============================================================
const instanceURL = "https://connect-us-2025.my.connect.aws/";
const instanceCCPURL = instanceURL + "ccp-v2/";
const instanceRegion = "us-west-2";
const loginURL = "";

const READ_PAGE_SIZE = 20;
const DRAFT_STORAGE_KEY = "connectEmailDrafts_v1";

// ============================================================
// 全局状态
// ============================================================
let currentAgentUsername = null;
let currentAgent = null;
let agentStateListenerAttached = false;
let ccpInitialized = false;
let ccpLoggedIn = false;

// 当前选中的联系
// { id, subject, type: "unread" | "read", customerEmail, systemEmail, agent, time }
let currentContact = null;

// Read（历史邮件）/ Unread（未读邮件）无限滚动状态
const readState = { page: 0, totalPages: 1, loading: false, initialized: false };
const unreadState = { page: 0, totalPages: 1, loading: false, initialized: false };

// 定制化回复编辑器状态
let currentQuill = null;
let editorOpen = false;
let draftSaveTimer = null;
let composeMode = "reply"; // "reply" | "forward"

// 当前联系已加载的邮件线程（供回复 / 转发引用原文）
let currentThread = [];

// 草稿：{ [contactId]: { to, cc, subject, body, open } }
let drafts = loadDrafts();

function $(id) {
  return document.getElementById(id);
}
function scrollToBottom(el) {
  el.scrollTop = el.scrollHeight;
}

// ============================================================
// 日志
// ============================================================
function logOutput(text) {
  const textarea = $("message");
  if (textarea) textarea.value += text + "\n";
  const logDisplay = $("logDisplay");
  if (logDisplay && textarea) {
    logDisplay.value = textarea.value;
    scrollToBottom(logDisplay);
  }
}
function clearOutput() {
  if ($("message")) $("message").value = "";
  if ($("logDisplay")) $("logDisplay").value = "";
}
function showLog() {
  const c = $("logContainer");
  c.classList.toggle("hidden");
  $("logContainer-btn").textContent = c.classList.contains("hidden")
    ? "日志"
    : "隐藏";
  if (!c.classList.contains("hidden")) {
    $("logDisplay").value = $("message").value;
    scrollToBottom($("logDisplay"));
  }
}

// ============================================================
// 工具
// ============================================================
function convertToLocalTime(ts) {
  if (!ts) return "-";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(
    d.getDate()
  )} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function escapeText(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ============================================================
// 草稿持久化（localStorage）
// ============================================================
function loadDrafts() {
  try {
    return JSON.parse(localStorage.getItem(DRAFT_STORAGE_KEY) || "{}") || {};
  } catch (e) {
    return {};
  }
}
function saveDrafts() {
  try {
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(drafts));
  } catch (e) {
    logOutput("草稿保存失败: " + (e && e.message ? e.message : e));
  }
}

// ============================================================
// CCP 初始化（页面加载执行一次，隐藏离屏；仅用于登录 + 电话/Chat 浮层）
// ============================================================
function subscribeToAgentEvents(agent) {
  currentAgent = agent;
  ccpLoggedIn = true;
  updateAuthButton();
  try {
    currentAgentUsername = agent.getConfiguration().username;
  } catch (e) {}
  logOutput("座席已登录: " + agent.getName());
  $("agentStatus").textContent = "已登录: " + agent.getName();

  populateAgentStates(agent);
  agent.onStateChange(() => updateAgentStateSelect(agent));
  agent.onRefresh(() => updateAgentStateSelect(agent));
}

function populateAgentStates(agent) {
  const sel = $("agentStateSelect");
  const wrap = $("agentStateWrap");
  if (!sel || !wrap) return;

  let states = [];
  try {
    states = agent.getAgentStates() || [];
  } catch (e) {
    logOutput("获取座席状态列表失败: " + (e && e.message ? e.message : e));
  }

  sel.innerHTML = "";
  states.forEach((s) => {
    const opt = document.createElement("option");
    opt.value = s.name;
    opt.textContent = s.name;
    sel.appendChild(opt);
  });

  wrap.classList.remove("hidden");
  wrap.classList.add("flex");

  if (!agentStateListenerAttached) {
    agentStateListenerAttached = true;
    sel.addEventListener("change", onAgentStateSelect);
  }
  updateAgentStateSelect(agent);
}

function updateAgentStateSelect(agent) {
  const sel = $("agentStateSelect");
  if (!sel) return;
  let st = null;
  try {
    st = agent.getState();
  } catch (e) {
    return;
  }
  const name = st ? st.name : "";
  const type = st ? st.type : "";

  const exists = Array.from(sel.options).some((o) => o.value === name);
  Array.from(sel.options).forEach((o) => {
    if (o.dataset.system === "1" && o.value !== name) o.remove();
  });
  if (!exists && name) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    opt.dataset.system = "1";
    sel.appendChild(opt);
  }
  sel.value = name;

  const dot = $("agentStateDot");
  if (dot) {
    let color = "bg-gray-300";
    if (type === connect.AgentStateType.ROUTABLE) color = "bg-green-400";
    else if (type === connect.AgentStateType.NOT_ROUTABLE) color = "bg-amber-400";
    else if (type === connect.AgentStateType.OFFLINE) color = "bg-gray-400";
    else if (type === connect.AgentStateType.ERROR) color = "bg-red-500";
    else if (name && name !== "Offline") color = "bg-blue-400";
    dot.className = "w-2 h-2 rounded-full " + color;
    dot.title = "座席状态: " + (name || "-");
  }
}

function onAgentStateSelect() {
  const sel = $("agentStateSelect");
  if (!sel || !currentAgent) return;
  const targetName = sel.value;
  let target = null;
  try {
    target = (currentAgent.getAgentStates() || []).find(
      (s) => s.name === targetName
    );
  } catch (e) {}
  if (!target) {
    updateAgentStateSelect(currentAgent);
    return;
  }
  currentAgent.setState(target, {
    success: () => logOutput("座席状态已切换为: " + target.name),
    failure: (err) => {
      logOutput(
        "座席状态切换失败: " + (err && err.message ? err.message : String(err))
      );
      updateAgentStateSelect(currentAgent);
    },
  });
}

function initCcp() {
  if (ccpInitialized) return;
  ccpInitialized = true;
  window.localStorage.removeItem("connectPopupManager::connect::loginPopup");
  try {
    connect.agentApp.initApp("ccp", "container-div", instanceCCPURL, {
      style: "width:100%; height:100%;",
      ccpParams: {
        loginPopup: true,
        loginPopupAutoClose: true,
        ...(loginURL ? { loginUrl: loginURL } : {}),
        region: instanceRegion,
        softphone: { allowFramedSoftphone: true, disableRingtone: false },
        pageOptions: {
          enableAudioDeviceSettings: true,
          enablePhoneTypeSettings: true,
        },
        ccpAckTimeout: 5000,
        ccpSynTimeout: 3000,
        ccpLoadTimeout: 10000,
      },
    });
    connect.agent(subscribeToAgentEvents);
    connect.contact(subscribeToContactEvents);
  } catch (err) {
    logOutput("CCP初始化失败: " + JSON.stringify(err));
  }
}

// ============================================================
// 联系事件订阅：电话 / Chat 进线浮层显示 CCP；邮件渠道不触发
// ============================================================
function isRealtimeContact(type) {
  return (
    type === connect.ContactType.VOICE ||
    type === connect.ContactType.CHAT ||
    type === connect.ContactType.QUEUE_CALLBACK
  );
}

function subscribeToContactEvents(contact) {
  let type = "";
  try {
    type = contact.getType();
  } catch (e) {}
  if (!isRealtimeContact(type)) {
    logOutput("联系接入(非实时渠道，跳过浮层): " + type);
    return;
  }
  logOutput("实时联系接入: " + type + " / " + contact.getContactId());

  let acwTriggered = false;
  const showFloat = () => {
    const host = $("ccpHost");
    if (
      !host.classList.contains("ccp-float") ||
      host.classList.contains("ccp-hidden")
    ) {
      showCcpFloat();
    }
  };
  contact.onConnecting(showFloat);
  contact.onIncoming(showFloat);
  contact.onConnected(showFloat);
  contact.onACW(() => {
    acwTriggered = true;
    logOutput("联系进入 ACW: " + contact.getContactId());
  });
  contact.onDestroy(() => {
    logOutput(
      "联系结束(ACW " + (acwTriggered ? "已触发" : "未触发") + "): " +
        contact.getContactId()
    );
    const host = $("ccpHost");
    if (
      host.classList.contains("ccp-float") &&
      !host.classList.contains("ccp-hidden")
    ) {
      toggleCcpFloat();
    }
  });
}

// ============================================================
// CCP 显示 / 隐藏（仅浮层形态用于电话 / Chat）
// ============================================================
function showCcpFloat() {
  const host = $("ccpHost");
  host.classList.remove("ccp-hidden");
  host.classList.add("flex", "ccp-float");
  $("ccpTitle").textContent = "CCP · 电话 / Chat";
}
function hideCcp() {
  const host = $("ccpHost");
  host.classList.remove("flex", "ccp-float");
  host.classList.add("ccp-hidden");
  host.style.top = "";
  host.style.left = "";
  host.style.right = "";
}
function toggleCcpFloat() {
  const host = $("ccpHost");
  const visible = !host.classList.contains("ccp-hidden");
  const floating = host.classList.contains("ccp-float");
  if (visible && floating) hideCcp();
  else showCcpFloat();
}

// ============================================================
// CCP 登录 / 退出
// ============================================================
function updateAuthButton() {
  const btn = $("ccpAuthBtn");
  if (!btn) return;
  btn.textContent = ccpLoggedIn ? "退出" : "登录";
  btn.title = ccpLoggedIn ? "退出当前座席" : "登录座席 CCP";
}
function ccpAuth() {
  if (ccpLoggedIn) ccpLogout();
  else ccpLogin();
}
function ccpLogin() {
  logOutput("正在打开 CCP 登录…");
  $("agentStatus").textContent = "CCP 登录中…";
  ccpInitialized = false;
  const container = $("container-div");
  if (container) container.innerHTML = "";
  initCcp();
}
function ccpLogout() {
  logOutput("正在退出座席…");
  try {
    const img = new Image();
    img.src = instanceURL + "logout?nonce=" + Date.now();
  } catch (e) {}
  try {
    connect.core.getEventBus().trigger(connect.EventType.TERMINATE);
  } catch (e) {
    logOutput("终止 CCP 会话失败: " + (e && e.message ? e.message : e));
  }
  setTimeout(resetLoggedOutUI, 600);
}
function resetLoggedOutUI() {
  currentAgent = null;
  currentAgentUsername = null;
  ccpLoggedIn = false;
  ccpInitialized = false;
  $("agentStatus").textContent = "未登录";
  const wrap = $("agentStateWrap");
  if (wrap) {
    wrap.classList.add("hidden");
    wrap.classList.remove("flex");
  }
  hideCcp();
  const container = $("container-div");
  if (container) container.innerHTML = "";
  updateAuthButton();
  logOutput("座席已退出。");
}

function isCcpLoggedIn() {
  return !!(currentAgent && currentAgentUsername);
}

// ============================================================
// 左侧列表项渲染（Unread / Read 共用）
// ============================================================
function createContactCard(email, type) {
  const card = document.createElement("div");
  card.className =
    "contact-card cursor-pointer rounded-lg border border-gray-200 p-3 hover:border-blue-400 hover:bg-blue-50/40 transition";
  card.setAttribute("data-contact-id", email.id);

  const time =
    type === "unread"
      ? email.enqueueTimestamp || email.initiationTimestamp
      : email.initiationTimestamp;

  const subject = document.createElement("div");
  subject.className = "text-sm font-semibold text-gray-800 truncate flex items-center gap-2";
  const subjText = document.createElement("span");
  subjText.className = "truncate";
  subjText.textContent = email.name || "(无主题)";
  subjText.title = email.name || "";
  subject.appendChild(subjText);
  // 草稿标记
  if (drafts[email.id]) {
    const draftBadge = document.createElement("span");
    draftBadge.className =
      "flex-shrink-0 px-1.5 py-0.5 text-[10px] bg-amber-100 text-amber-700 rounded-full";
    draftBadge.textContent = "草稿";
    draftBadge.setAttribute("data-draft-badge", email.id);
    subject.appendChild(draftBadge);
  }

  const customer = document.createElement("div");
  customer.className = "mt-1 text-xs text-gray-600 truncate";
  customer.textContent = "客户: " + (email.customerEmail || "-");

  const cid = document.createElement("div");
  cid.className = "mt-1 text-[11px] text-gray-400 break-all";
  cid.textContent = "Contact ID: " + email.id;

  const t = document.createElement("div");
  t.className = "mt-1 text-[11px] text-gray-400";
  t.textContent =
    (type === "unread" ? "入队时间: " : "发起时间: ") + convertToLocalTime(time);

  card.appendChild(subject);
  card.appendChild(customer);
  card.appendChild(cid);
  card.appendChild(t);
  card.addEventListener("click", () => selectContact(email, type, card));
  return card;
}

function highlightCard(card) {
  document
    .querySelectorAll(".contact-card")
    .forEach((c) =>
      c.classList.remove("border-blue-500", "bg-blue-50", "ring-1", "ring-blue-300")
    );
  if (card) {
    card.classList.add("border-blue-500", "bg-blue-50", "ring-1", "ring-blue-300");
  }
}

// ============================================================
// Read：邮件线程卡片（Outlook 会话式折叠）
// ============================================================
/** 线程内某封邮件 -> selectContact 需要的联系对象 */
function threadEmailToContact(em) {
  return {
    id: em.id,
    name: em.subject || "(无主题)",
    customerEmail: em.customerEmail || "-",
    systemEmail: em.systemEmail || "-",
    agent: em.agent || "-",
    initiationTimestamp: em.time,
    status: em.status,
  };
}

// ============================================================
// 邮件处理状态（与后端 EmailStatus 属性一致）
//   Unread | Read | Trash | NoNeedReply
//   下拉按钮显示“当前状态”，菜单提供切换到其它状态的操作；
//   切换后不重新加载列表，直接就地更新所有相关下拉的显示。
// ============================================================
const EMAIL_STATUS = {
  UNREAD: "Unread",
  READ: "Read",
  TRASH: "Trash",
  NO_NEED_REPLY: "NoNeedReply",
};

// 每个状态的显示文案（下拉按钮上展示的“当前状态”）
const STATUS_DISPLAY = {
  [EMAIL_STATUS.UNREAD]: "Unread",
  [EMAIL_STATUS.READ]: "Read",
  [EMAIL_STATUS.TRASH]: "Trash",
  [EMAIL_STATUS.NO_NEED_REPLY]: "No Need to Reply",
};

// 切换到某状态时菜单项的文案
const STATUS_ACTION_LABEL = {
  [EMAIL_STATUS.UNREAD]: "Mark as Unread",
  [EMAIL_STATUS.READ]: "Mark as Read",
  [EMAIL_STATUS.TRASH]: "Trash",
  [EMAIL_STATUS.NO_NEED_REPLY]: "No Need to Reply",
};

function normalizeStatus(s) {
  return STATUS_DISPLAY[s] ? s : EMAIL_STATUS.READ;
}

/** 除当前状态外的其它状态，作为可切换的菜单项 */
function statusMenuTargets(current) {
  return [
    EMAIL_STATUS.UNREAD,
    EMAIL_STATUS.READ,
    EMAIL_STATUS.TRASH,
    EMAIL_STATUS.NO_NEED_REPLY,
  ].filter((s) => s !== current);
}

/**
 * 执行一次状态切换（POST /api/set-status），成功后**不重新加载列表**，
 * 而是就地更新页面上所有对应该 contactId 的下拉显示为最新状态。
 */
async function runEmailAction(targetStatus, contactId) {
  try {
    const resp = await fetch("/api/set-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contactId, status: targetStatus }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.success) throw new Error(data.error || "操作失败");
    logOutput(
      "状态已更新为 " + (STATUS_DISPLAY[targetStatus] || targetStatus) + ": " +
        contactId
    );
    applyStatusToDom(contactId, targetStatus);
  } catch (err) {
    logOutput("更新状态失败: " + err.message);
    alert("更新状态失败: " + err.message);
  }
}

/** 就地把页面上（列表卡片、展开行、详情工具栏）该邮件的下拉刷新为新状态 */
function applyStatusToDom(contactId, status) {
  // 同步内存中的当前详情状态
  if (currentContact && currentContact.id === contactId) {
    currentContact.status = status;
  }
  const sel = '.status-dropdown[data-contact-id="' + cssEscape(contactId) + '"]';
  document.querySelectorAll(sel).forEach((wrap) => {
    renderStatusDropdownInto(
      wrap,
      contactId,
      status,
      wrap.dataset.small === "1"
    );
  });
}

/** 简单的属性选择器转义（contactId 为 UUID，通常无需转义，仍做兜底） */
function cssEscape(s) {
  if (window.CSS && typeof window.CSS.escape === "function") {
    return window.CSS.escape(s);
  }
  return String(s).replace(/["\\]/g, "\\$&");
}

/**
 * 状态下拉：按钮显示当前状态，菜单提供切换到其它状态的操作。
 * 菜单以 fixed 定位挂到 body，避免被滚动容器的 overflow 裁剪。
 */
function buildStatusDropdown(contactId, status, small, variant) {
  const wrap = document.createElement("div");
  wrap.className = "relative flex-shrink-0 inline-block status-dropdown";
  wrap.setAttribute("data-contact-id", contactId);
  wrap.dataset.small = small ? "1" : "0";
  if (variant) wrap.dataset.variant = variant;
  renderStatusDropdownInto(wrap, contactId, status, small);
  return wrap;
}

/** （重新）渲染某个下拉容器的内容为指定状态 */
function renderStatusDropdownInto(wrap, contactId, statusRaw, small) {
  const status = normalizeStatus(statusRaw);
  wrap.dataset.status = status;
  wrap.innerHTML = "";

  const btn = document.createElement("button");
  // 详情工具栏用更大的按钮样式；列表内用紧凑样式
  btn.className =
    wrap.dataset.variant === "toolbar"
      ? "inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm bg-white border border-gray-300 hover:bg-blue-50 hover:border-blue-400 text-gray-700 rounded-full font-medium transition"
      : (small ? "px-2 py-0.5 text-[11px] " : "px-2.5 py-1 text-xs ") +
        "inline-flex items-center gap-1 bg-white border border-gray-300 hover:bg-blue-50 hover:border-blue-400 text-gray-600 rounded-full transition";
  btn.innerHTML =
    "<span>" +
    escapeText(STATUS_DISPLAY[status]) +
    "</span><span class='text-[9px] leading-none'>▾</span>";
  btn.title = "当前状态: " + STATUS_DISPLAY[status] + "（点击切换）";

  const menu = document.createElement("div");
  menu.className =
    "fixed z-50 hidden min-w-[150px] bg-white border border-gray-200 rounded-lg shadow-lg py-1";

  function closeMenu() {
    menu.classList.add("hidden");
    if (menu.parentNode) menu.parentNode.removeChild(menu);
    document.removeEventListener("click", onDocClick, true);
    window.removeEventListener("scroll", closeMenu, true);
    window.removeEventListener("resize", closeMenu, true);
  }
  function onDocClick(e) {
    if (!menu.contains(e.target) && e.target !== btn && !btn.contains(e.target)) {
      closeMenu();
    }
  }
  function openMenu() {
    document.body.appendChild(menu);
    menu.classList.remove("hidden");
    const r = btn.getBoundingClientRect();
    menu.style.top = r.bottom + 4 + "px";
    menu.style.left = Math.max(8, r.right - menu.offsetWidth) + "px";
    document.addEventListener("click", onDocClick, true);
    window.addEventListener("scroll", closeMenu, true);
    window.addEventListener("resize", closeMenu, true);
  }

  statusMenuTargets(status).forEach((target) => {
    const item = document.createElement("button");
    item.className =
      "block w-full text-left px-3 py-1.5 text-xs text-gray-700 hover:bg-blue-50 transition";
    item.textContent = STATUS_ACTION_LABEL[target];
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      closeMenu();
      runEmailAction(target, contactId);
    });
    menu.appendChild(item);
  });

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (menu.parentNode && !menu.classList.contains("hidden")) closeMenu();
    else openMenu();
  });

  wrap.appendChild(btn);
}

/** 线程内一封邮件的紧凑行（展开后显示） */
function createThreadEmailRow(em, opts = {}) {
  const inbound = em.direction === "inbound";
  const row = document.createElement("div");
  row.className =
    "contact-card cursor-pointer pl-8 pr-3 py-2 flex items-center gap-2 hover:bg-blue-100/50 transition";
  row.setAttribute("data-contact-id", em.id);

  const dot = document.createElement("span");
  dot.className =
    "flex-shrink-0 w-2 h-2 rounded-full " +
    (inbound ? "bg-amber-500" : "bg-blue-600");

  const mid = document.createElement("div");
  mid.className = "flex-1 min-w-0";
  const l1 = document.createElement("div");
  l1.className = "text-xs text-gray-700 truncate";
  l1.textContent =
    (inbound ? "客户来信 · " : "座席回复 · ") +
    (em.fromName || em.from || "-");
  const l2 = document.createElement("div");
  l2.className = "text-[11px] text-gray-400 truncate";
  l2.textContent = convertToLocalTime(em.time);
  mid.appendChild(l1);
  mid.appendChild(l2);
  // Contact ID
  const lcid = document.createElement("div");
  lcid.className = "text-[11px] text-gray-400 break-all";
  lcid.textContent = "Contact ID: " + em.id;
  mid.appendChild(lcid);
  // LastAgent（联系属性，有才显示）
  if (em.lastAgent) {
    const la = document.createElement("div");
    la.className = "text-[11px] text-indigo-600 truncate";
    la.textContent = "上一处理座席: " + em.lastAgent;
    mid.appendChild(la);
  }

  row.appendChild(dot);
  row.appendChild(mid);
  row.appendChild(buildStatusDropdown(em.id, em.status, true));
  row.addEventListener("click", () =>
    selectContact(threadEmailToContact(em), opts.type || "read", row)
  );
  return row;
}

/**
 * 一个邮件线程卡片：折叠展示最新一封，可展开查看整条线程。
 * opts.isUnread 仅用于确定点击后 selectContact 的 type（unread / read）；
 * 每封邮件的状态下拉均按其真实 status 渲染。
 */
function createThreadCard(thread, opts = {}) {
  const latest = thread.latest;
  const multi = thread.count > 1;
  const inbound = latest.direction === "inbound";
  const isUnread = !!opts.isUnread;
  const selType = isUnread ? "unread" : "read";

  const wrap = document.createElement("div");
  wrap.className = "rounded-lg border border-gray-200 overflow-hidden";

  // 头部（代表最新一封，点击即打开最新邮件）
  const header = document.createElement("div");
  header.className =
    "contact-card cursor-pointer p-3 hover:bg-blue-50/40 transition";
  header.setAttribute("data-contact-id", latest.id);

  const row1 = document.createElement("div");
  row1.className = "flex items-center gap-2";

  // 展开 / 收缩箭头（仅当线程有多封时）
  const chevron = document.createElement("button");
  chevron.className =
    "flex-shrink-0 w-4 text-gray-400 text-xs " + (multi ? "" : "invisible");
  chevron.textContent = "▸";

  const subject = document.createElement("span");
  subject.className = "flex-1 text-sm font-semibold text-gray-800 truncate";
  subject.textContent = thread.subject || "(无主题)";
  subject.title = thread.subject || "";

  const countBadge = document.createElement("span");
  countBadge.className =
    "flex-shrink-0 px-1.5 py-0.5 text-[10px] rounded-full " +
    (multi ? "bg-blue-100 text-blue-700" : "bg-gray-100 text-gray-500");
  countBadge.textContent = thread.count + " 封";

  row1.appendChild(chevron);
  row1.appendChild(subject);
  row1.appendChild(countBadge);
  // 头部（最新一封）提供状态操作下拉，显示其真实状态
  row1.appendChild(buildStatusDropdown(latest.id, latest.status, true));

  const row2 = document.createElement("div");
  row2.className = "mt-1 pl-6 text-xs text-gray-600 truncate";
  row2.textContent =
    "最新: " +
    (inbound ? "客户来信 · " : "座席回复 · ") +
    (latest.fromName || latest.from || "-");

  const rowCid = document.createElement("div");
  rowCid.className = "mt-1 pl-6 text-[11px] text-gray-400 break-all";
  rowCid.textContent = "Contact ID: " + latest.id;

  const row3 = document.createElement("div");
  row3.className = "mt-1 pl-6 text-[11px] text-gray-400";
  row3.textContent = convertToLocalTime(latest.time || thread.latestTimestamp);

  header.appendChild(row1);
  header.appendChild(row2);
  header.appendChild(rowCid);
  // LastAgent（联系属性，有才显示）
  if (latest.lastAgent) {
    const rowLA = document.createElement("div");
    rowLA.className = "mt-1 pl-6 text-[11px] text-indigo-600 truncate";
    rowLA.textContent = "上一处理座席: " + latest.lastAgent;
    header.appendChild(rowLA);
  }
  header.appendChild(row3);

  // 展开区：线程内更早的邮件（最新已在头部展示）
  const sub = document.createElement("div");
  sub.className = "hidden border-t border-gray-100 bg-gray-50/60";
  thread.emails
    .slice(1)
    .forEach((em) =>
      sub.appendChild(createThreadEmailRow(em, { type: selType }))
    );

  header.addEventListener("click", () =>
    selectContact(threadEmailToContact(latest), selType, header)
  );
  if (multi) {
    chevron.addEventListener("click", (e) => {
      e.stopPropagation();
      const hidden = sub.classList.toggle("hidden");
      chevron.textContent = hidden ? "▸" : "▾";
    });
  }

  wrap.appendChild(header);
  wrap.appendChild(sub);
  return wrap;
}

// ============================================================
// Unread：未读邮件（/api/unread-emails）
//   与 Read 相同的线程分组逻辑，仅显示联系属性 Unread=true 的邮件；
//   每封邮件带「Mark as Read」按钮，可将其 Unread 属性置为 false。
//   滚动到底部自动加载更多。
// ============================================================
async function loadUnread() {
  // 重置并从第一页加载
  unreadState.page = 0;
  unreadState.totalPages = 1;
  unreadState.loading = false;
  unreadState.initialized = false;
  $("unreadList").innerHTML = "";
  await loadMoreUnread();
}

async function loadMoreUnread() {
  if (unreadState.loading) return;
  if (unreadState.page >= unreadState.totalPages && unreadState.initialized)
    return;

  unreadState.loading = true;
  const list = $("unreadList");
  const nextPage = unreadState.page + 1;

  if (!unreadState.initialized) {
    list.innerHTML =
      '<div class="text-center text-gray-400 text-sm py-6" data-loading="1">加载中...</div>';
  } else {
    const loader = document.createElement("div");
    loader.className = "text-center text-gray-400 text-xs py-3";
    loader.setAttribute("data-loading", "1");
    loader.textContent = "加载更多...";
    list.appendChild(loader);
  }

  const params = new URLSearchParams();
  params.set("page", String(nextPage));
  params.set("pageSize", String(READ_PAGE_SIZE));

  try {
    const resp = await fetch("/api/unread-emails?" + params.toString(), {
      cache: "no-store",
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || "请求失败");

    list.querySelectorAll("[data-loading]").forEach((el) => el.remove());
    if (!unreadState.initialized) list.innerHTML = "";

    unreadState.page = data.page || nextPage;
    unreadState.totalPages = data.totalPages || 1;
    unreadState.initialized = true;
    // 徽标显示未读邮件数量
    $("unreadCount").textContent = data.totalEmails ?? data.total ?? 0;

    const threads = data.threads || [];
    if (threads.length === 0 && unreadState.page === 1) {
      list.innerHTML =
        '<div class="text-center text-gray-400 text-sm py-6">没有未读邮件。</div>';
      return;
    }
    threads.forEach((thread) =>
      list.appendChild(createThreadCard(thread, { isUnread: true }))
    );

    if (unreadState.page >= unreadState.totalPages) {
      const end = document.createElement("div");
      end.className = "text-center text-gray-300 text-xs py-3";
      end.textContent = "— 没有更多了 —";
      list.appendChild(end);
    }
  } catch (err) {
    list.querySelectorAll("[data-loading]").forEach((el) => el.remove());
    logOutput("加载未读邮件失败: " + err.message);
    if (!unreadState.initialized) {
      list.innerHTML =
        '<div class="text-center text-red-500 text-sm py-6">加载失败: ' +
        escapeText(err.message) +
        "</div>";
    }
  } finally {
    unreadState.loading = false;
  }
}

// ============================================================
// Read：历史邮件（/api/history-emails）—— 滚动到底部自动加载更多
// ============================================================
async function loadMoreRead() {
  if (readState.loading) return;
  if (readState.page >= readState.totalPages && readState.initialized) return;

  readState.loading = true;
  const list = $("readList");
  const nextPage = readState.page + 1;

  // 首次加载显示占位
  if (!readState.initialized) {
    list.innerHTML =
      '<div class="text-center text-gray-400 text-sm py-6" data-loading="1">加载中...</div>';
  } else {
    const loader = document.createElement("div");
    loader.className = "text-center text-gray-400 text-xs py-3";
    loader.setAttribute("data-loading", "1");
    loader.textContent = "加载更多...";
    list.appendChild(loader);
  }

  const params = new URLSearchParams();
  params.set("page", String(nextPage));
  params.set("pageSize", String(READ_PAGE_SIZE));

  try {
    const resp = await fetch("/api/history-emails?" + params.toString(), {
      cache: "no-store",
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || "请求失败");

    // 清除占位 / loader
    list.querySelectorAll("[data-loading]").forEach((el) => el.remove());
    if (!readState.initialized) list.innerHTML = "";

    readState.page = data.page || nextPage;
    readState.totalPages = data.totalPages || 1;
    readState.initialized = true;
    $("readCount").textContent = data.total || 0;

    const threads = data.threads || [];
    if (threads.length === 0 && readState.page === 1) {
      list.innerHTML =
        '<div class="text-center text-gray-400 text-sm py-6">没有历史邮件。</div>';
      return;
    }
    threads.forEach((thread) =>
      list.appendChild(createThreadCard(thread, { isUnread: false }))
    );

    if (readState.page >= readState.totalPages) {
      const end = document.createElement("div");
      end.className = "text-center text-gray-300 text-xs py-3";
      end.textContent = "— 没有更多了 —";
      list.appendChild(end);
    }
  } catch (err) {
    list.querySelectorAll("[data-loading]").forEach((el) => el.remove());
    logOutput("加载历史邮件失败: " + err.message);
    if (!readState.initialized) {
      list.innerHTML =
        '<div class="text-center text-red-500 text-sm py-6">加载失败: ' +
        escapeText(err.message) +
        "</div>";
    }
  } finally {
    readState.loading = false;
  }
}

function reloadRead() {
  readState.page = 0;
  readState.totalPages = 1;
  readState.loading = false;
  readState.initialized = false;
  $("readList").innerHTML = "";
  loadMoreRead();
}

// 滚动到底部自动加载更多
function initReadScroll() {
  const list = $("readList");
  if (!list) return;
  list.addEventListener("scroll", () => {
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 60) {
      loadMoreRead();
    }
  });
}

function initUnreadScroll() {
  const list = $("unreadList");
  if (!list) return;
  list.addEventListener("scroll", () => {
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 60) {
      loadMoreUnread();
    }
  });
}

// ============================================================
// 选中一个联系：先保存当前草稿，再切换右侧详情
// ============================================================
function selectContact(email, type, card) {
  // 已选中同一封邮件且已在 Email Information 中加载显示：
  // 再次点击不重复调用 API，也不重新渲染，直接保持当前显示。
  if (currentContact && currentContact.id === email.id) {
    highlightCard(card);
    return;
  }

  // 切换前保存正在编辑的草稿
  persistCurrentDraft();

  currentContact = {
    id: email.id,
    subject: email.name || "(无主题)",
    type,
    status:
      email.status || (type === "unread" ? EMAIL_STATUS.UNREAD : EMAIL_STATUS.READ),
    customerEmail: email.customerEmail || "-",
    systemEmail: email.systemEmail || "-",
    agent: email.agent || "-",
    time:
      type === "unread"
        ? email.enqueueTimestamp || email.initiationTimestamp
        : email.initiationTimestamp,
  };
  highlightCard(card);
  hideCcp();
  renderEmailInfo();
}

// ============================================================
// 清空右侧 Email Information（没有邮件被选中时显示空白占位，
// 避免保留显示上一次的邮件）
// ============================================================
function clearEmailInfo() {
  currentContact = null;
  currentQuill = null;
  editorOpen = false;
  currentThread = [];
  highlightCard(null);
  const panel = $("emailInfo");
  if (panel) {
    panel.classList.remove("bg-white");
    panel.innerHTML =
      '<div class="text-center text-gray-400 py-16">从左侧选择一个 Email Contact 查看详情并回复。</div>';
  }
}

// ============================================================
// 邮件正文渲染（沙箱 iframe，禁用脚本防 XSS）
// ============================================================
function buildMessageFrame(msg) {
  const iframe = document.createElement("iframe");
  iframe.className = "w-full bg-white";
  iframe.style.minHeight = "40px";
  iframe.setAttribute("sandbox", "allow-same-origin");
  const isHtml = (msg.contentType || "").includes("html");
  iframe.srcdoc = isHtml
    ? msg.content
    : "<pre style='white-space:pre-wrap;font-family:sans-serif;margin:8px'>" +
      escapeText(msg.content) +
      "</pre>";
  iframe.addEventListener("load", () => {
    try {
      const h = iframe.contentDocument.body.scrollHeight;
      iframe.style.height = h + 24 + "px";
    } catch (e) {}
  });
  return iframe;
}

/** 右侧渲染：Gmail / Outlook 风格阅读窗格（标题栏 + 工具栏 + 会话线程 + 定制化编辑器） */
async function renderEmailInfo() {
  // 切换渲染前销毁旧 Quill 引用（DOM 会被重建）
  currentQuill = null;
  editorOpen = false;
  currentThread = [];

  const panel = $("emailInfo");
  const c = currentContact;
  panel.innerHTML = "";
  panel.classList.add("bg-white");

  // ---- 标题栏：主题 + 状态标签 ----
  const header = document.createElement("div");
  header.className = "border-b border-gray-200 pb-3 mb-3";

  const subjectRow = document.createElement("div");
  subjectRow.className = "flex items-start justify-between gap-3";
  const subjTitle = document.createElement("h2");
  subjTitle.className = "text-xl font-semibold text-gray-900 leading-snug break-words";
  subjTitle.textContent = c.subject || "(无主题)";
  const badge = document.createElement("span");
  badge.className =
    "flex-shrink-0 mt-1 px-2 py-0.5 text-xs rounded-full " +
    (c.type === "unread"
      ? "bg-amber-100 text-amber-700"
      : "bg-green-100 text-green-700");
  badge.textContent = c.type === "unread" ? "未读" : "历史邮件";
  subjectRow.appendChild(subjTitle);
  subjectRow.appendChild(badge);
  header.appendChild(subjectRow);

  // ---- 工具栏：回复 / 转发（+ Assign to Me） ----
  const toolbar = document.createElement("div");
  toolbar.className = "flex items-center gap-2 mt-3";

  const replyBtn = document.createElement("button");
  replyBtn.className =
    "inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-full font-medium transition";
  replyBtn.innerHTML = iconReply() + "回复";
  replyBtn.addEventListener("click", () => openCompose("reply", null, true));

  const forwardBtn = document.createElement("button");
  forwardBtn.className =
    "inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 rounded-full font-medium transition";
  forwardBtn.innerHTML = iconForward() + "转发";
  forwardBtn.addEventListener("click", () => openCompose("forward", null, true));

  toolbar.appendChild(replyBtn);
  toolbar.appendChild(forwardBtn);

  // 详情页状态操作下拉：显示该邮件的真实状态，可切换到其它状态。
  const detailDropdown = buildStatusDropdown(
    c.id,
    c.status || (c.type === "unread" ? EMAIL_STATUS.UNREAD : EMAIL_STATUS.READ),
    false,
    "toolbar"
  );
  toolbar.appendChild(detailDropdown);
  header.appendChild(toolbar);
  panel.appendChild(header);

  // ---- 定制化编辑器（默认隐藏，回复/转发或存在草稿时展开）----
  panel.appendChild(buildComposePanel());

  // ---- 会话线程容器 ----
  const threadWrap = document.createElement("div");
  threadWrap.id = "threadWrap";
  threadWrap.className = "space-y-2";
  threadWrap.innerHTML =
    '<div class="text-center text-gray-400 py-6">加载中...</div>';
  panel.appendChild(threadWrap);

  // 若存在草稿，自动展开编辑器继续编辑
  if (drafts[c.id]) {
    openCompose(drafts[c.id].mode || "reply", null, false);
  }

  await loadThread(c.id, threadWrap);
}

// 简易内联 SVG 图标
function iconReply() {
  return '<svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>';
}
function iconForward() {
  return '<svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 17 20 12 15 7"/><path d="M4 18v-2a4 4 0 0 1 4-4h12"/></svg>';
}

/** 从一段 HTML/纯文本中提取纯文本预览片段 */
function htmlToSnippet(msg, max) {
  const raw = msg && msg.content ? msg.content : "";
  let text = raw;
  if ((msg.contentType || "").includes("html")) {
    try {
      const doc = new DOMParser().parseFromString(raw, "text/html");
      text = doc.body ? doc.body.textContent || "" : "";
    } catch (e) {
      text = raw.replace(/<[^>]+>/g, " ");
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}

/** 取邮箱地址中 @ 前的显示名首字母（用于头像） */
function avatarInitial(email) {
  const s = (email || "?").trim();
  return (s[0] || "?").toUpperCase();
}

/** 加载并以 Gmail / Outlook 会话样式渲染邮件往来记录 */
async function loadThread(contactId, container) {
  try {
    const resp = await fetch(
      "/api/history?contactId=" + encodeURIComponent(contactId),
      { cache: "no-store" }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || "请求失败");
    if (!currentContact || currentContact.id !== contactId) return;

    const groups = data.groups || [];
    // currentThread 保持时间升序（旧→新），供回复 / 转发引用“最新一封”
    currentThread = groups;
    container.innerHTML = "";
    if (groups.length === 0) {
      container.innerHTML =
        '<div class="text-center text-gray-400 py-6">没有邮件内容。</div>';
      return;
    }

    // 展示顺序：与 Outlook 一致，按时间由新到旧（最新在最上方），并默认展开最新一封
    const ordered = groups.slice().reverse();
    ordered.forEach((g, idx) => {
      const isNewest = idx === 0;
      container.appendChild(buildMessageItem(g, isNewest));
    });
  } catch (err) {
    logOutput("加载邮件内容失败: " + err.message);
    container.innerHTML =
      '<div class="text-center text-red-500 py-6">加载失败: ' +
      escapeText(err.message) +
      "</div>";
  }
}

/** 构建一条会话消息（可折叠），默认仅展开最新一条 */
/** 把 {address,name} 或字符串格式化为「显示名 <地址>」 */
function fmtRecipient(r) {
  if (!r) return "";
  if (typeof r === "string") return r;
  if (r.name && r.address) return r.name + " <" + r.address + ">";
  return r.address || r.name || "";
}
function fmtRecipientList(list, fallback) {
  if (Array.isArray(list) && list.length) {
    return list.map(fmtRecipient).filter(Boolean).join("、");
  }
  return fallback || "-";
}

/** 回形针图标 */
function iconPaperclip() {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" class="w-4 h-4 flex-shrink-0 text-gray-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">' +
    '<path stroke-linecap="round" stroke-linejoin="round" d="M21.44 11.05l-9.19 9.19a5 5 0 01-7.07-7.07l9.19-9.19a3 3 0 014.24 4.24l-9.2 9.19a1 1 0 01-1.41-1.41l8.49-8.49"/></svg>'
  );
}

/** 构建附件列表区域（含文件名、大小、状态、下载链接）
 *  下载链接指向后端 /api/attachment，由服务端在点击时实时签发新鲜的预签名 URL，
 *  避免预签名 URL（最长 300 秒）过期——座席可长时间后或跨天反复点击同一附件。
 */
function buildAttachments(attachments, contactId) {
  const wrap = document.createElement("div");
  wrap.className = "mt-3 pt-3 border-t border-gray-100";

  const title = document.createElement("div");
  title.className = "flex items-center gap-1.5 text-xs font-medium text-gray-600 mb-2";
  title.innerHTML =
    iconPaperclip() + "<span>附件 (" + attachments.length + ")</span>";
  wrap.appendChild(title);

  const list = document.createElement("div");
  list.className = "flex flex-wrap gap-2";

  attachments.forEach((att) => {
    const downloadable = !!att.downloadable && !!contactId && !!att.id;
    const chip = document.createElement(downloadable ? "a" : "div");
    chip.className =
      "inline-flex items-center gap-2 max-w-full px-3 py-1.5 text-xs rounded-lg border transition " +
      (downloadable
        ? "border-gray-300 bg-white hover:bg-blue-50 hover:border-blue-400 text-gray-700 cursor-pointer"
        : "border-gray-200 bg-gray-50 text-gray-400 cursor-default");
    if (downloadable) {
      chip.href =
        "/api/attachment?contactId=" +
        encodeURIComponent(contactId) +
        "&fileId=" +
        encodeURIComponent(att.id);
      chip.target = "_blank";
      chip.rel = "noopener noreferrer";
      if (att.name) chip.setAttribute("download", att.name);
      chip.title = "下载 " + (att.name || "附件");
    } else {
      chip.title =
        "该附件当前不可下载" + (att.status ? "（状态: " + att.status + "）" : "");
    }

    chip.innerHTML = iconPaperclip();

    const nameEl = document.createElement("span");
    nameEl.className = "truncate max-w-[220px]";
    nameEl.textContent = att.name || "附件";
    chip.appendChild(nameEl);

    const metaBits = [];
    if (att.sizeText) metaBits.push(att.sizeText);
    if (att.status && att.status !== "APPROVED" && !downloadable)
      metaBits.push(att.status);
    if (metaBits.length) {
      const metaEl = document.createElement("span");
      metaEl.className = "flex-shrink-0 text-[10px] text-gray-400";
      metaEl.textContent = "(" + metaBits.join(" · ") + ")";
      chip.appendChild(metaEl);
    }

    list.appendChild(chip);
  });

  wrap.appendChild(list);
  return wrap;
}

function buildMessageItem(g, expanded) {
  const inbound = g.direction === "inbound" || g.initiationMethod === "INBOUND";
  const fromEmail = g.from || (inbound ? currentContact.customerEmail : currentContact.systemEmail) || "-";
  const toDisplay = fmtRecipientList(
    g.toList,
    g.to || (inbound ? currentContact.systemEmail : currentContact.customerEmail) || "-"
  );
  const ccDisplay =
    Array.isArray(g.cc) && g.cc.length ? fmtRecipientList(g.cc) : "";
  const fromDisplay =
    (g.fromName ? g.fromName + " <" + fromEmail + ">" : fromEmail) || "-";
  // 头像 / 卡片标题优先用显示名，其次座席名，最后邮箱
  const senderName = g.fromName || (!inbound && g.agent ? g.agent : fromEmail);

  const item = document.createElement("div");
  item.className = "border border-gray-200 rounded-lg overflow-hidden bg-white";

  // 头部（可点击折叠 / 展开）
  const head = document.createElement("div");
  head.className =
    "flex items-start gap-3 px-4 py-3 cursor-pointer hover:bg-gray-50 transition";

  const avatar = document.createElement("div");
  avatar.className =
    "flex-shrink-0 w-9 h-9 rounded-full flex items-center justify-center text-sm font-semibold text-white " +
    (inbound ? "bg-amber-500" : "bg-blue-600");
  avatar.textContent = avatarInitial(senderName);

  const mid = document.createElement("div");
  mid.className = "flex-1 min-w-0";
  const line1 = document.createElement("div");
  line1.className = "flex items-center gap-2";
  const nameEl = document.createElement("span");
  nameEl.className = "text-sm font-semibold text-gray-900 truncate";
  nameEl.textContent = senderName;
  const dirBadge = document.createElement("span");
  dirBadge.className =
    "flex-shrink-0 px-1.5 py-0.5 text-[10px] rounded-full " +
    (inbound ? "bg-amber-100 text-amber-700" : "bg-blue-100 text-blue-700");
  dirBadge.textContent = inbound ? "客户来信" : "座席回复";
  line1.appendChild(nameEl);
  line1.appendChild(dirBadge);

  const line2 = document.createElement("div");
  line2.className = "text-xs text-gray-500 truncate";
  // 折叠态显示预览片段；展开态显示收件人
  const previewText =
    g.messages && g.messages.length
      ? htmlToSnippet(g.messages[0], 90)
      : "(无正文)";
  const detailText = "收件人: " + toDisplay;
  line2.textContent = expanded ? detailText : previewText;

  mid.appendChild(line1);
  mid.appendChild(line2);

  const right = document.createElement("div");
  right.className = "flex-shrink-0 flex items-center gap-2";
  const time = document.createElement("span");
  time.className = "text-xs text-gray-400 whitespace-nowrap";
  time.textContent = convertToLocalTime(g.initiationTimestamp);
  const chevron = document.createElement("span");
  chevron.className = "text-gray-400 text-xs transition-transform";
  chevron.textContent = "▾";
  right.appendChild(time);
  right.appendChild(chevron);

  head.appendChild(avatar);
  head.appendChild(mid);
  head.appendChild(right);

  // 展开的正文区
  const bodyBox = document.createElement("div");
  bodyBox.className = "border-t border-gray-100 px-4 py-3";

  // 详情行（发件人 / 收件人 / 时间）
  const meta = document.createElement("div");
  meta.className = "text-xs text-gray-500 space-y-0.5 mb-3";
  meta.innerHTML =
    '<div><span class="text-gray-400">发件人：</span>' + escapeText(fromDisplay) + "</div>" +
    '<div><span class="text-gray-400">收件人：</span>' + escapeText(toDisplay) + "</div>" +
    (ccDisplay
      ? '<div><span class="text-gray-400">抄送：</span>' + escapeText(ccDisplay) + "</div>"
      : "") +
    '<div><span class="text-gray-400">时间：</span>' + convertToLocalTime(g.initiationTimestamp) + "</div>";
  bodyBox.appendChild(meta);

  if (!g.messages || g.messages.length === 0) {
    const empty = document.createElement("div");
    empty.className = "text-xs text-gray-400";
    empty.textContent = "(无邮件正文)";
    bodyBox.appendChild(empty);
  } else {
    g.messages.forEach((m) => bodyBox.appendChild(buildMessageFrame(m)));
  }

  // 附件列表（有才显示）
  if (Array.isArray(g.attachments) && g.attachments.length) {
    bodyBox.appendChild(buildAttachments(g.attachments, g.contactId));
  }

  // 单条消息底部的“回复 / 转发”快捷操作
  const acts = document.createElement("div");
  acts.className = "flex items-center gap-2 mt-3 pt-3 border-t border-gray-100";
  const rBtn = document.createElement("button");
  rBtn.className =
    "inline-flex items-center gap-1.5 px-3 py-1 text-xs bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 rounded-full transition";
  rBtn.innerHTML = iconReply() + "回复";
  rBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openCompose("reply", g, true);
  });
  const fBtn = document.createElement("button");
  fBtn.className =
    "inline-flex items-center gap-1.5 px-3 py-1 text-xs bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 rounded-full transition";
  fBtn.innerHTML = iconForward() + "转发";
  fBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openCompose("forward", g, true);
  });
  acts.appendChild(rBtn);
  acts.appendChild(fBtn);
  bodyBox.appendChild(acts);

  if (!expanded) bodyBox.classList.add("hidden");
  else chevron.style.transform = "rotate(180deg)";

  head.addEventListener("click", () => {
    const hidden = bodyBox.classList.toggle("hidden");
    chevron.style.transform = hidden ? "" : "rotate(180deg)";
    // 折叠时显示预览，展开时显示收件人
    line2.textContent = hidden ? previewText : detailText;
  });

  item.appendChild(head);
  item.appendChild(bodyBox);
  return item;
}

// ============================================================
// 定制化编辑器（Quill 富文本）—— 回复 / 转发 + 草稿保留
// ============================================================
// 记录打开编辑器时的初始内容与是否已有草稿，用于判断“用户是否真正编辑过”
let composeInitial = { to: "", cc: "", subject: "", body: "" };
let composeHadDraft = false;
// 当前编辑器已选择的附件（仅存于内存，不写入草稿以免撑爆 localStorage）：
//   [{ name, contentType, size, dataBase64 }]
let composeAttachments = [];
// 单封邮件附件总大小上限（与后端请求体上限 30mb 匹配，留出 base64 膨胀余量）
const MAX_ATTACHMENTS_TOTAL_BYTES = 20 * 1024 * 1024;

/** 去掉主题里的 Re:/Fwd: 前缀，取出主干 */
function baseSubject(s) {
  return (
    String(s || "")
      .replace(/^\s*(re|fwd|fw)\s*:\s*/i, "")
      .trim() || "(无主题)"
  );
}
function makeSubject(mode, c) {
  return (mode === "forward" ? "Fwd: " : "Re: ") + baseSubject(c.subject);
}

/** 构建被引用原文的 HTML（回复 / 转发样式不同） */
function buildQuoteHtml(mode, g) {
  if (!g) return "<p><br></p>";
  const when = convertToLocalTime(g.initiationTimestamp);
  const inbound = g.direction === "inbound" || g.initiationMethod === "INBOUND";
  const who = (!inbound && g.agent ? g.agent : g.from) || "-";
  const bodyHtml = (g.messages || [])
    .map((m) =>
      (m.contentType || "").includes("html")
        ? m.content
        : "<pre style=\"white-space:pre-wrap;font-family:inherit\">" +
          escapeText(m.content) +
          "</pre>"
    )
    .join("<hr>") || "(无正文)";

  if (mode === "forward") {
    return (
      "<p><br></p><p>---------- 转发的邮件 ----------</p>" +
      "<p>发件人：" + escapeText(who) + "<br>" +
      "时间：" + when + "<br>" +
      "收件人：" + escapeText(g.to || "-") + "<br>" +
      "主题：" + escapeText(g.subject || "") + "</p>" +
      '<blockquote style="border-left:2px solid #ccc;margin:0;padding-left:12px;color:#555">' +
      bodyHtml +
      "</blockquote>"
    );
  }
  return (
    "<p><br></p>" +
    '<blockquote style="border-left:2px solid #ccc;margin:0;padding-left:12px;color:#555">' +
    "<p>在 " + when + "，" + escapeText(who) + " 写道：</p>" +
    bodyHtml +
    "</blockquote>"
  );
}

/** 构建编辑器面板 DOM（默认折叠，回复 / 转发共用） */
function buildComposePanel() {
  const wrap = document.createElement("div");
  wrap.id = "replyPanel";
  wrap.className = "hidden border border-gray-300 rounded-lg mb-4 shadow-sm";

  wrap.innerHTML = `
    <div class="px-4 py-2 border-b border-gray-100 bg-gray-50 flex items-center justify-between">
      <span id="composeTitle" class="text-sm font-semibold text-gray-700">回复邮件</span>
      <span id="replyStatus" class="text-xs text-gray-400"></span>
    </div>
    <div class="p-4 space-y-2">
      <div class="flex items-center gap-2">
        <label class="text-xs text-gray-400 w-12 flex-shrink-0">收件人</label>
        <input id="replyTo" type="text"
          class="flex-1 text-sm border border-gray-300 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-400"
          placeholder="customer@example.com" />
      </div>
      <div class="flex items-center gap-2">
        <label class="text-xs text-gray-400 w-12 flex-shrink-0">抄送</label>
        <input id="replyCc" type="text"
          class="flex-1 text-sm border border-gray-300 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-400"
          placeholder="多个邮箱用英文逗号分隔（可选）" />
      </div>
      <div class="flex items-center gap-2">
        <label class="text-xs text-gray-400 w-12 flex-shrink-0">主题</label>
        <input id="replySubject" type="text"
          class="flex-1 text-sm border border-gray-300 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-400" />
      </div>
      <div class="border border-gray-200 rounded">
        <div id="replyEditor"></div>
      </div>
      <div id="replyAttachList" class="flex flex-wrap gap-2"></div>
      <div class="flex items-center justify-between gap-2 pt-1">
        <div>
          <input id="replyFileInput" type="file" multiple class="hidden" />
          <button id="replyAttachBtn"
            class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg transition">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"/></svg>
            <span>添加附件</span>
          </button>
        </div>
        <div class="flex items-center gap-2">
          <button id="replyCancelBtn"
            class="px-3 py-1.5 text-sm bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg transition">丢弃</button>
          <button id="replyCloseBtn"
            class="px-3 py-1.5 text-sm bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg transition">收起（保留草稿）</button>
          <button id="replySendBtn"
            class="px-4 py-1.5 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium transition">发送</button>
        </div>
      </div>
    </div>`;
  return wrap;
}

/**
 * 发送条件预检查：调用后端 /api/reply-precheck。
 * 返回 { ok:boolean, message?:string, warning?:string }。
 * 网络异常时不阻断（放行，交由发送环节兜底报错），避免误伤正常回复。
 */
async function replyPrecheck(contact) {
  try {
    const resp = await fetch("/api/reply-precheck", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contactId: contact.id,
        username: currentAgentUsername,
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      // 后端异常：不阻断，记录日志即可
      logOutput("回复预检查请求异常: " + (data.error || resp.status));
      return { ok: true };
    }
    return {
      ok: !!data.canReply,
      message: data.message,
      warning: data.warning,
    };
  } catch (e) {
    logOutput("回复预检查网络异常（已放行）: " + e.message);
    return { ok: true };
  }
}

/**
 * 展开编辑器。
 * @param {"reply"|"forward"} mode
 * @param {object|null} sourceGroup 被回复 / 转发的会话消息（null 则取最新一条）
 * @param {boolean} userTriggered 是否由用户点击触发
 */
async function openCompose(mode, sourceGroup, userTriggered) {
  const c = currentContact;
  if (!c) return;
  const panel = $("replyPanel");
  if (!panel) return;

  // 用户主动点击「回复 / 转发」时，先做发送条件预检查（座席登录、邮件渠道能力、
  // 发件邮箱是否可解析）；不满足则弹出友好提示并中止，不打开编辑器。
  // （草稿自动恢复等非用户触发的场景跳过检查。）
  if (userTriggered) {
    if (!isCcpLoggedIn()) {
      alert("请先在右上角登录座席（CCP），登录后即可回复邮件。");
      return;
    }
    const check = await replyPrecheck(c);
    if (!check.ok) {
      alert(check.message || "当前无法回复此邮件。");
      return;
    }
    if (check.warning) logOutput("回复预检查提示: " + check.warning);
  }

  const draft = drafts[c.id];
  composeHadDraft = !!draft;
  // 有草稿则沿用草稿模式继续编辑；否则用本次点击的模式
  composeMode = draft ? draft.mode || "reply" : mode === "forward" ? "forward" : "reply";

  panel.classList.remove("hidden");
  const titleEl = $("composeTitle");
  if (titleEl) titleEl.textContent = composeMode === "forward" ? "转发邮件" : "回复邮件";

  const toInput = $("replyTo");
  const ccInput = $("replyCc");
  const subjInput = $("replySubject");

  // 初始化 Quill（惰性，DOM 重建后需重新创建）
  if (!currentQuill) {
    currentQuill = new Quill("#replyEditor", {
      theme: "snow",
      placeholder:
        composeMode === "forward" ? "填写转发说明…" : "输入回复内容…",
      modules: {
        toolbar: [
          ["bold", "italic", "underline"],
          [{ list: "ordered" }, { list: "bullet" }],
          [{ header: [1, 2, 3, false] }],
          ["link"],
          ["clean"],
        ],
      },
    });
    currentQuill.on("text-change", scheduleDraftSave);
  }

  if (draft) {
    // 继续未发送的草稿
    toInput.value = draft.to || "";
    ccInput.value = draft.cc || "";
    subjInput.value =
      draft.subject != null ? draft.subject : makeSubject(composeMode, c);
    currentQuill.root.innerHTML = draft.body || "<p><br></p>";
  } else {
    // 新建：根据模式预填收件人 / 主题 / 引用原文
    const src = sourceGroup || currentThread[currentThread.length - 1] || null;
    subjInput.value = makeSubject(composeMode, c);
    if (composeMode === "forward") {
      toInput.value = "";
      ccInput.value = "";
      currentQuill.root.innerHTML = buildQuoteHtml("forward", src);
    } else {
      let to = "";
      if (src && (src.direction === "inbound" || src.initiationMethod === "INBOUND") && src.from) {
        to = src.from;
      }
      if (!to && c.customerEmail && c.customerEmail !== "-") to = c.customerEmail;
      toInput.value = to;
      ccInput.value = "";
      currentQuill.root.innerHTML = buildQuoteHtml("reply", src);
    }
  }

  // 记录初始快照，用于判断用户是否真正编辑过
  composeInitial = {
    to: toInput.value,
    cc: ccInput.value,
    subject: subjInput.value,
    body: currentQuill.root.innerHTML,
  };

  // 绑定输入监听
  [toInput, ccInput, subjInput].forEach((el) => {
    if (!el.dataset.bound) {
      el.dataset.bound = "1";
      el.addEventListener("input", scheduleDraftSave);
    }
  });

  // 每次打开编辑器重置附件（附件不随草稿持久化）
  composeAttachments = [];
  renderComposeAttachments();
  const fileInput = $("replyFileInput");
  const attachBtn = $("replyAttachBtn");
  if (attachBtn) attachBtn.onclick = () => fileInput && fileInput.click();
  if (fileInput) {
    fileInput.value = "";
    fileInput.onchange = onAttachFilesSelected;
  }

  $("replySendBtn").onclick = sendReply;
  $("replyCancelBtn").onclick = discardDraft;
  $("replyCloseBtn").onclick = () => {
    persistCurrentDraft();
    collapseCompose();
  };

  editorOpen = true;
  persistCurrentDraft(); // 会依据是否改动决定是否落草稿 / 显示标记

  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  if (userTriggered) {
    if (composeMode === "forward" && !toInput.value) toInput.focus();
    else currentQuill.focus();
  }
}

/** 收起编辑器（保留草稿） */
function collapseCompose() {
  editorOpen = false;
  const panel = $("replyPanel");
  if (panel) panel.classList.add("hidden");
}

/** 防抖保存草稿 */
function scheduleDraftSave() {
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(persistCurrentDraft, 400);
}

/** 读取当前编辑器内容，写入草稿（若编辑器已打开且用户确有编辑） */
function persistCurrentDraft() {
  if (!editorOpen || !currentContact || !currentQuill) return;
  const id = currentContact.id;
  const toEl = $("replyTo");
  const ccEl = $("replyCc");
  const subjEl = $("replySubject");
  const body = currentQuill.root.innerHTML;

  const cur = {
    to: toEl ? toEl.value : "",
    cc: ccEl ? ccEl.value : "",
    subject: subjEl ? subjEl.value : "",
    body,
  };

  // 相比打开时的初始内容是否有改动
  const changed =
    cur.to !== composeInitial.to ||
    cur.cc !== composeInitial.cc ||
    cur.subject !== composeInitial.subject ||
    cur.body !== composeInitial.body;

  // 新建且未改动 -> 不算草稿（避免一点开就产生草稿）
  if (!composeHadDraft && !changed) {
    if (drafts[id]) {
      delete drafts[id];
      saveDrafts();
    }
    refreshDraftBadge(id, false);
    return;
  }

  drafts[id] = { ...cur, mode: composeMode, open: true };
  saveDrafts();
  refreshDraftBadge(id, true);
}

/** 丢弃并清除草稿 */
function discardDraft() {
  if (!currentContact) return;
  const id = currentContact.id;
  if (drafts[id]) {
    delete drafts[id];
    saveDrafts();
  }
  editorOpen = false; // 避免收起过程再次落草稿
  if (currentQuill) currentQuill.setText("");
  composeAttachments = [];
  renderComposeAttachments();
  refreshDraftBadge(id, false);
  composeMode = "reply";
  collapseCompose();
  logOutput("已丢弃草稿: " + id);
}

/** 更新左侧卡片上的“草稿”标记 */
function refreshDraftBadge(contactId, hasDraft) {
  const card = document.querySelector(
    '.contact-card[data-contact-id="' + CSS.escape(contactId) + '"]'
  );
  if (!card) return;
  const existing = card.querySelector('[data-draft-badge]');
  if (hasDraft && !existing) {
    const subjectRow = card.querySelector("div");
    const draftBadge = document.createElement("span");
    draftBadge.className =
      "flex-shrink-0 px-1.5 py-0.5 text-[10px] bg-amber-100 text-amber-700 rounded-full";
    draftBadge.textContent = "草稿";
    draftBadge.setAttribute("data-draft-badge", contactId);
    subjectRow.appendChild(draftBadge);
  } else if (!hasDraft && existing) {
    existing.remove();
  }
}

// ============================================================
// 附件选择 / 展示（回复邮件时携带）
// ============================================================
/** 人类可读的文件大小 */
function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
  return (b / (1024 * 1024)).toFixed(1) + " MB";
}

/** 读取 File 为 base64（不含 data URL 前缀） */
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

/** 用户选择文件后：读入内存、去重、校验总大小，刷新展示 */
async function onAttachFilesSelected(e) {
  const input = e.target;
  const picked = Array.from((input && input.files) || []);
  if (!picked.length) return;

  for (const file of picked) {
    // 同名同大小视为重复，跳过
    if (
      composeAttachments.some(
        (a) => a.name === file.name && a.size === file.size
      )
    ) {
      continue;
    }
    const total = composeAttachments.reduce((n, a) => n + (a.size || 0), 0);
    if (total + file.size > MAX_ATTACHMENTS_TOTAL_BYTES) {
      alert(
        "附件总大小超过上限（" +
          formatBytes(MAX_ATTACHMENTS_TOTAL_BYTES) +
          "），“" +
          file.name +
          "”未添加。"
      );
      continue;
    }
    try {
      const dataBase64 = await fileToBase64(file);
      composeAttachments.push({
        name: file.name,
        contentType: file.type || "application/octet-stream",
        size: file.size,
        dataBase64,
      });
    } catch (err) {
      alert("读取附件失败：" + file.name);
    }
  }
  if (input) input.value = ""; // 允许再次选择同一文件
  renderComposeAttachments();
}

/** 移除某个已选附件 */
function removeComposeAttachment(idx) {
  composeAttachments.splice(idx, 1);
  renderComposeAttachments();
}

/** 渲染已选附件为可删除的 chip 列表 */
function renderComposeAttachments() {
  const list = $("replyAttachList");
  if (!list) return;
  list.innerHTML = "";
  composeAttachments.forEach((a, idx) => {
    const chip = document.createElement("div");
    chip.className =
      "inline-flex items-center gap-1.5 px-2 py-1 text-xs bg-blue-50 text-blue-700 border border-blue-200 rounded";
    const label = document.createElement("span");
    label.textContent = a.name + " (" + formatBytes(a.size) + ")";
    chip.appendChild(label);
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "text-blue-400 hover:text-red-500 font-bold leading-none";
    rm.textContent = "×";
    rm.title = "移除";
    rm.onclick = () => removeComposeAttachment(idx);
    chip.appendChild(rm);
    list.appendChild(chip);
  });
}

// ============================================================
// 发送回复（定制化界面，走后端 /api/send-reply，不经过 CCP）
// ============================================================
async function sendReply() {
  const c = currentContact;
  if (!c || !currentQuill) return;
  if (!isCcpLoggedIn()) {
    alert("请先在右上角登录座席（CCP），登录后即可发送回复。");
    return;
  }

  const toEl = $("replyTo");
  const ccEl = $("replyCc");
  const subjEl = $("replySubject");
  const sendBtn = $("replySendBtn");
  const statusEl = $("replyStatus");

  const to = (toEl.value || "").trim();
  const cc = (ccEl.value || "").trim();
  const subject = (subjEl.value || "").trim();
  const bodyHtml = currentQuill.root.innerHTML;
  const plain = currentQuill.getText().trim();

  if (!to) {
    alert("请填写收件人邮箱。");
    return;
  }
  if (!plain) {
    alert("邮件正文不能为空。");
    return;
  }

  sendBtn.disabled = true;
  sendBtn.textContent = "发送中…";
  if (statusEl) {
    statusEl.textContent = composeAttachments.length
      ? "正在上传附件并发送…"
      : "正在发送…";
  }

  try {
    const resp = await fetch("/api/send-reply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contactId: c.id,
        username: currentAgentUsername,
        subject,
        body: bodyHtml,
        contentType: "text/html",
        to,
        cc,
        attachments: composeAttachments.map((a) => ({
          name: a.name,
          contentType: a.contentType,
          sizeBytes: a.size,
          dataBase64: a.dataBase64,
        })),
      }),
    });
    const raw = await resp.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      throw new Error(
        "服务端返回非 JSON（HTTP " +
          resp.status +
          "）。/api/send-reply 可能不存在，请重启后端。原始响应: " +
          raw.slice(0, 120)
      );
    }
    if (!resp.ok || !data.success) throw new Error(data.error || "发送失败");

    logOutput(
      "邮件已发送: 原联系 " +
        c.id +
        " -> 新联系 " +
        (data.sentContactId || data.draftContactId || "(未知)") +
        (data.attachments && data.attachments.length
          ? "（含 " + data.attachments.length + " 个附件）"
          : "")
    );

    // 发送成功：清除草稿
    if (drafts[c.id]) {
      delete drafts[c.id];
      saveDrafts();
    }
    refreshDraftBadge(c.id, false);

    if (statusEl) statusEl.textContent = "已发送 ✓";
    sendBtn.textContent = "已发送";
    // 清空编辑器并收起
    editorOpen = false;
    currentQuill.setText("");
    composeAttachments = [];
    renderComposeAttachments();
    composeMode = "reply";
    setTimeout(() => {
      collapseCompose();
      sendBtn.disabled = false;
      sendBtn.textContent = "发送";
      if (statusEl) statusEl.textContent = "";
    }, 1200);

    // Unread 邮件回复成功后，后端已把该联系 Unread 置为 false，刷新未读列表使其移除
    if (c.type === "unread") setTimeout(loadUnread, 1200);
  } catch (err) {
    logOutput("发送回复失败: " + err.message);
    alert("发送失败: " + err.message);
    if (statusEl) statusEl.textContent = "发送失败";
    sendBtn.disabled = false;
    sendBtn.textContent = "发送";
  }
}

// ============================================================
// Assign to Me（Unread 可选：转接到个人队列）
// ============================================================
async function assignToMe(contactId, btn) {
  if (!isCcpLoggedIn()) {
    alert("请先登录座席（CCP）后再分配。");
    return;
  }
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = "处理中...";
  try {
    const resp = await fetch("/api/assign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contactId, username: currentAgentUsername }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.success) throw new Error(data.error || "转接失败");
    logOutput("已转接邮件到当前座席: " + contactId + " -> " + data.assignedUserId);
    btn.textContent = "已分配";
    btn.classList.remove("bg-blue-500", "hover:bg-blue-600");
    btn.classList.add("bg-gray-400");
    setTimeout(loadUnread, 1500);
  } catch (err) {
    logOutput("Assign 失败: " + err.message);
    alert("分配失败: " + err.message);
    btn.disabled = false;
    btn.textContent = orig;
  }
}

// ============================================================
// Tab 切换（Unread / Read）
// ============================================================
const TAB_ACTIVE = ["text-blue-600", "border-blue-600", "bg-blue-50"];
const TAB_INACTIVE = ["text-gray-500", "border-transparent", "hover:text-gray-700"];

function switchTab(tab) {
  const isUnread = tab === "unread";
  const unreadView = $("unreadView");
  const readView = $("readView");
  const tabUnread = $("tabUnread");
  const tabRead = $("tabRead");

  unreadView.classList.toggle("hidden", !isUnread);
  unreadView.classList.toggle("flex", isUnread);
  readView.classList.toggle("hidden", isUnread);
  readView.classList.toggle("flex", !isUnread);

  const active = isUnread ? tabUnread : tabRead;
  const inactive = isUnread ? tabRead : tabUnread;
  active.classList.remove(...TAB_INACTIVE);
  active.classList.add(...TAB_ACTIVE);
  inactive.classList.remove(...TAB_ACTIVE);
  inactive.classList.add(...TAB_INACTIVE);

  // 首次进入 Read 视图时自动加载最新历史邮件
  if (!isUnread && !readState.initialized) {
    loadMoreRead();
  }
}

// ============================================================
// 左右列拖拽分隔符
// ============================================================
(function initColResizer() {
  const resizer = $("colResizer");
  const split = $("split");
  const leftCol = $("leftCol");
  if (!resizer || !split || !leftCol) return;
  let dragging = false;

  resizer.addEventListener("mousedown", (e) => {
    dragging = true;
    document.body.style.userSelect = "none";
    e.preventDefault();
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const rect = split.getBoundingClientRect();
    let w = e.clientX - rect.left;
    const min = 220;
    const max = rect.width - 320;
    w = Math.max(min, Math.min(w, max));
    leftCol.style.width = w + "px";
  });
  window.addEventListener("mouseup", () => {
    if (dragging) {
      dragging = false;
      document.body.style.userSelect = "";
    }
  });
})();

// ============================================================
// 浮层 CCP 拖拽（仅 ccp-float 形态生效）
// ============================================================
(function initCcpDrag() {
  const host = $("ccpHost");
  const handle = $("ccpDragHandle");
  if (!host || !handle) return;

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;

  handle.addEventListener("mousedown", (e) => {
    if (!host.classList.contains("ccp-float")) return;
    if (e.target.closest("button")) return;
    dragging = true;
    const rect = host.getBoundingClientRect();
    startX = e.clientX;
    startY = e.clientY;
    startLeft = rect.left;
    startTop = rect.top;
    host.style.right = "auto";
    host.style.left = startLeft + "px";
    host.style.top = startTop + "px";
    document.body.style.userSelect = "none";
    e.preventDefault();
  });

  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    let newLeft = startLeft + (e.clientX - startX);
    let newTop = startTop + (e.clientY - startY);
    const w = host.offsetWidth;
    const h = host.offsetHeight;
    newLeft = Math.max(0, Math.min(newLeft, window.innerWidth - w));
    newTop = Math.max(0, Math.min(newTop, window.innerHeight - h));
    host.style.left = newLeft + "px";
    host.style.top = newTop + "px";
  });

  window.addEventListener("mouseup", () => {
    if (dragging) {
      dragging = false;
      document.body.style.userSelect = "";
    }
  });
})();

// 切换标签/关闭页面前保存草稿
window.addEventListener("beforeunload", persistCurrentDraft);

// ============================================================
// 暴露给 HTML 内联事件（onclick）
// ============================================================
Object.assign(window, {
  showLog,
  clearOutput,
  switchTab,
  loadUnread,
  reloadRead,
  hideCcp,
  toggleCcpFloat,
  onAgentStateSelect,
  ccpAuth,
});

// ============================================================
// 初始化
// ============================================================
initReadScroll();
initUnreadScroll();
switchTab("unread");
loadUnread();
initCcp();
