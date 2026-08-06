#!/usr/bin/env bash
#
# deploy.sh —— 为指定的 Amazon Connect 实例创建“邮件事件流式写入 DynamoDB”所需的全部资源：
#   1. DynamoDB 表（含 GSI1，用于按 Unread/Read 状态 + 时间快速分页）
#   2. Lambda 函数（摄取 EMAIL 联系事件、富化后写入 DynamoDB）
#   3. Lambda 执行角色（DynamoDB / Connect 只读富化 / CloudWatch Logs 权限）
#   4. EventBridge 规则（订阅 aws.connect 的 EMAIL 联系事件并投递到 Lambda）
#
# 交互式收集参数，所有参数均有默认值（直接回车即用默认值）。
# 依赖：aws cli v2、zip、npm（用于打包 Lambda 依赖）。
# 幂等：重复运行会更新已存在的资源，不会重复创建。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAMBDA_SRC_DIR="$SCRIPT_DIR/lambda"
ENV_FILE="$SCRIPT_DIR/../.env"

# ------------------------------------------------------------------
# 小工具
# ------------------------------------------------------------------
c_info()  { printf '\033[36m%s\033[0m\n' "$*"; }
c_ok()    { printf '\033[32m%s\033[0m\n' "$*"; }
c_warn()  { printf '\033[33m%s\033[0m\n' "$*"; }
c_err()   { printf '\033[31m%s\033[0m\n' "$*" >&2; }

# prompt VAR "提示语" "默认值"
prompt() {
  local __var="$1" __msg="$2" __def="${3:-}" __ans
  if [ -n "$__def" ]; then
    read -r -p "$__msg [$__def]: " __ans || true
    __ans="${__ans:-$__def}"
  else
    read -r -p "$__msg: " __ans || true
  fi
  printf -v "$__var" '%s' "$__ans"
}

# 从 .env 读取某个键的默认值（不打印其它内容，避免泄露凭证）
env_default() {
  local key="$1" fallback="${2:-}"
  if [ -f "$ENV_FILE" ]; then
    local val
    val="$(grep -E "^${key}=" "$ENV_FILE" 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '\r' | xargs 2>/dev/null || true)"
    if [ -n "$val" ]; then printf '%s' "$val"; return; fi
  fi
  printf '%s' "$fallback"
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || { c_err "缺少依赖命令: $1，请先安装。"; exit 1; }
}

require_cmd aws
require_cmd zip
require_cmd npm

# ------------------------------------------------------------------
# 收集参数（含默认值）
# ------------------------------------------------------------------
c_info "==== Amazon Connect 邮件事件流式写入 DynamoDB —— 资源部署 ===="

DEF_REGION="$(env_default AWS_REGION us-west-2)"
DEF_INSTANCE="$(env_default CONNECT_INSTANCE_ID "")"

prompt AWS_REGION        "AWS 区域"                         "$DEF_REGION"
prompt CONNECT_INSTANCE_ID "Amazon Connect 实例 ID"         "$DEF_INSTANCE"
prompt TABLE_NAME        "DynamoDB 表名"                    "connect-email-index"
prompt FUNCTION_NAME     "Lambda 函数名"                    "connect-email-stream-ingest"
prompt ROLE_NAME         "Lambda 执行角色名"                "connect-email-stream-ingest-role"
prompt RULE_NAME         "EventBridge 规则名"               "connect-email-contact-events"
prompt LAMBDA_RUNTIME    "Lambda 运行时"                    "nodejs20.x"
prompt LAMBDA_TIMEOUT    "Lambda 超时(秒)"                  "60"
prompt LAMBDA_MEMORY     "Lambda 内存(MB)"                  "256"
prompt EVENT_BUS_NAME    "EventBridge 事件总线"             "default"

if [ -z "$CONNECT_INSTANCE_ID" ]; then
  c_err "Amazon Connect 实例 ID 不能为空。"
  exit 1
fi

# 账号 ID / ARN 派生
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text --region "$AWS_REGION")"
INSTANCE_ARN="arn:aws:connect:${AWS_REGION}:${ACCOUNT_ID}:instance/${CONNECT_INSTANCE_ID}"
ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${ROLE_NAME}"
FUNCTION_ARN="arn:aws:lambda:${AWS_REGION}:${ACCOUNT_ID}:function:${FUNCTION_NAME}"
TABLE_ARN="arn:aws:dynamodb:${AWS_REGION}:${ACCOUNT_ID}:table/${TABLE_NAME}"
RULE_ARN="arn:aws:events:${AWS_REGION}:${ACCOUNT_ID}:rule/${RULE_NAME}"

cat <<EOF

$(c_info '将创建/更新以下资源：')
  区域          : $AWS_REGION   (账号 $ACCOUNT_ID)
  Connect 实例   : $CONNECT_INSTANCE_ID
  DynamoDB 表    : $TABLE_NAME
  Lambda 函数    : $FUNCTION_NAME ($LAMBDA_RUNTIME, ${LAMBDA_MEMORY}MB, ${LAMBDA_TIMEOUT}s)
  执行角色       : $ROLE_NAME
  EventBridge 规则: $RULE_NAME (总线: $EVENT_BUS_NAME)
EOF

prompt CONFIRM "确认继续？(y/n)" "y"
case "$CONFIRM" in
  y|Y|yes|YES) ;;
  *) c_warn "已取消。"; exit 0 ;;
esac

AWS="aws --region $AWS_REGION"

# ------------------------------------------------------------------
# 1) DynamoDB 表（含 GSI1）
# ------------------------------------------------------------------
c_info "==> [1/4] DynamoDB 表"
if $AWS dynamodb describe-table --table-name "$TABLE_NAME" >/dev/null 2>&1; then
  c_warn "表 $TABLE_NAME 已存在，跳过创建。"
else
  $AWS dynamodb create-table \
    --table-name "$TABLE_NAME" \
    --billing-mode PAY_PER_REQUEST \
    --attribute-definitions \
      AttributeName=PK,AttributeType=S \
      AttributeName=SK,AttributeType=S \
      AttributeName=GSI1PK,AttributeType=S \
      AttributeName=GSI1SK,AttributeType=S \
    --key-schema \
      AttributeName=PK,KeyType=HASH \
      AttributeName=SK,KeyType=RANGE \
    --global-secondary-indexes '[
      {
        "IndexName": "GSI1",
        "KeySchema": [
          {"AttributeName": "GSI1PK", "KeyType": "HASH"},
          {"AttributeName": "GSI1SK", "KeyType": "RANGE"}
        ],
        "Projection": {"ProjectionType": "ALL"}
      }
    ]' >/dev/null
  c_info "等待表变为 ACTIVE ..."
  $AWS dynamodb wait table-exists --table-name "$TABLE_NAME"
  c_ok "已创建 DynamoDB 表 $TABLE_NAME"
fi

# ------------------------------------------------------------------
# 2) IAM 执行角色 + 内联策略
# ------------------------------------------------------------------
c_info "==> [2/4] Lambda 执行角色"
TRUST_POLICY='{
  "Version": "2012-10-17",
  "Statement": [
    {"Effect": "Allow", "Principal": {"Service": "lambda.amazonaws.com"}, "Action": "sts:AssumeRole"}
  ]
}'

if $AWS iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  c_warn "角色 $ROLE_NAME 已存在，更新信任策略。"
  $AWS iam update-assume-role-policy --role-name "$ROLE_NAME" \
    --policy-document "$TRUST_POLICY" >/dev/null
else
  $AWS iam create-role --role-name "$ROLE_NAME" \
    --assume-role-policy-document "$TRUST_POLICY" \
    --description "Execution role for Connect email stream ingest Lambda" >/dev/null
  c_ok "已创建角色 $ROLE_NAME"
fi

INLINE_POLICY=$(cat <<JSON
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "Logs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:${AWS_REGION}:${ACCOUNT_ID}:*"
    },
    {
      "Sid": "DynamoDB",
      "Effect": "Allow",
      "Action": [
        "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem",
        "dynamodb:DeleteItem", "dynamodb:Query", "dynamodb:BatchWriteItem"
      ],
      "Resource": ["${TABLE_ARN}", "${TABLE_ARN}/index/*"]
    },
    {
      "Sid": "ConnectReadForEnrichment",
      "Effect": "Allow",
      "Action": [
        "connect:DescribeContact",
        "connect:ListContactReferences",
        "connect:GetContactAttributes",
        "connect:DescribeUser",
        "connect:ListAssociatedContacts"
      ],
      "Resource": [
        "${INSTANCE_ARN}",
        "${INSTANCE_ARN}/contact/*",
        "${INSTANCE_ARN}/agent/*"
      ]
    }
  ]
}
JSON
)

$AWS iam put-role-policy --role-name "$ROLE_NAME" \
  --policy-name "connect-email-stream-ingest-policy" \
  --policy-document "$INLINE_POLICY" >/dev/null
c_ok "已附加内联权限策略"

# 新建角色需要等待 IAM 传播，避免 Lambda 创建时报 role cannot be assumed
c_info "等待 IAM 角色生效（10s）..."
sleep 10

# ------------------------------------------------------------------
# 3) 打包并部署 Lambda
# ------------------------------------------------------------------
c_info "==> [3/4] 打包并部署 Lambda"
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT

cp "$LAMBDA_SRC_DIR/index.mjs" "$LAMBDA_SRC_DIR/package.json" "$BUILD_DIR/"
c_info "安装 Lambda 依赖 ..."
( cd "$BUILD_DIR" && npm install --omit=dev --no-audit --no-fund --loglevel=error )

ZIP_PATH="$BUILD_DIR/function.zip"
( cd "$BUILD_DIR" && zip -qr "$ZIP_PATH" index.mjs package.json node_modules )

LAMBDA_ENV="Variables={TABLE_NAME=${TABLE_NAME},CONNECT_INSTANCE_ID=${CONNECT_INSTANCE_ID}}"

if $AWS lambda get-function --function-name "$FUNCTION_NAME" >/dev/null 2>&1; then
  c_warn "函数 $FUNCTION_NAME 已存在，更新代码与配置。"
  $AWS lambda update-function-code \
    --function-name "$FUNCTION_NAME" \
    --zip-file "fileb://$ZIP_PATH" >/dev/null
  $AWS lambda wait function-updated --function-name "$FUNCTION_NAME"
  $AWS lambda update-function-configuration \
    --function-name "$FUNCTION_NAME" \
    --runtime "$LAMBDA_RUNTIME" \
    --handler "index.handler" \
    --timeout "$LAMBDA_TIMEOUT" \
    --memory-size "$LAMBDA_MEMORY" \
    --role "$ROLE_ARN" \
    --environment "$LAMBDA_ENV" >/dev/null
  $AWS lambda wait function-updated --function-name "$FUNCTION_NAME"
else
  $AWS lambda create-function \
    --function-name "$FUNCTION_NAME" \
    --runtime "$LAMBDA_RUNTIME" \
    --handler "index.handler" \
    --timeout "$LAMBDA_TIMEOUT" \
    --memory-size "$LAMBDA_MEMORY" \
    --role "$ROLE_ARN" \
    --environment "$LAMBDA_ENV" \
    --zip-file "fileb://$ZIP_PATH" >/dev/null
  $AWS lambda wait function-active --function-name "$FUNCTION_NAME"
  c_ok "已创建 Lambda 函数 $FUNCTION_NAME"
fi

# ------------------------------------------------------------------
# 4) EventBridge 规则 + 目标 + Lambda 调用权限
# ------------------------------------------------------------------
c_info "==> [4/4] EventBridge 规则"
EVENT_PATTERN=$(cat <<JSON
{
  "source": ["aws.connect"],
  "detail-type": ["Amazon Connect Contact Event"],
  "detail": {
    "channel": ["EMAIL"],
    "instanceArn": ["${INSTANCE_ARN}"]
  }
}
JSON
)

$AWS events put-rule \
  --name "$RULE_NAME" \
  --event-bus-name "$EVENT_BUS_NAME" \
  --event-pattern "$EVENT_PATTERN" \
  --state ENABLED \
  --description "Amazon Connect EMAIL contact events -> ${FUNCTION_NAME}" >/dev/null
c_ok "已创建/更新规则 $RULE_NAME"

# 允许该规则调用 Lambda（幂等：先删旧的同名 statement）
$AWS lambda remove-permission --function-name "$FUNCTION_NAME" \
  --statement-id "allow-eventbridge-${RULE_NAME}" >/dev/null 2>&1 || true
$AWS lambda add-permission \
  --function-name "$FUNCTION_NAME" \
  --statement-id "allow-eventbridge-${RULE_NAME}" \
  --action "lambda:InvokeFunction" \
  --principal events.amazonaws.com \
  --source-arn "$RULE_ARN" >/dev/null
c_ok "已授权 EventBridge 调用 Lambda"

# 绑定目标
$AWS events put-targets \
  --rule "$RULE_NAME" \
  --event-bus-name "$EVENT_BUS_NAME" \
  --targets "Id=1,Arn=${FUNCTION_ARN}" >/dev/null
c_ok "已将 Lambda 设为规则目标"

# ------------------------------------------------------------------
# 可选：历史邮件回填
# ------------------------------------------------------------------
prompt RUN_BACKFILL "现在回填历史邮件到该表吗？(y/n)" "y"
case "$RUN_BACKFILL" in
  y|Y|yes|YES)
    prompt BACKFILL_DAYS "回填回溯天数" "$(env_default SEARCH_LOOKBACK_DAYS 7)"
    if command -v node >/dev/null 2>&1; then
      c_info "==> 运行回填（可能耗时，取决于历史邮件量）..."
      EMAIL_INDEX_TABLE="$TABLE_NAME" \
      EMAIL_INDEX_REGION="$AWS_REGION" \
      AWS_REGION="$AWS_REGION" \
      CONNECT_INSTANCE_ID="$CONNECT_INSTANCE_ID" \
        node "$SCRIPT_DIR/backfill.mjs" --table "$TABLE_NAME" --days "$BACKFILL_DAYS" \
        || c_warn "回填未成功完成，可稍后手动运行：node streaming/backfill.mjs --table $TABLE_NAME --days $BACKFILL_DAYS"
    else
      c_warn "未找到 node，跳过回填。稍后可手动运行：node streaming/backfill.mjs --table $TABLE_NAME --days $BACKFILL_DAYS"
    fi
    ;;
  *) c_info "已跳过回填。" ;;
esac

# ------------------------------------------------------------------
# 完成
# ------------------------------------------------------------------
cat <<EOF

$(c_ok '✅ 部署完成')

资源清单：
  DynamoDB 表      : $TABLE_ARN  (GSI: GSI1)
  Lambda 函数      : $FUNCTION_ARN
  执行角色         : $ROLE_ARN
  EventBridge 规则 : $RULE_ARN

后续：
  1. 新的邮件联系事件将自动写入 DynamoDB。可在 CloudWatch Logs
     /aws/lambda/${FUNCTION_NAME} 查看处理日志。
  2. 让后端使用该索引：在项目根目录 .env 中设置
       EMAIL_INDEX_TABLE=${TABLE_NAME}
     然后重启后端（npm run dev / npm start）。设置后 /api/unread-emails、
     /api/history-emails 会直接查 DynamoDB，/api/set-status 会双写本表。
     不设置则自动回退到原有实时归并逻辑（行为不变）。
  3. 如未在上一步回填，可随时手动回填历史：
       node streaming/backfill.mjs --table ${TABLE_NAME} --days 7

验证事件是否流入（示例）：
  aws --region $AWS_REGION dynamodb scan --table-name $TABLE_NAME --max-items 5
EOF
