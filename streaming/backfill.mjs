/**
 * 历史邮件回填脚本：把过去 N 天的 Amazon Connect 邮件联系写入 DynamoDB 索引表，
 * 使 Unread / Read 列表在上线时立即可用（之后的增量由 EventBridge + Lambda 维护）。
 *
 * 用法（在项目根目录）：
 *   node streaming/backfill.mjs [--days 7] [--table connect-email-index]
 *
 * 参数与凭证来源（优先级：命令行 > 环境变量 > .env）：
 *   AWS_REGION / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN
 *   CONNECT_INSTANCE_ID / CONNECT_REGION
 *   EMAIL_INDEX_TABLE（DynamoDB 表名，默认 connect-email-index）
 *   SEARCH_LOOKBACK_DAYS（回填回溯天数，默认 7；可用 --days 覆盖）
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { ConnectClient, SearchContactsCommand } from "@aws-sdk/client-connect";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createEmailIndex } from "./lambda/ingest-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../.env"), override: false });

// ---- 解析命令行参数 ----
function argVal(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const AWS_REGION = process.env.AWS_REGION || "us-east-1";
const CONNECT_REGION = process.env.CONNECT_REGION || AWS_REGION;
const INSTANCE_ID = process.env.CONNECT_INSTANCE_ID;
const TABLE_NAME = argVal("--table", process.env.EMAIL_INDEX_TABLE || "connect-email-index");
const DAYS = parseInt(argVal("--days", process.env.SEARCH_LOOKBACK_DAYS || "7"), 10) || 7;

if (!INSTANCE_ID) {
  console.error("❌ 缺少 CONNECT_INSTANCE_ID（检查 .env 或环境变量）");
  process.exit(1);
}

const credentials =
  process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
    ? {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        ...(process.env.AWS_SESSION_TOKEN
          ? { sessionToken: process.env.AWS_SESSION_TOKEN }
          : {}),
      }
    : undefined; // 未提供则用默认凭证链

const connect = new ConnectClient({ region: CONNECT_REGION, credentials });
const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient({ region: AWS_REGION, credentials }),
  { marshallOptions: { removeUndefinedValues: true } }
);

const index = createEmailIndex({
  connect,
  ddb,
  tableName: TABLE_NAME,
  instanceId: INSTANCE_ID,
});

async function main() {
  const endTime = new Date();
  const startTime = new Date(endTime.getTime() - DAYS * 864e5);

  console.log("==== 邮件历史回填 ====");
  console.log(`  实例   : ${INSTANCE_ID} (${CONNECT_REGION})`);
  console.log(`  表     : ${TABLE_NAME} (${AWS_REGION})`);
  console.log(`  时间窗 : ${startTime.toISOString()} ~ ${endTime.toISOString()} (${DAYS} 天)`);

  // 1. 拉取时间窗内所有 EMAIL 联系
  const contacts = [];
  let NextToken;
  const MAX_FETCH = 5000;
  do {
    const resp = await connect.send(
      new SearchContactsCommand({
        InstanceId: INSTANCE_ID,
        TimeRange: { Type: "INITIATION_TIMESTAMP", StartTime: startTime, EndTime: endTime },
        SearchCriteria: { Channels: ["EMAIL"] },
        Sort: { FieldName: "INITIATION_TIMESTAMP", Order: "DESCENDING" },
        MaxResults: 100,
        NextToken,
      })
    );
    (resp.Contacts || []).forEach((c) => contacts.push(c));
    NextToken = resp.NextToken;
  } while (NextToken && contacts.length < MAX_FETCH);

  console.log(`  找到联系: ${contacts.length}`);

  // 2. 逐个富化并写入（ingestContact 内部会重建其线程索引）
  let ok = 0;
  let fail = 0;
  const threadKeys = new Set();
  for (let i = 0; i < contacts.length; i++) {
    const c = contacts[i];
    try {
      const { threadKey } = await index.ingestContact(c.Id);
      threadKeys.add(threadKey);
      ok++;
    } catch (e) {
      fail++;
      console.error(`  ✗ ${c.Id}: ${e.message}`);
    }
    if ((i + 1) % 20 === 0 || i === contacts.length - 1) {
      console.log(`  进度: ${i + 1}/${contacts.length}（成功 ${ok}，失败 ${fail}）`);
    }
  }

  // 3. 收尾再重建一次各线程索引，确保同线程内后到的明细全部纳入
  console.log(`  重建 ${threadKeys.size} 条线程索引 ...`);
  for (const tk of threadKeys) {
    try {
      await index.rebuildThreadIndex(tk);
    } catch (e) {
      console.error(`  ✗ rebuild ${tk}: ${e.message}`);
    }
  }

  console.log(`✅ 回填完成：联系 ${ok} 成功 / ${fail} 失败，线程 ${threadKeys.size} 条。`);
}

main().catch((e) => {
  console.error("回填失败:", e);
  process.exit(1);
});
