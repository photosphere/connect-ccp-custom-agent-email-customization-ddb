/**
 * 邮件索引核心逻辑（Lambda / 回填脚本 / 后端读接口三方共用）
 *
 * 通过 createEmailIndex({ connect, ddb, tableName, instanceId }) 工厂注入客户端，
 * 返回一组操作：
 *   - ingestContact(contactId)      富化单个联系并写入索引（Lambda / 回填用）
 *   - rebuildThreadIndex(threadKey) 由线程内 MSG 明细重建 Unread / Read 两个索引行
 *   - applyStatus(contactId, status)就地把某联系状态写入索引并重建（后端 set-status 双写用）
 *   - listThreads({...})            按状态 + 时间窗口分页查询线程（后端读接口用）
 *
 * DynamoDB 单表结构（表名 = tableName）：
 *   MSG 明细 : PK=THREAD#<threadKey>  SK=MSG#<ts>#<contactId>
 *   索引行   : PK=THREAD#<threadKey>  SK=IDX#<Unread|Read>
 *              GSI1PK=LIST#<status>#<yyyyMM>  GSI1SK=<latestTs>
 *              含 subject / latestTimestamp / count / latest / emails（前端可直接用）
 *   联系映射 : PK=CONTACT#<contactId>  SK=MAP  (threadKey / initialContactId)
 */

import {
  DescribeContactCommand,
  ListContactReferencesCommand,
  GetContactAttributesCommand,
  DescribeUserCommand,
  ListAssociatedContactsCommand,
} from "@aws-sdk/client-connect";
import {
  PutCommand,
  QueryCommand,
  DeleteCommand,
} from "@aws-sdk/lib-dynamodb";

export const EMAIL_STATUS = {
  UNREAD: "Unread",
  READ: "Read",
  TRASH: "Trash",
  NO_NEED_REPLY: "NoNeedReply",
};
const STATUS_ATTR_KEY = "EmailStatus";

function segStr(seg, key) {
  const v = seg && seg[key];
  if (!v) return null;
  return v.ValueString ?? v.valueString ?? null;
}

function yyyymm(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "000000";
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** 枚举 [start,end] 覆盖的 yyyyMM（含首尾），倒序返回 */
function monthsBetween(start, end) {
  const out = [];
  const s = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  const e = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  let cur = s;
  while (cur <= e) {
    out.push(`${cur.getUTCFullYear()}${String(cur.getUTCMonth() + 1).padStart(2, "0")}`);
    cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1));
  }
  return out.reverse();
}

/** 与 server/index.js 的 resolveEmailStatus 对齐 */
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
  const truthy = (x) => String(x ?? "").trim().toLowerCase() === "true";
  if (truthy(attrs.Trash ?? attrs.trash)) return EMAIL_STATUS.TRASH;
  if (truthy(attrs.NoNeedToReply ?? attrs.noNeedToReply))
    return EMAIL_STATUS.NO_NEED_REPLY;
  if (truthy(attrs.Unread ?? attrs.unread ?? attrs.UNREAD))
    return EMAIL_STATUS.UNREAD;
  return EMAIL_STATUS.READ;
}

export function createEmailIndex({ connect, ddb, tableName, instanceId }) {
  if (!connect || !ddb || !tableName || !instanceId) {
    throw new Error("createEmailIndex 缺少 connect/ddb/tableName/instanceId");
  }
  const agentNameCache = new Map();

  async function resolveAgentName(agentId) {
    if (!agentId) return null;
    if (agentNameCache.has(agentId)) return agentNameCache.get(agentId);
    try {
      const resp = await connect.send(
        new DescribeUserCommand({ InstanceId: instanceId, UserId: agentId })
      );
      const u = resp.User || {};
      const info = u.IdentityInfo || {};
      const name =
        [info.FirstName, info.LastName].filter(Boolean).join(" ").trim() ||
        u.Username ||
        agentId;
      agentNameCache.set(agentId, name);
      return name;
    } catch {
      return agentId;
    }
  }

  async function contactHasBody(contactId) {
    try {
      const resp = await connect.send(
        new ListContactReferencesCommand({
          InstanceId: instanceId,
          ContactId: contactId,
          ReferenceTypes: ["EMAIL_MESSAGE"],
        })
      );
      return (resp.ReferenceSummaryList || []).some(
        (r) => r.EmailMessage && r.EmailMessage.Name
      );
    } catch {
      return false;
    }
  }

  async function getAttributes(initialContactId) {
    try {
      const a = await connect.send(
        new GetContactAttributesCommand({
          InstanceId: instanceId,
          InitialContactId: initialContactId,
        })
      );
      return a.Attributes || {};
    } catch {
      return {};
    }
  }

  async function listThreadMembers(contactId) {
    const members = [];
    let NextToken;
    do {
      const resp = await connect.send(
        new ListAssociatedContactsCommand({
          InstanceId: instanceId,
          ContactId: contactId,
          MaxResults: 100,
          NextToken,
        })
      );
      (resp.ContactSummaryList || []).forEach((s) => members.push(s));
      NextToken = resp.NextToken;
    } while (NextToken);
    return members;
  }

  /** 线程根：取线程成员中 InitiationTimestamp 最早者的 ContactId（与后端一致） */
  async function resolveThreadKey(contactId, fallbackInitialId) {
    try {
      const members = await listThreadMembers(contactId);
      if (members.length) {
        let rootId = contactId;
        let rootTs = Infinity;
        members.forEach((m) => {
          const t = new Date(m.InitiationTimestamp).getTime();
          if (isFinite(t) && t < rootTs) {
            rootTs = t;
            rootId = m.ContactId;
          }
        });
        return rootId;
      }
    } catch {
      /* 回退 */
    }
    return fallbackInitialId || contactId;
  }

  /** 富化单个联系 -> MSG 明细字段 */
  async function enrichContact(contactId) {
    const out = {
      contactId,
      initialContactId: contactId,
      previousContactId: null,
      direction: "outbound",
      subject: "(无主题)",
      from: null,
      fromName: null,
      to: null,
      customerEmail: null,
      systemEmail: null,
      agent: null,
      lastAgent: null,
      ts: null,
      initiationMethod: null,
      hasBody: false,
      status: EMAIL_STATUS.READ,
    };
    try {
      const d = await connect.send(
        new DescribeContactCommand({ InstanceId: instanceId, ContactId: contactId })
      );
      const c = d.Contact || {};
      const seg = c.SegmentAttributes || {};
      const inbound =
        (segStr(seg, "connect:Direction") || "").toUpperCase() === "INBOUND" ||
        c.InitiationMethod === "INBOUND";
      out.initialContactId = c.InitialContactId || contactId;
      out.previousContactId = c.PreviousContactId || null;
      out.direction = inbound ? "inbound" : "outbound";
      out.subject = segStr(seg, "connect:EmailSubject") || c.Name || "(无主题)";
      out.initiationMethod = c.InitiationMethod || null;
      out.ts = c.InitiationTimestamp
        ? new Date(c.InitiationTimestamp).toISOString()
        : new Date().toISOString();

      const cust = c.CustomerEndpoint || {};
      const sys = c.SystemEndpoint || {};
      out.customerEmail = cust.Address || null;
      out.systemEmail = sys.Address || null;
      const fromParty = inbound ? cust : sys;
      const toParty = inbound ? sys : cust;
      out.from = fromParty.Address || null;
      out.fromName = fromParty.DisplayName || null;
      out.to = toParty.Address || null;

      const agentId = c.AgentInfo && c.AgentInfo.Id;
      if (!inbound && agentId) out.agent = await resolveAgentName(agentId);
    } catch (e) {
      console.error("DescribeContact 失败", contactId, e.message);
    }

    out.hasBody = await contactHasBody(contactId);
    const attrs = await getAttributes(out.initialContactId);
    let status = resolveEmailStatus(attrs);
    // 外发邮件不参与“未读”：继承来的 Unread 一律视为 Read
    if (status === EMAIL_STATUS.UNREAD && out.direction !== "inbound") {
      status = EMAIL_STATUS.READ;
    }
    out.status = status;
    const la = attrs.LastAgent ?? attrs.lastAgent;
    if (la != null && String(la).trim() !== "") out.lastAgent = String(la);
    return out;
  }

  async function putMsg(threadKey, info) {
    const ts = info.ts || new Date().toISOString();
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          PK: `THREAD#${threadKey}`,
          SK: `MSG#${ts}#${info.contactId}`,
          type: "MSG",
          threadKey,
          contactId: info.contactId,
          initialContactId: info.initialContactId,
          previousContactId: info.previousContactId,
          direction: info.direction,
          subject: info.subject,
          from: info.from,
          fromName: info.fromName,
          to: info.to,
          customerEmail: info.customerEmail,
          systemEmail: info.systemEmail,
          agent: info.agent,
          lastAgent: info.lastAgent,
          hasBody: info.hasBody,
          status: info.status,
          initiationMethod: info.initiationMethod,
          ts,
          updatedAt: new Date().toISOString(),
        },
      })
    );
  }

  async function putContactMap(contactId, threadKey, initialContactId) {
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          PK: `CONTACT#${contactId}`,
          SK: "MAP",
          type: "MAP",
          contactId,
          threadKey,
          initialContactId,
        },
      })
    );
  }

  async function queryThreadMsgs(threadKey) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const resp = await ddb.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
          ExpressionAttributeValues: { ":pk": `THREAD#${threadKey}`, ":sk": "MSG#" },
          ExclusiveStartKey,
        })
      );
      (resp.Items || []).forEach((i) => items.push(i));
      ExclusiveStartKey = resp.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }

  /** MSG 明细 -> 前端使用的 brief（键名与旧 API 完全一致） */
  function msgToBrief(m) {
    return {
      id: m.contactId,
      subject: m.subject,
      direction: m.direction,
      from: m.from,
      fromName: m.fromName,
      to: m.to,
      customerEmail: m.customerEmail,
      systemEmail: m.systemEmail,
      agent: m.agent,
      hasBody: m.hasBody,
      status: m.status,
      time: m.ts,
      initialContactId: m.initialContactId,
      ...(m.lastAgent ? { lastAgent: m.lastAgent } : {}),
    };
  }

  async function writeIdxRow(threadKey, status, emails) {
    const key = { PK: `THREAD#${threadKey}`, SK: `IDX#${status}` };
    if (!emails.length) {
      await ddb.send(new DeleteCommand({ TableName: tableName, Key: key }));
      return;
    }
    const latest = emails[0];
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          ...key,
          type: "IDX",
          threadKey,
          listStatus: status,
          subject: latest.subject,
          latestTimestamp: latest.time,
          count: emails.length,
          latest,
          emails,
          GSI1PK: `LIST#${status}#${yyyymm(latest.time)}`,
          GSI1SK: latest.time,
          updatedAt: new Date().toISOString(),
        },
      })
    );
  }

  /** 由线程内 MSG 明细重建 Unread / Read 两个索引行 */
  async function rebuildThreadIndex(threadKey) {
    const msgs = await queryThreadMsgs(threadKey);
    const dropped = new Set();
    msgs.forEach((m) => {
      if (m.previousContactId) dropped.add(m.previousContactId);
    });
    const real = msgs
      .filter((m) => m.hasBody && !dropped.has(m.contactId))
      .sort((a, b) => new Date(b.ts) - new Date(a.ts))
      .map(msgToBrief);

    const unread = real.filter(
      (b) => b.direction === "inbound" && b.status === EMAIL_STATUS.UNREAD
    );
    const read = real.filter((b) => b.status !== EMAIL_STATUS.UNREAD);

    await writeIdxRow(threadKey, EMAIL_STATUS.UNREAD, unread);
    await writeIdxRow(threadKey, EMAIL_STATUS.READ, read);
  }

  /** 富化并写入单个联系（Lambda / 回填） */
  async function ingestContact(contactId) {
    const info = await enrichContact(contactId);
    const threadKey = await resolveThreadKey(contactId, info.initialContactId);
    await putContactMap(contactId, threadKey, info.initialContactId);
    await putMsg(threadKey, info);
    await rebuildThreadIndex(threadKey);
    return { threadKey, status: info.status };
  }

  /** set-status 双写：把某联系（及同一 initialContactId 的明细）状态就地更新并重建索引 */
  async function applyStatus(contactId, status) {
    let map;
    try {
      const r = await ddb.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "PK = :pk AND SK = :sk",
          ExpressionAttributeValues: { ":pk": `CONTACT#${contactId}`, ":sk": "MAP" },
        })
      );
      map = (r.Items || [])[0];
    } catch {
      /* ignore */
    }
    if (!map) return false; // 索引里还没有该联系（事件稍后会补），跳过
    const threadKey = map.threadKey;
    const initialId = map.initialContactId || contactId;

    const msgs = await queryThreadMsgs(threadKey);
    for (const m of msgs) {
      if (m.contactId !== contactId && m.initialContactId !== initialId) continue;
      let next = status;
      if (next === EMAIL_STATUS.UNREAD && m.direction !== "inbound") {
        next = EMAIL_STATUS.READ;
      }
      if (m.status === next) continue;
      await ddb.send(
        new PutCommand({
          TableName: tableName,
          Item: { ...m, status: next, updatedAt: new Date().toISOString() },
        })
      );
    }
    await rebuildThreadIndex(threadKey);
    return true;
  }

  /**
   * 按状态 + 时间窗口分页列出线程（供后端读接口）。
   * 返回结构与旧 API 一致：{ total, totalEmails, page, pageSize, totalPages, threads }
   */
  async function listThreads({ status, startTime, endTime, page = 1, pageSize = 15 }) {
    const months = monthsBetween(new Date(startTime), new Date(endTime));
    const rows = [];
    for (const mm of months) {
      let ExclusiveStartKey;
      do {
        const resp = await ddb.send(
          new QueryCommand({
            TableName: tableName,
            IndexName: "GSI1",
            KeyConditionExpression: "GSI1PK = :pk",
            ExpressionAttributeValues: { ":pk": `LIST#${status}#${mm}` },
            ScanIndexForward: false,
            ExclusiveStartKey,
          })
        );
        (resp.Items || []).forEach((i) => rows.push(i));
        ExclusiveStartKey = resp.LastEvaluatedKey;
      } while (ExclusiveStartKey);
    }
    // 落在时间窗口内并按最新时间倒序
    const startMs = new Date(startTime).getTime();
    const endMs = new Date(endTime).getTime();
    const filtered = rows.filter((r) => {
      const t = new Date(r.latestTimestamp).getTime();
      return !isFinite(t) || (t >= startMs && t <= endMs);
    });
    filtered.sort(
      (a, b) => new Date(b.latestTimestamp) - new Date(a.latestTimestamp)
    );

    const total = filtered.length;
    const totalEmails = filtered.reduce((n, r) => n + (r.count || 0), 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    let p = page < 1 ? 1 : page;
    if (p > totalPages) p = totalPages;
    const startIdx = (p - 1) * pageSize;
    const threads = filtered.slice(startIdx, startIdx + pageSize).map((r) => ({
      threadKey: r.threadKey,
      subject: r.subject,
      latestTimestamp: r.latestTimestamp,
      count: r.count,
      latest: r.latest,
      emails: r.emails || [],
    }));

    return { total, totalEmails, page: p, pageSize, totalPages, threads };
  }

  return {
    EMAIL_STATUS,
    ingestContact,
    rebuildThreadIndex,
    applyStatus,
    listThreads,
    // 供回填脚本按需使用
    enrichContact,
    resolveThreadKey,
  };
}
