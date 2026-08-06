import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import express from "express";
import {
  ConnectClient,
  SearchContactsCommand,
  CreateContactCommand,
  StopContactCommand,
  StartOutboundEmailContactCommand,
  ListUsersCommand,
  DescribeRoutingProfileCommand,
  ListAssociatedContactsCommand,
  ListContactReferencesCommand,
  GetAttachedFileCommand,
  StartAttachedFileUploadCommand,
  CompleteAttachedFileUploadCommand,
  DescribeContactCommand,
  DescribeUserCommand,
  GetContactAttributesCommand,
  UpdateContactAttributesCommand,
} from "@aws-sdk/client-connect";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createEmailIndex } from "../streaming/lambda/ingest-core.mjs";

// 邮件处理状态所用的通用联系属性键（取代旧的布尔 Unread 属性）。
// 取值：Unread | Read | Trash | NoNeedReply
const STATUS_ATTR_KEY = "EmailStatus";
const EMAIL_STATUS = {
  UNREAD: "Unread",
  READ: "Read",
  TRASH: "Trash",
  NO_NEED_REPLY: "NoNeedReply",
};
const VALID_EMAIL_STATUSES = new Set(Object.values(EMAIL_STATUS));

// 旧版布尔属性键（仅用于向后兼容读取历史联系；新写入统一走 STATUS_ATTR_KEY）
const LEGACY_UNREAD_KEY = "Unread";
const LEGACY_TRASH_KEY = "Trash";
const LEGACY_NO_NEED_REPLY_KEY = "NoNeedToReply";

// override: true 让 .env 成为权威来源，避免被 shell 里残留的同名环境变量覆盖
dotenv.config({ override: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// ============================================================
// 从环境变量读取配置（.env，绝不通过 HTTP 暴露凭证）
// 要求：所有服务端 API 用到的参数均来自 .env
// ============================================================
const PORT = process.env.PORT || 3001;
const AWS_REGION = process.env.AWS_REGION || "us-east-1";
const AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID;
const AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY;
const AWS_SESSION_TOKEN = process.env.AWS_SESSION_TOKEN;

const connectCfg = {
  instanceId: process.env.CONNECT_INSTANCE_ID,
  region: process.env.CONNECT_REGION || AWS_REGION,
  searchLookbackDays: parseInt(process.env.SEARCH_LOOKBACK_DAYS, 10) || 7,
  // 历史邮件按发起方式过滤（可选）。留空 = 不限制。
  historyInitiationMethods: (process.env.CONNECT_HISTORY_INITIATION_METHODS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
};

if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY || !connectCfg.instanceId) {
  console.error("❌ 缺少必要的环境变量，请检查 .env 文件");
  console.error(
    "   需要: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, CONNECT_INSTANCE_ID"
  );
  process.exit(1);
}

// ============================================================
// 初始化 AWS Connect 客户端（凭证来自 .env）
// ============================================================
const connectClient = new ConnectClient({
  region: connectCfg.region,
  credentials: {
    accessKeyId: AWS_ACCESS_KEY_ID,
    secretAccessKey: AWS_SECRET_ACCESS_KEY,
    ...(AWS_SESSION_TOKEN ? { sessionToken: AWS_SESSION_TOKEN } : {}),
  },
});

// ============================================================
// 邮件索引（DynamoDB）——可选加速：设置 EMAIL_INDEX_TABLE 后，
// Unread / Read 列表改为查 DynamoDB（一次 Query），不再串行调用大量 Connect API。
// 未设置该环境变量时自动回退到原有的 buildThreads 实时归并逻辑，行为不变。
// 索引数据由 streaming 下的 EventBridge+Lambda（增量）和 backfill.mjs（历史）维护。
// ============================================================
const EMAIL_INDEX_TABLE = process.env.EMAIL_INDEX_TABLE || "";
let emailIndex = null;
if (EMAIL_INDEX_TABLE) {
  const ddbDoc = DynamoDBDocumentClient.from(
    new DynamoDBClient({
      region: process.env.EMAIL_INDEX_REGION || AWS_REGION,
      credentials: {
        accessKeyId: AWS_ACCESS_KEY_ID,
        secretAccessKey: AWS_SECRET_ACCESS_KEY,
        ...(AWS_SESSION_TOKEN ? { sessionToken: AWS_SESSION_TOKEN } : {}),
      },
    }),
    { marshallOptions: { removeUndefinedValues: true } }
  );
  emailIndex = createEmailIndex({
    connect: connectClient,
    ddb: ddbDoc,
    tableName: EMAIL_INDEX_TABLE,
    instanceId: connectCfg.instanceId,
  });
  console.log(`📇 邮件索引已启用（DynamoDB 表: ${EMAIL_INDEX_TABLE}）`);
}

// 缓存
const userIdCache = new Map(); // 用户名 -> userId
const agentNameCache = new Map(); // userId -> 座席显示名

/** 根据座席 userId 解析显示名 */
async function resolveAgentName(userId) {
  if (!userId) return null;
  if (agentNameCache.has(userId)) return agentNameCache.get(userId);
  try {
    const resp = await connectClient.send(
      new DescribeUserCommand({
        InstanceId: connectCfg.instanceId,
        UserId: userId,
      })
    );
    const u = resp.User || {};
    const info = u.IdentityInfo || {};
    const fullName = [info.FirstName, info.LastName]
      .filter(Boolean)
      .join(" ")
      .trim();
    const name = fullName || u.Username || userId;
    agentNameCache.set(userId, name);
    return name;
  } catch (err) {
    console.error("DescribeUser 失败:", userId, err.message);
    return userId;
  }
}

/** 根据用户名解析座席 userId（用于转接 / 创建回复联系） */
async function resolveUserId(username) {
  if (!username) return null;
  if (userIdCache.has(username)) return userIdCache.get(username);

  let nextToken;
  do {
    const resp = await connectClient.send(
      new ListUsersCommand({
        InstanceId: connectCfg.instanceId,
        MaxResults: 100,
        NextToken: nextToken,
      })
    );
    for (const u of resp.UserSummaryList || []) {
      if (u.Username) userIdCache.set(u.Username, u.Id);
      if (u.Username === username) return u.Id;
    }
    nextToken = resp.NextToken;
  } while (nextToken);

  return userIdCache.get(username) || null;
}

/** 读取某联系的系统 / 客户邮箱地址、主题、关联联系 ID */
async function describeEndpoints(contactId) {
  const out = {
    systemEmail: null,
    customerEmail: null,
    name: null,
    relatedContactId: null,
    agentId: null,
  };
  try {
    const d = await connectClient.send(
      new DescribeContactCommand({
        InstanceId: connectCfg.instanceId,
        ContactId: contactId,
      })
    );
    const contact = d.Contact || {};
    if (contact.SystemEndpoint && contact.SystemEndpoint.Address) {
      out.systemEmail = contact.SystemEndpoint.Address;
    }
    if (contact.CustomerEndpoint && contact.CustomerEndpoint.Address) {
      out.customerEmail = contact.CustomerEndpoint.Address;
    }
    out.name = contact.Name || null;
    out.relatedContactId = contact.RelatedContactId || null;
    out.agentId = (contact.AgentInfo && contact.AgentInfo.Id) || null;
  } catch (e) {
    console.error("DescribeContact 失败:", contactId, e.message);
  }
  return out;
}

/** 取 SegmentAttributes 里某个键的字符串值 */
function segStr(seg, key) {
  return (seg && seg[key] && seg[key].ValueString) || null;
}

/**
 * 读取单个联系的完整邮件信息（用于会话线程 /api/history 展示，字段与控制台对齐）：
 * - 方向 / 主题优先取 SegmentAttributes（connect:Direction / connect:EmailSubject）
 * - 收发人取联系自身的 CustomerEndpoint / SystemEndpoint（含 DisplayName）
 * - 抄送 / 附加收件人取 AdditionalEmailRecipients（含 DisplayName）
 * 注意：这里**不做跨联系的 RelatedContactId 回退推导**，即空的已丢弃草稿
 * （无端点、无正文）会如实返回空收发人。
 */
async function describeContactFull(contactId) {
  const out = {
    initiationMethod: null,
    direction: "OUTBOUND",
    subject: "(无主题)",
    disconnectReason: null,
    customer: null, // { address, displayName }
    system: null,
    ccList: [],
    additionalToList: [],
    agentId: null,
    initialContactId: null,
  };
  try {
    const d = await connectClient.send(
      new DescribeContactCommand({
        InstanceId: connectCfg.instanceId,
        ContactId: contactId,
      })
    );
    const c = d.Contact || {};
    const seg = c.SegmentAttributes || {};
    out.initiationMethod = c.InitiationMethod || null;
    out.direction =
      segStr(seg, "connect:Direction") ||
      (c.InitiationMethod === "INBOUND" ? "INBOUND" : "OUTBOUND");
    out.subject =
      segStr(seg, "connect:EmailSubject") || c.Name || "(无主题)";
    out.disconnectReason = c.DisconnectReason || null;

    const cust = c.CustomerEndpoint || {};
    const sys = c.SystemEndpoint || {};
    if (cust.Address)
      out.customer = { address: cust.Address, displayName: cust.DisplayName || null };
    if (sys.Address)
      out.system = { address: sys.Address, displayName: sys.DisplayName || null };

    const add = c.AdditionalEmailRecipients || {};
    out.ccList = (add.CcList || [])
      .filter((r) => r && r.Address)
      .map((r) => ({ address: r.Address, displayName: r.DisplayName || null }));
    out.additionalToList = (add.ToList || [])
      .filter((r) => r && r.Address)
      .map((r) => ({ address: r.Address, displayName: r.DisplayName || null }));

    out.agentId = (c.AgentInfo && c.AgentInfo.Id) || null;
    out.initialContactId = c.InitialContactId || null;
  } catch (e) {
    console.error("DescribeContact(full) 失败:", contactId, e.message);
  }
  return out;
}

/**
 * 解析联系的系统 / 客户邮箱，带回退：
 * OUTBOUND 邮件联系自身通常不带端点地址，其地址在关联的入站联系上。
 * 由于回复可能形成多级 RelatedContactId 链（OUTBOUND -> OUTBOUND -> ... ->
 * AGENT_REPLY / TRANSFER / INBOUND），这里沿 RelatedContactId 逐级向上查找，
 * 直到补全端点或达到最大深度（含环路保护）。
 */
const MAX_RELATED_HOPS = 6;
async function resolveEndpoints(contactId) {
  const ep = await describeEndpoints(contactId);
  const visited = new Set([contactId]);
  let relatedId = ep.relatedContactId;
  let hops = 0;
  while (
    (!ep.systemEmail || !ep.customerEmail || !ep.name) &&
    relatedId &&
    !visited.has(relatedId) &&
    hops < MAX_RELATED_HOPS
  ) {
    visited.add(relatedId);
    hops += 1;
    const rel = await describeEndpoints(relatedId);
    ep.systemEmail = ep.systemEmail || rel.systemEmail;
    ep.customerEmail = ep.customerEmail || rel.customerEmail;
    ep.name = ep.name || rel.name;
    ep.fromRelated = true;
    relatedId = rel.relatedContactId;
  }
  return ep;
}

const app = express();
app.disable("etag");
// 请求体上限放宽到 30mb：回复邮件可携带附件（前端以 base64 内嵌在 JSON 中，
// base64 会使体积膨胀约 1/3，故留出余量）。
app.use(express.json({ limit: "30mb" }));

// API 响应禁用缓存
app.use("/api", (req, res, next) => {
  res.set(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, proxy-revalidate"
  );
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});

// ============================================================
// Read：历史邮件（已完成的邮件联系）——按邮件线程（thread）分组
//   与 Outlook 会话视图一致：同一线程折叠为一行，展示最新一封，
//   可展开查看该线程内的所有历史邮件，并显示往来邮件数量。
// ============================================================

// 单个联系是否有邮件正文（存在 EMAIL_MESSAGE 引用）
async function contactHasBody(contactId) {
  try {
    const refResp = await connectClient.send(
      new ListContactReferencesCommand({
        InstanceId: connectCfg.instanceId,
        ContactId: contactId,
        ReferenceTypes: ["EMAIL_MESSAGE"],
      })
    );
    return (refResp.ReferenceSummaryList || []).some(
      (r) => r.EmailMessage && r.EmailMessage.Name
    );
  } catch (e) {
    return false;
  }
}

// 历史联系不可变 -> 概要信息可长期缓存，避免滚动 / 翻页重复调用
const contactBriefCache = new Map();
async function getContactBrief(contactId) {
  if (contactBriefCache.has(contactId)) return contactBriefCache.get(contactId);
  const info = await describeContactFull(contactId);
  const hasBody = await contactHasBody(contactId);
  const inbound = info.direction === "INBOUND";
  const fromParty = inbound ? info.customer : info.system;
  const toPrimary = inbound ? info.system : info.customer;
  let agentName = null;
  if (!inbound && info.agentId) agentName = await resolveAgentName(info.agentId);
  const brief = {
    id: contactId,
    subject: info.subject,
    direction: inbound ? "inbound" : "outbound",
    from: fromParty ? fromParty.address : null,
    fromName: fromParty ? fromParty.displayName : null,
    to: toPrimary ? toPrimary.address : null,
    customerEmail: info.customer ? info.customer.address : null,
    systemEmail: info.system ? info.system.address : null,
    agent: agentName,
    hasBody,
    initialContactId: info.initialContactId || contactId,
  };
  contactBriefCache.set(contactId, brief);
  return brief;
}

/** 读取联系的自定义属性（属性存于 InitialContactId 上）。 */
async function getContactAttributes(brief) {
  const key = (brief && brief.initialContactId) || (brief && brief.id);
  if (!key) return {};
  try {
    const a = await connectClient.send(
      new GetContactAttributesCommand({
        InstanceId: connectCfg.instanceId,
        InitialContactId: key,
      })
    );
    return a.Attributes || {};
  } catch (e) {
    return {};
  }
}

/**
 * 从属性 map 解析邮件处理状态。优先读取新的通用状态属性 EmailStatus；
 * 若不存在则回退到旧版布尔属性（Trash / NoNeedToReply / Unread），
 * 都没有时默认视为 Read。
 */
function resolveEmailStatus(attrs) {
  const raw = attrs[STATUS_ATTR_KEY] ?? attrs.emailStatus ?? attrs.EMAILSTATUS;
  if (raw != null && String(raw).trim() !== "") {
    const v = String(raw).trim().toLowerCase();
    if (v === "unread") return EMAIL_STATUS.UNREAD;
    if (v === "read") return EMAIL_STATUS.READ;
    if (v === "trash") return EMAIL_STATUS.TRASH;
    if (v === "noneedreply" || v === "no_need_reply" || v === "noneedtoreply")
      return EMAIL_STATUS.NO_NEED_REPLY;
  }
  // ---- 向后兼容旧版布尔属性 ----
  const truthy = (x) => String(x ?? "").trim().toLowerCase() === "true";
  if (truthy(attrs[LEGACY_TRASH_KEY] ?? attrs.trash)) return EMAIL_STATUS.TRASH;
  if (truthy(attrs[LEGACY_NO_NEED_REPLY_KEY] ?? attrs.noNeedToReply))
    return EMAIL_STATUS.NO_NEED_REPLY;
  if (truthy(attrs[LEGACY_UNREAD_KEY] ?? attrs.unread ?? attrs.UNREAD))
    return EMAIL_STATUS.UNREAD;
  return EMAIL_STATUS.READ;
}

/**
 * 更新某联系的自定义属性（属性存于 InitialContactId 上），并使 Read / Unread
 * 两个列表缓存失效。返回实际写入的初始联系 ID。
 */
async function updateContactAttrs(contactId, attrs) {
  let initialId = contactId;
  try {
    const d = await connectClient.send(
      new DescribeContactCommand({
        InstanceId: connectCfg.instanceId,
        ContactId: contactId,
      })
    );
    initialId = (d.Contact && d.Contact.InitialContactId) || contactId;
  } catch (e) {
    /* 解析失败则用 contactId 本身 */
  }
  await connectClient.send(
    new UpdateContactAttributesCommand({
      InstanceId: connectCfg.instanceId,
      InitialContactId: initialId,
      Attributes: attrs,
    })
  );
  // 使两个列表缓存失效，下次刷新即时反映
  unreadCache.at = 0;
  threadsCache.at = 0;
  return initialId;
}

/**
 * 设置某联系的邮件处理状态（写入通用属性 EmailStatus），并同步写一份旧版
 * 布尔属性 Unread 作镜像，保证仍读取旧属性的逻辑不受影响。
 */
async function setEmailStatus(contactId, status) {
  if (!VALID_EMAIL_STATUSES.has(status)) {
    throw new Error("非法状态: " + status);
  }
  const initialId = await updateContactAttrs(contactId, {
    [STATUS_ATTR_KEY]: status,
    // 旧版布尔镜像：仅 Unread 状态为 true，其余状态均为 false
    [LEGACY_UNREAD_KEY]: status === EMAIL_STATUS.UNREAD ? "true" : "false",
  });
  // 双写 DynamoDB 索引，保证列表秒级一致（best-effort；EventBridge 事件也会兜底修正）
  if (emailIndex) {
    try {
      await emailIndex.applyStatus(contactId, status);
    } catch (e) {
      console.error("索引 applyStatus 失败（忽略）:", contactId, e.message);
    }
  }
  return initialId;
}

/** 将某联系标记为已读（回复后调用）：状态置为 Read。 */
async function setContactUnreadFalse(contactId) {
  return setEmailStatus(contactId, EMAIL_STATUS.READ);
}

// 列出某联系所在线程的全部成员（ListAssociatedContacts）
async function listThreadMembers(contactId) {
  const members = [];
  let nextToken;
  do {
    const resp = await connectClient.send(
      new ListAssociatedContactsCommand({
        InstanceId: connectCfg.instanceId,
        ContactId: contactId,
        MaxResults: 100,
        NextToken: nextToken,
      })
    );
    (resp.ContactSummaryList || []).forEach((s) => members.push(s));
    nextToken = resp.NextToken;
  } while (nextToken);
  return members;
}

/**
 * 由线程成员计算“真实邮件”列表（时间倒序）：
 * - 只保留有正文的联系（隐藏空草稿）；
 * - 折叠转接重复：某联系被转接后会产生新的后继联系（后继的 PreviousContactId
 *   指向前身），前身与后继承载的是同一封邮件，故丢弃被指向的前身，只保留后继，
 *   避免同一封客户邮件重复显示。
 */
async function computeThreadEmails(members) {
  const droppedIds = new Set();
  members.forEach((m) => {
    if (m.PreviousContactId) droppedIds.add(m.PreviousContactId);
  });
  const emails = [];
  for (const m of members) {
    if (droppedIds.has(m.ContactId)) continue;
    const brief = await getContactBrief(m.ContactId);
    if (!brief.hasBody) continue;
    emails.push({ ...brief, time: m.InitiationTimestamp });
  }
  emails.sort((a, b) => new Date(b.time) - new Date(a.time));
  return emails;
}

// 线程列表缓存（按时间范围），供无限滚动翻页复用，短 TTL 保证新鲜度
const threadsCache = { key: null, at: 0, threads: [] };
const THREADS_TTL_MS = 30000;

async function buildThreads(startTime, endTime, opts = {}) {
  // mode: "unread"（仅 Unread=true）| "read"（仅非未读：Unread=false 或无该属性）| undefined（全部）
  const mode = opts.mode || (opts.unreadOnly ? "unread" : undefined);
  const MAX_FETCH = 2000;
  const contacts = [];
  const searchCriteria = { Channels: ["EMAIL"] };
  if (connectCfg.historyInitiationMethods.length > 0) {
    searchCriteria.InitiationMethods = connectCfg.historyInitiationMethods;
  }
  let nextToken;
  do {
    const resp = await connectClient.send(
      new SearchContactsCommand({
        InstanceId: connectCfg.instanceId,
        TimeRange: {
          Type: "INITIATION_TIMESTAMP",
          StartTime: startTime,
          EndTime: endTime,
        },
        SearchCriteria: searchCriteria,
        Sort: { FieldName: "INITIATION_TIMESTAMP", Order: "DESCENDING" },
        MaxResults: 100,
        NextToken: nextToken,
      })
    );
    (resp.Contacts || []).forEach((c) => contacts.push(c));
    nextToken = resp.NextToken;
  } while (nextToken && contacts.length < MAX_FETCH);

  // 仅保留已完成的联系
  const completed = contacts.filter((c) => !!c.DisconnectTimestamp);

  // 分组：沿 ListAssociatedContacts 归并线程；每个线程只调用一次，并保存成员
  const threadKeyOf = new Map(); // contactId -> threadKey(线程最早联系 Id)
  const membersOf = new Map(); // rootId -> AssociatedContactSummary[]
  for (const c of completed) {
    if (threadKeyOf.has(c.Id)) continue;
    const members = await listThreadMembers(c.Id);
    let rootId = c.Id;
    let rootTs = new Date(c.InitiationTimestamp).getTime();
    members.forEach((m) => {
      const t = new Date(m.InitiationTimestamp).getTime();
      if (isFinite(t) && t < rootTs) {
        rootTs = t;
        rootId = m.ContactId;
      }
    });
    members.forEach((m) => threadKeyOf.set(m.ContactId, rootId));
    if (!threadKeyOf.has(c.Id)) threadKeyOf.set(c.Id, rootId);
    if (!membersOf.has(rootId)) membersOf.set(rootId, members);
  }

  // 逐线程构建（只保留有正文的真实邮件、折叠转接重复）
  const threads = [];
  for (const [rootId, members] of membersOf) {
    let emails = await computeThreadEmails(members);
    // 解析每封邮件的处理状态并按视图过滤：
    //   “Unread”只对**入站客户邮件**有意义；座席回复 / 外发邮件即使因 Connect
    //   在创建回复时复制了入站联系属性而带有 Unread，也一律视为 Read。
    //   Unread 视图：仅保留状态为 Unread 的（入站）邮件（并带出 LastAgent）。
    //   Read 视图：其余全部邮件（Read / Trash / NoNeedReply / 外发），
    //             并把各自最新的真实状态挂到 e.status 上供前端展示。
    if (mode === "unread" || mode === "read") {
      const kept = [];
      for (const e of emails) {
        const attrs = await getContactAttributes(e);
        let status = resolveEmailStatus(attrs);
        // 外发邮件不参与“未读”，继承来的 Unread 视为 Read
        if (status === EMAIL_STATUS.UNREAD && e.direction !== "inbound") {
          status = EMAIL_STATUS.READ;
        }
        e.status = status;
        if (mode === "unread") {
          if (status !== EMAIL_STATUS.UNREAD) continue;
          const la = attrs.LastAgent ?? attrs.lastAgent;
          if (la != null && String(la).trim() !== "") e.lastAgent = String(la);
        } else {
          // read 视图：排除仍处于 Unread 的邮件
          if (status === EMAIL_STATUS.UNREAD) continue;
        }
        kept.push(e);
      }
      emails = kept;
    }
    if (!emails.length) continue;
    const latest = emails[0];
    threads.push({
      threadKey: rootId,
      subject: latest.subject,
      latestTimestamp: latest.time,
      count: emails.length,
      latest,
      emails,
    });
  }
  threads.sort(
    (a, b) => new Date(b.latestTimestamp) - new Date(a.latestTimestamp)
  );
  return threads;
}

app.get("/api/history-emails", async (req, res) => {
  try {
    const now = new Date();
    let endTime = req.query.endTime ? new Date(req.query.endTime) : now;
    let startTime = req.query.startTime
      ? new Date(req.query.startTime)
      : new Date(now.getTime() - (connectCfg.searchLookbackDays || 7) * 864e5);
    if (isNaN(endTime.getTime())) endTime = now;
    if (isNaN(startTime.getTime()))
      startTime = new Date(endTime.getTime() - 7 * 864e5);

    let pageSize = parseInt(req.query.pageSize, 10) || 15;
    if (pageSize < 1 || pageSize > 100) pageSize = 15;
    let page = parseInt(req.query.page, 10) || 1;
    if (page < 1) page = 1;

    // 索引启用：直接查 DynamoDB（一次 Query），跳过实时归并
    if (emailIndex) {
      const r = await emailIndex.listThreads({
        status: "Read",
        startTime,
        endTime,
        page,
        pageSize,
      });
      return res.json({
        total: r.total,
        page: r.page,
        pageSize: r.pageSize,
        totalPages: r.totalPages,
        threads: r.threads,
      });
    }

    // 命中缓存则复用（无限滚动翻页时避免重复归并）
    const cacheKey = startTime.toISOString() + "_" + endTime.toISOString();
    if (
      !(
        threadsCache.key === cacheKey &&
        Date.now() - threadsCache.at < THREADS_TTL_MS
      ) ||
      page === 1
    ) {
      threadsCache.key = cacheKey;
      threadsCache.at = Date.now();
      threadsCache.threads = await buildThreads(startTime, endTime, {
        mode: "read",
      });
    }
    const all = threadsCache.threads;

    const total = all.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (page > totalPages) page = totalPages;
    const startIdx = (page - 1) * pageSize;
    const threads = all.slice(startIdx, startIdx + pageSize);

    res.json({ total, page, pageSize, totalPages, threads });
  } catch (err) {
    console.error("历史邮件查询失败:", err);
    res.status(500).json({ error: err.message || String(err) });
  }
});

// ============================================================
// Unread：未读邮件（与 Read 相同的线程分组逻辑，但仅显示联系属性
//   Unread=true 的邮件；不再从排队队列获取）。
// ============================================================
const unreadCache = { key: null, at: 0, threads: [] };
const UNREAD_TTL_MS = 15000;

app.get("/api/unread-emails", async (req, res) => {
  try {
    const now = new Date();
    let endTime = req.query.endTime ? new Date(req.query.endTime) : now;
    let startTime = req.query.startTime
      ? new Date(req.query.startTime)
      : new Date(now.getTime() - (connectCfg.searchLookbackDays || 7) * 864e5);
    if (isNaN(endTime.getTime())) endTime = now;
    if (isNaN(startTime.getTime()))
      startTime = new Date(endTime.getTime() - 7 * 864e5);

    let pageSize = parseInt(req.query.pageSize, 10) || 15;
    if (pageSize < 1 || pageSize > 100) pageSize = 15;
    let page = parseInt(req.query.page, 10) || 1;
    if (page < 1) page = 1;

    // 索引启用：直接查 DynamoDB（一次 Query），跳过实时归并
    if (emailIndex) {
      const r = await emailIndex.listThreads({
        status: "Unread",
        startTime,
        endTime,
        page,
        pageSize,
      });
      return res.json({
        total: r.total,
        totalEmails: r.totalEmails,
        page: r.page,
        pageSize: r.pageSize,
        totalPages: r.totalPages,
        threads: r.threads,
      });
    }

    const cacheKey = startTime.toISOString() + "_" + endTime.toISOString();
    if (
      !(
        unreadCache.key === cacheKey &&
        Date.now() - unreadCache.at < UNREAD_TTL_MS
      ) ||
      page === 1
    ) {
      unreadCache.key = cacheKey;
      unreadCache.at = Date.now();
      unreadCache.threads = await buildThreads(startTime, endTime, {
        mode: "unread",
      });
    }
    const all = unreadCache.threads;

    const total = all.length;
    const totalEmails = all.reduce((n, t) => n + (t.count || 0), 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (page > totalPages) page = totalPages;
    const startIdx = (page - 1) * pageSize;
    const threads = all.slice(startIdx, startIdx + pageSize);

    res.json({ total, totalEmails, page, pageSize, totalPages, threads });
  } catch (err) {
    console.error("未读邮件查询失败:", err);
    res.status(500).json({ error: err.message || String(err) });
  }
});

// 设置某封邮件的处理状态（通用接口）：把其联系属性 EmailStatus 置为指定值。
// body: { contactId, status }，status ∈ Unread | Read | Trash | NoNeedReply
app.post("/api/set-status", async (req, res) => {
  try {
    const { contactId, status } = req.body || {};
    if (!contactId) return res.status(400).json({ error: "缺少 contactId" });
    if (!VALID_EMAIL_STATUSES.has(status)) {
      return res.status(400).json({
        error:
          "非法 status，仅支持: " + Array.from(VALID_EMAIL_STATUSES).join(", "),
      });
    }
    const initialId = await setEmailStatus(contactId, status);
    res.json({ success: true, contactId, status, initialContactId: initialId });
  } catch (err) {
    console.error("更新邮件状态失败:", err.message);
    res.status(500).json({ error: err.message || String(err) });
  }
});

// ============================================================
// 读取某个邮件联系的历史来往记录（按 contact id 分组）
// ============================================================
function formatFileSize(bytes) {
  if (bytes == null || isNaN(bytes)) return null;
  const b = Number(bytes);
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
  return (b / (1024 * 1024)).toFixed(1) + " MB";
}

/**
 * 读取某联系的邮件内容：正文（EMAIL_MESSAGE）+ 附件（ATTACHMENT）。
 * - 正文：用 GetAttachedFile 拿到预签名 URL，服务端取回 JSON 解析出 contentType/正文；
 * - 附件：用 GetAttachedFile 拿到文件名、大小、状态（仅 APPROVED 状态可下载）。
 *   注意：这里**不返回预签名下载 URL**——GetAttachedFile 生成的 URL 最长仅
 *   300 秒即过期，而座席可能打开邮件很久后才点开附件、且会跨天反复查看同一封邮件，
 *   若把 URL 写进列表响应会很快失效。因此下载链接改由 /api/attachment 在**点击时**
 *   按需实时生成（见下方路由），列表只返回稳定、不会过期的元信息。
 */
async function loadEmailMessages(contactId, contactArn) {
  const messages = [];
  const attachments = [];
  try {
    const refResp = await connectClient.send(
      new ListContactReferencesCommand({
        InstanceId: connectCfg.instanceId,
        ContactId: contactId,
        ReferenceTypes: ["EMAIL_MESSAGE", "ATTACHMENT"],
      })
    );
    for (const ref of refResp.ReferenceSummaryList || []) {
      // ---- 邮件正文 ----
      const em = ref.EmailMessage;
      if (em && em.Name) {
        try {
          const gf = await connectClient.send(
            new GetAttachedFileCommand({
              InstanceId: connectCfg.instanceId,
              FileId: em.Name,
              AssociatedResourceArn: contactArn,
            })
          );
          const url = gf.DownloadUrlMetadata && gf.DownloadUrlMetadata.Url;
          if (!url) continue;
          const resp = await fetch(url);
          const json = await resp.json();
          messages.push({
            contentType: json.contentType || "text/plain",
            content: json.messageContent || "",
          });
        } catch (e) {
          messages.push({
            contentType: "text/plain",
            content: "(无法读取邮件内容: " + e.message + ")",
          });
        }
        continue;
      }

      // ---- 附件 ----
      const att = ref.Attachment;
      if (att && att.Name) {
        const item = {
          id: att.Name,
          name: att.Value || att.Name,
          status: att.Status || null,
          sizeBytes: null,
          sizeText: null,
          // 是否可下载由状态决定；下载 URL 不在此返回，改由 /api/attachment 按需生成
          downloadable: att.Status === "APPROVED",
        };
        try {
          const gf = await connectClient.send(
            new GetAttachedFileCommand({
              InstanceId: connectCfg.instanceId,
              FileId: att.Name,
              AssociatedResourceArn: contactArn,
            })
          );
          if (gf.FileName) item.name = gf.FileName;
          if (gf.FileStatus) {
            item.status = gf.FileStatus;
            item.downloadable = gf.FileStatus === "APPROVED";
          }
          if (gf.FileSizeInBytes != null) {
            item.sizeBytes = Number(gf.FileSizeInBytes);
            item.sizeText = formatFileSize(gf.FileSizeInBytes);
          }
        } catch (e) {
          // 取元信息失败不影响列表展示，保留引用里的基本信息即可
          console.error("GetAttachedFile(附件元信息) 失败:", att.Name, e.message);
        }
        attachments.push(item);
      }
    }
  } catch (e) {
    console.error("ListContactReferences 失败:", contactId, e.message);
  }
  return { messages, attachments };
}

app.get("/api/history", async (req, res) => {
  try {
    const contactId = req.query.contactId;
    if (!contactId) return res.status(400).json({ error: "缺少 contactId" });

    const members = await listThreadMembers(contactId);
    if (!members.length) {
      members.push({ ContactId: contactId });
    }

    // 转接前身集合（被后继取代，应折叠丢弃）
    const droppedIds = new Set();
    members.forEach((m) => {
      if (m.PreviousContactId) droppedIds.add(m.PreviousContactId);
    });

    // 计算被点击联系的“有效时间点”：若它是被转接取代的前身，则前进到其后继，
    // 保证以正确的时间点截断会话历史。
    const byPrev = new Map();
    members.forEach((m) => {
      if (m.PreviousContactId) byPrev.set(m.PreviousContactId, m);
    });
    const byId = new Map(members.map((m) => [m.ContactId, m]));
    let effId = contactId;
    const guard = new Set();
    while (byPrev.has(effId) && !guard.has(effId)) {
      guard.add(effId);
      effId = byPrev.get(effId).ContactId;
    }
    const effMember = byId.get(effId);
    const effTs = effMember
      ? new Date(effMember.InitiationTimestamp).getTime()
      : Date.now();

    // 只展示：未被转接取代 + 发起时间 <= 点击联系（即“该邮件之前及其本身”的往来），
    // 按时间升序（前端会倒序渲染，最新在最上）。
    const summaries = members
      .filter((m) => !droppedIds.has(m.ContactId))
      .filter(
        (m) =>
          !m.InitiationTimestamp ||
          new Date(m.InitiationTimestamp).getTime() <= effTs
      )
      .sort(
        (a, b) =>
          new Date(a.InitiationTimestamp || 0) -
          new Date(b.InitiationTimestamp || 0)
      );

    const groups = [];
    for (const s of summaries) {
      const { messages, attachments } = await loadEmailMessages(
        s.ContactId,
        s.ContactArn
      );
      // 隐藏无正文且无附件的空草稿（多为 DISCARDED 的外发草稿，既无引用也无
      // 收发人），与控制台“只保留有内容的邮件”一致，避免展示一堆空白记录。
      if (!messages.length && !attachments.length) continue;

      const info = await describeContactFull(s.ContactId);
      const inbound = info.direction === "INBOUND";
      // 收发人取联系自身端点：入站=客户->系统；出站=系统->客户
      const fromParty = inbound ? info.customer : info.system;
      const toPrimary = inbound ? info.system : info.customer;

      const toList = [];
      if (toPrimary) toList.push(toPrimary);
      info.additionalToList.forEach((r) => toList.push(r));

      let agentName = null;
      if (!inbound && info.agentId) {
        agentName = await resolveAgentName(info.agentId);
      }

      groups.push({
        contactId: s.ContactId,
        channel: s.Channel,
        initiationMethod: info.initiationMethod || s.InitiationMethod,
        initiationTimestamp: s.InitiationTimestamp,
        subject: info.subject,
        direction: inbound ? "inbound" : "outbound",
        // 兼容旧字段
        from: fromParty ? fromParty.address : null,
        to: toPrimary ? toPrimary.address : null,
        // 新增：显示名、完整收件人列表、抄送
        fromName: fromParty ? fromParty.displayName : null,
        toList: toList.map((r) => ({ address: r.address, name: r.displayName })),
        cc: info.ccList.map((r) => ({ address: r.address, name: r.displayName })),
        agent: agentName,
        messages,
        attachments,
      });
    }

    res.json({ contactId, groups });
  } catch (err) {
    console.error("获取邮件历史失败:", err);
    res.status(500).json({ error: err.message || String(err) });
  }
});

// ============================================================
// 附件下载：按需实时生成预签名 URL 并 302 重定向
//   为什么按需生成：GetAttachedFile 的预签名 URL 最长 300 秒即过期，而座席
//   往往打开邮件较久后才点开附件、并会跨天反复查看同一封邮件的附件。若把 URL
//   预生成写进列表响应会很快失效。这里在座席**点击附件时**才实时签发一个全新
//   URL 并 302 跳转，保证每次点击拿到的链接都是新鲜可用的。
//   前端只需把附件链接指向 /api/attachment?contactId=..&fileId=.. 即可。
// ============================================================
// 联系 ARN 缓存（历史联系不可变，可长期缓存，供 GetAttachedFile 复用）
const contactArnCache = new Map();
async function resolveContactArn(contactId) {
  if (contactArnCache.has(contactId)) return contactArnCache.get(contactId);
  const d = await connectClient.send(
    new DescribeContactCommand({
      InstanceId: connectCfg.instanceId,
      ContactId: contactId,
    })
  );
  const arn = (d.Contact && d.Contact.Arn) || null;
  if (arn) contactArnCache.set(contactId, arn);
  return arn;
}

app.get("/api/attachment", async (req, res) => {
  try {
    const contactId = req.query.contactId;
    const fileId = req.query.fileId;
    if (!contactId || !fileId) {
      return res.status(400).json({ error: "缺少 contactId 或 fileId" });
    }

    const arn = await resolveContactArn(contactId);
    if (!arn) {
      return res.status(404).json({ error: "无法解析联系 ARN，附件不可下载" });
    }

    const gf = await connectClient.send(
      new GetAttachedFileCommand({
        InstanceId: connectCfg.instanceId,
        FileId: fileId,
        AssociatedResourceArn: arn,
        UrlExpiryInSeconds: 300,
      })
    );

    const url = gf.DownloadUrlMetadata && gf.DownloadUrlMetadata.Url;
    if (!url) {
      return res.status(409).json({
        error:
          "附件当前不可下载" +
          (gf.FileStatus ? "（状态: " + gf.FileStatus + "）" : ""),
      });
    }

    // 302 跳转到刚签发的预签名 URL；浏览器随即从 S3 下载（URL 始终新鲜）
    res.redirect(302, url);
  } catch (err) {
    console.error("附件下载失败:", err.message);
    res.status(500).json({ error: err.message || String(err) });
  }
});

// ============================================================
// Reply Precheck：点击「回复 / 转发」时先校验是否具备发送条件
//   校验项：
//     1. 能否解析出当前座席 userId（座席是否已登录 / 用户名是否有效）
//     2. 座席路由配置是否启用了 EMAIL 渠道且并发 ≥ 1
//        （否则 CreateContact 会报 "User is not available to work on this contact"）
//     3. 能否解析出发件系统邮箱（收件客户邮箱可由座席在界面补填，故仅告警）
//   任一硬性条件不满足则返回 canReply=false + 友好提示，前端据此拦截并弹窗。
// ============================================================
// 座席路由配置的 EMAIL 并发能力缓存
const agentEmailCapCache = new Map();

/** 返回座席邮件渠道能力：{ ok, emailConcurrency, routingProfileName, username } */
async function getAgentEmailCapability(userId) {
  if (agentEmailCapCache.has(userId)) return agentEmailCapCache.get(userId);
  const result = {
    ok: false,
    emailConcurrency: 0,
    routingProfileName: null,
    username: null,
  };
  try {
    const u = await connectClient.send(
      new DescribeUserCommand({ InstanceId: connectCfg.instanceId, UserId: userId })
    );
    const user = u.User || {};
    result.username = user.Username || null;
    const rpId = user.RoutingProfileId;
    if (rpId) {
      const rp = await connectClient.send(
        new DescribeRoutingProfileCommand({
          InstanceId: connectCfg.instanceId,
          RoutingProfileId: rpId,
        })
      );
      const prof = rp.RoutingProfile || {};
      result.routingProfileName = prof.Name || null;
      const email = (prof.MediaConcurrencies || []).find(
        (m) => m.Channel === "EMAIL"
      );
      result.emailConcurrency = (email && email.Concurrency) || 0;
      result.ok = result.emailConcurrency >= 1;
    }
  } catch (e) {
    console.error("获取座席邮件能力失败:", userId, e.message);
  }
  // 有能力时缓存（配置基本不变）；无能力/失败不缓存，便于配置调整后即时生效
  if (result.ok) agentEmailCapCache.set(userId, result);
  return result;
}

app.post("/api/reply-precheck", async (req, res) => {
  try {
    const { contactId, username, userId: providedUserId } = req.body || {};
    if (!contactId) return res.status(400).json({ error: "缺少 contactId" });

    // 1. 座席身份
    const userId = providedUserId || (await resolveUserId(username));
    if (!userId) {
      return res.json({
        canReply: false,
        reason: "NO_AGENT",
        message: "尚未识别到当前座席，请先在右上角登录 CCP 后再回复。",
      });
    }

    // 2. 座席邮件渠道能力
    const cap = await getAgentEmailCapability(userId);
    if (!cap.ok) {
      const who = cap.username || username || userId;
      return res.json({
        canReply: false,
        reason: "NO_EMAIL_CHANNEL",
        message:
          "当前座席「" +
          who +
          "」的路由配置" +
          (cap.routingProfileName ? "（" + cap.routingProfileName + "）" : "") +
          "未启用邮件渠道，无法发送邮件回复。请改用具备邮件渠道的座席登录，或在该路由配置中启用 Email 渠道（并发≥1）。",
        agent: who,
        routingProfile: cap.routingProfileName,
      });
    }

    // 3. 发件系统邮箱（收件客户邮箱可界面补填，仅告警）
    const ep = await resolveEndpoints(contactId);
    if (!ep.systemEmail) {
      return res.json({
        canReply: false,
        reason: "NO_SYSTEM_EMAIL",
        message:
          "无法确定发件邮箱（该邮件缺少系统邮箱地址），暂时无法回复此邮件。",
      });
    }

    return res.json({
      canReply: true,
      from: ep.systemEmail,
      to: ep.customerEmail || null,
      // 客户邮箱缺失时给出轻提示（不阻断，可界面补填收件人）
      warning: ep.customerEmail
        ? null
        : "未能自动识别收件人邮箱，请在编辑器中手动填写收件人。",
    });
  } catch (err) {
    console.error("Reply Precheck 失败:", err.message);
    res.status(500).json({ error: err.message || String(err) });
  }
});

// ============================================================
// 附件上传：把一个附件关联到指定联系（回复邮件时随邮件一起发出）
//   三步式（Amazon Connect Attached Files 流程）：
//     a. StartAttachedFileUpload(AssociatedResourceArn=<新联系 ARN>,
//                                FileUseCaseType="ATTACHMENT",
//                                FileName, FileSizeInBytes)
//          → 返回预签名上传 URL（UploadUrlMetadata）+ FileId
//     b. PUT 文件字节到该预签名 URL（必须带上 HeadersToInclude 里的请求头）
//     c. CompleteAttachedFileUpload(FileId, AssociatedResourceArn=<新联系 ARN>)
//   完成后该文件即“已关联”到新联系，随后 StartOutboundEmailContact 发出的
//   邮件会自动带上这些附件。
// ============================================================
/**
 * 上传单个附件并完成关联。
 * @param {object} att { name, contentType, sizeBytes, buffer(Buffer) }
 * @param {string} associatedResourceArn 新回复联系的 ARN
 * @returns {Promise<{fileId:string, name:string}>}
 */
async function uploadAttachmentToContact(att, associatedResourceArn) {
  const fileSize = att.sizeBytes != null ? Number(att.sizeBytes) : att.buffer.length;

  // a. 申请预签名上传 URL
  const started = await connectClient.send(
    new StartAttachedFileUploadCommand({
      InstanceId: connectCfg.instanceId,
      FileName: att.name,
      FileSizeInBytes: fileSize,
      FileUseCaseType: "ATTACHMENT",
      AssociatedResourceArn: associatedResourceArn,
    })
  );
  const fileId = started.FileId;
  const meta = started.UploadUrlMetadata || {};
  const uploadUrl = meta.Url;
  if (!uploadUrl || !fileId) {
    throw new Error("StartAttachedFileUpload 未返回上传 URL / FileId");
  }

  // b. PUT 文件字节到预签名 URL（带上 HeadersToInclude 指定的请求头）
  const headers = { ...(meta.HeadersToInclude || {}) };
  if (!headers["Content-Type"] && att.contentType) {
    headers["Content-Type"] = att.contentType;
  }
  const putResp = await fetch(uploadUrl, {
    method: "PUT",
    headers,
    body: att.buffer,
  });
  if (!putResp.ok) {
    const text = await putResp.text().catch(() => "");
    throw new Error(
      "上传附件字节失败（HTTP " + putResp.status + "）: " + text.slice(0, 200)
    );
  }

  // c. 完成上传（标记文件就绪）
  await connectClient.send(
    new CompleteAttachedFileUploadCommand({
      InstanceId: connectCfg.instanceId,
      FileId: fileId,
      AssociatedResourceArn: associatedResourceArn,
    })
  );

  return { fileId, name: att.name };
}

/**
 * 轮询等待附件进入 APPROVED 状态。
 *   CompleteAttachedFileUpload 之后，附件先处于 PROCESSING（病毒扫描 / 处理中），
 *   之后才转为 APPROVED（或 REJECTED / FAILED）。若在未 APPROVED 时就调用
 *   StartOutboundEmailContact，会报 "Attachment is not approved"。
 *   这里在发送前逐个轮询 GetAttachedFile 直至 APPROVED，或超时 / 被拒则抛错。
 * @param {Array<{fileId:string,name:string}>} uploaded
 * @param {string} arn 关联联系 ARN
 */
async function waitAttachmentsApproved(uploaded, arn) {
  const TIMEOUT_MS = 60000; // 最长等待 60s
  const INTERVAL_MS = 1500; // 轮询间隔 1.5s
  for (const u of uploaded) {
    const deadline = Date.now() + TIMEOUT_MS;
    let status = null;
    while (Date.now() < deadline) {
      let gf;
      try {
        gf = await connectClient.send(
          new GetAttachedFileCommand({
            InstanceId: connectCfg.instanceId,
            FileId: u.fileId,
            AssociatedResourceArn: arn,
          })
        );
      } catch (e) {
        // 瞬时错误：短暂等待后重试
        await new Promise((r) => setTimeout(r, INTERVAL_MS));
        continue;
      }
      status = gf.FileStatus || null;
      if (status === "APPROVED") break;
      if (status === "REJECTED" || status === "FAILED") {
        throw new Error(
          "附件「" + (u.name || u.fileId) + "」未通过校验（状态: " + status + "），无法随邮件发送。"
        );
      }
      // PROCESSING：继续等待
      await new Promise((r) => setTimeout(r, INTERVAL_MS));
    }
    if (status !== "APPROVED") {
      throw new Error(
        "附件「" +
          (u.name || u.fileId) +
          "」处理超时（当前状态: " +
          (status || "未知") +
          "），请稍后重试。"
      );
    }
  }
}

/** 解析并校验请求体里的附件（base64 内嵌）。返回规范化的附件数组。 */
function normalizeAttachments(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const a of rawList) {
    if (!a || !a.name || !a.dataBase64) continue;
    let buffer;
    try {
      // 兼容前端可能带的 data URL 前缀（data:...;base64,）
      const b64 = String(a.dataBase64).replace(/^data:[^;]*;base64,/, "");
      buffer = Buffer.from(b64, "base64");
    } catch (e) {
      throw new Error("附件解码失败: " + a.name);
    }
    if (!buffer.length) continue;
    out.push({
      name: String(a.name),
      contentType: a.contentType || "application/octet-stream",
      sizeBytes: a.sizeBytes != null ? Number(a.sizeBytes) : buffer.length,
      buffer,
    });
  }
  return out;
}

// ============================================================
// Send Reply（定制化邮件界面回复，不经过 CCP）
//   Unread / Read 通用：
//     1. CreateContact(Channel=EMAIL, InitiationMethod=OUTBOUND,
//                       RelatedContactId=<被回复联系>, UserInfo={UserId})
//     2. 【对每个附件】StartAttachedFileUpload → PUT 字节 → CompleteAttachedFileUpload
//                       （AssociatedResourceArn=<新联系 ARN>，随邮件发出）
//     3. StartOutboundEmailContact(ContactId=<新联系>,
//                       FromEmailAddress=<系统邮箱>,
//                       DestinationEmailAddress=<客户邮箱>,
//                       EmailMessage={ MessageSourceType: RAW, RawMessage })
//   邮件地址等参数由服务端 DescribeContact 解析（来源于 Connect），
//   凭证与实例配置均来自 .env。
// ============================================================
app.post("/api/send-reply", async (req, res) => {
  try {
    const {
      contactId,
      username,
      userId: providedUserId,
      subject,
      body,
      contentType,
      to,
      from,
      cc,
      attachments,
    } = req.body || {};

    if (!contactId) return res.status(400).json({ error: "缺少 contactId" });
    if (!body || !String(body).trim())
      return res.status(400).json({ error: "邮件正文不能为空" });

    let userId = providedUserId || (await resolveUserId(username));
    if (!userId) {
      return res
        .status(400)
        .json({ error: "无法确定当前座席的 userId，请检查用户名: " + username });
    }

    // 解析被回复联系的系统 / 客户邮箱（权威来源，含关联联系回退），前端可覆盖收件人
    const ep = await resolveEndpoints(contactId);
    const fromEmail = from || ep.systemEmail;
    const toEmail = to || ep.customerEmail;
    if (!fromEmail) {
      return res.status(400).json({
        error: "无法确定发件邮箱（系统邮箱），该联系可能缺少 SystemEndpoint。",
      });
    }
    if (!toEmail) {
      return res.status(400).json({
        error: "无法确定收件邮箱（客户邮箱），请在界面填写收件人。",
      });
    }

    const finalSubject =
      (subject && String(subject).trim()) ||
      (ep.name ? "Re: " + ep.name : "Re:");

    // 1. 创建座席回复联系（草稿）
    //    使用 InitiationMethod=OUTBOUND + RelatedContactId=<被回复联系>。
    //    与 AGENT_REPLY 不同，OUTBOUND 的 RelatedContactId 可以是任意联系，
    //    包括已处于终止状态（已完成 / 已关闭）的历史邮件——这正是“回复历史邮件”
    //    所需（等价于 Connect 控制台的 Reply to closed）。
    //    （AGENT_REPLY 要求 RelatedContactId 必须是仍处于活动状态的入站联系，
    //     无法用于回复历史邮件，故不采用。）
    const createInput = {
      InstanceId: connectCfg.instanceId,
      Channel: "EMAIL",
      InitiationMethod: "OUTBOUND",
      RelatedContactId: contactId,
      UserInfo: { UserId: userId },
      Name: finalSubject,
    };
    let created;
    try {
      created = await connectClient.send(new CreateContactCommand(createInput));
    } catch (e) {
      // CreateContact 把回复草稿置为该座席的 CONNECTED 联系，会占用其邮件并发槽。
      // "User is not available to work on this contact" 表示该座席此刻没有可用的
      // 邮件槽位：座席离线 / 路由配置未含 Email 渠道 / 已达最大并发（含历史遗留、
      // 未发出的草稿联系累积占用槽位）。此为环境 / 座席状态问题，非本次代码改动。
      console.error("CreateContact 失败 (send-reply):", e.message);
      return res.status(500).json({
        error: e.message || String(e),
        step: "CreateContact",
        hint:
          "该座席当前无可用邮件并发槽位。请确认：座席已登录且非 Offline；其路由配置包含 Email 渠道且并发≥1；未被历史遗留的草稿联系占满槽位（可在 CCP 结束遗留邮件草稿或适当调高并发）。",
      });
    }
    const newContactId = created.ContactId;

    // CreateContact 成功后的所有步骤（附件上传 + 发送）统一在 try 中执行；
    // 一旦失败，StopContact 掉刚创建的草稿联系以**释放座席邮件槽位**，
    // 避免草稿滞留在 CONNECTED 状态累积占用槽位，最终导致后续回复都报
    // "User is not available to work on this contact"。
    const ccList = (Array.isArray(cc) ? cc : String(cc || "").split(","))
      .map((s) => String(s).trim())
      .filter(Boolean);
    let sent;
    const uploadedAttachments = [];
    try {
      // CreateContact 通常直接返回 ContactArn；个别情况下回退用 DescribeContact 解析。
      let newContactArn = created.ContactArn || null;
      if (!newContactArn) {
        newContactArn = await resolveContactArn(newContactId);
      }

      // 2. 上传附件（可选）：对每个附件执行 StartAttachedFileUpload → PUT → Complete，
      //    关联到刚创建的回复联系 ARN，使其随后随邮件一起发出。
      const files = normalizeAttachments(attachments);
      if (files.length > 0) {
        if (!newContactArn) {
          throw new Error("无法解析新回复联系的 ARN，附件无法上传。");
        }
        for (const f of files) {
          const info = await uploadAttachmentToContact(f, newContactArn);
          uploadedAttachments.push({ fileId: info.fileId, name: info.name });
        }
        // 等待所有附件转为 APPROVED，否则 StartOutboundEmailContact 会报
        // "Attachment is not approved"。
        await waitAttachmentsApproved(uploadedAttachments, newContactArn);
      }

      // 3. 发送出站邮件
      const emailMessage = {
        MessageSourceType: "RAW",
        RawMessage: {
          Subject: finalSubject,
          Body: String(body),
          ContentType: contentType || "text/html",
        },
      };

      const startInput = {
        InstanceId: connectCfg.instanceId,
        ContactId: newContactId,
        FromEmailAddress: { EmailAddress: fromEmail },
        DestinationEmailAddress: { EmailAddress: toEmail },
        EmailMessage: emailMessage,
      };

      // 抄送（可选）
      if (ccList.length > 0) {
        startInput.AdditionalRecipients = {
          CcEmailAddresses: ccList.map((addr) => ({ EmailAddress: addr })),
        };
      }

      sent = await connectClient.send(
        new StartOutboundEmailContactCommand(startInput)
      );
    } catch (stepErr) {
      // 释放刚创建但未成功发出的草稿联系，防止槽位泄漏
      try {
        await connectClient.send(
          new StopContactCommand({
            InstanceId: connectCfg.instanceId,
            ContactId: newContactId,
          })
        );
        console.error(
          "发送失败，已 StopContact 清理草稿联系:",
          newContactId,
          "原因:",
          stepErr.message
        );
      } catch (cleanupErr) {
        console.error(
          "发送失败且清理草稿联系失败:",
          newContactId,
          cleanupErr.message
        );
      }
      throw stepErr;
    }

    // 回复成功后，将被回复的邮件标记为已读（Unread=false）。
    // 回复即意味着已处理，因此从未读列表移除；失败不影响回复结果。
    let markedRead = false;
    try {
      await setContactUnreadFalse(contactId);
      markedRead = true;
    } catch (e) {
      console.error("回复后标记已读失败:", contactId, e.message);
    }

    res.json({
      success: true,
      relatedContactId: contactId,
      initiationMethod: createInput.InitiationMethod,
      draftContactId: newContactId,
      sentContactId: sent.ContactId || newContactId,
      from: fromEmail,
      to: toEmail,
      cc: ccList,
      attachments: uploadedAttachments,
      markedRead,
    });
  } catch (err) {
    console.error("Send Reply 失败:", {
      contactId: req.body && req.body.contactId,
      message: err.message,
    });
    res.status(500).json({ error: err.message || String(err) });
  }
});

// ============================================================
// 生产环境直接托管 Vite 构建产物 dist/
// ============================================================
if (process.env.NODE_ENV === "production") {
  const distPath = path.join(ROOT, "dist");
  app.use(express.static(distPath));
  app.get("*", (req, res) => {
    res.sendFile(path.join(distPath, "email_m.html"));
  });
}

app.listen(PORT, () => {
  console.log(
    `✅ Amazon Connect Email Handler API 已启动: http://localhost:${PORT}`
  );
  console.log(`   Connect 实例: ${connectCfg.instanceId}`);
  console.log(`   区域: ${connectCfg.region}`);
});
