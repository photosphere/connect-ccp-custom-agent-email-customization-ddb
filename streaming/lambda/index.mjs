/**
 * Amazon Connect EMAIL 联系事件 -> DynamoDB 摄取处理器（EventBridge 触发）。
 *
 * 事件模式：source=aws.connect, detail-type="Amazon Connect Contact Event",
 *          detail.channel=EMAIL。
 * 核心逻辑封装在 ingest-core.mjs（Lambda / 回填 / 后端读接口三方共用）。
 *
 * 环境变量：
 *   TABLE_NAME          DynamoDB 表名（必填）
 *   CONNECT_INSTANCE_ID Connect 实例 ID（必填）
 */

import { ConnectClient } from "@aws-sdk/client-connect";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createEmailIndex } from "./ingest-core.mjs";

const TABLE_NAME = process.env.TABLE_NAME;
const INSTANCE_ID = process.env.CONNECT_INSTANCE_ID;

const connect = new ConnectClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const index = createEmailIndex({
  connect,
  ddb,
  tableName: TABLE_NAME,
  instanceId: INSTANCE_ID,
});

function pick(obj, ...keys) {
  for (const k of keys) if (obj && obj[k] != null) return obj[k];
  return undefined;
}

export const handler = async (event) => {
  if (!TABLE_NAME || !INSTANCE_ID) {
    throw new Error("缺少环境变量 TABLE_NAME / CONNECT_INSTANCE_ID");
  }

  // 常规为单个 EventBridge 事件；兼容 SQS/批量场景
  const events = Array.isArray(event?.Records)
    ? event.Records.map((r) => (r.body ? JSON.parse(r.body) : r))
    : [event];

  for (const ev of events) {
    const detail = ev.detail || ev;
    const channel = (pick(detail, "channel", "Channel") || "").toUpperCase();
    if (channel !== "EMAIL") continue;

    const contactId = pick(detail, "contactId", "ContactId");
    const eventType = pick(detail, "eventType", "EventType") || "";
    if (!contactId) continue;

    try {
      const { threadKey, status } = await index.ingestContact(contactId);
      console.log(
        `已处理 ${eventType} contact=${contactId} thread=${threadKey} status=${status}`
      );
    } catch (e) {
      console.error("处理事件失败", contactId, eventType, e);
      throw e; // 交给 Lambda/EventBridge 重试
    }
  }

  return { ok: true };
};
