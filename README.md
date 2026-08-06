# Amazon Connect 邮件处理器（定制化回复版）

在参考项目 [connect-ccp-custom-agent-email](https://github.com/photosphere/connect-ccp-custom-agent-email) 的基础上，
将邮件回复从「打开 Amazon Connect CCP 编辑」改造为「页面内定制化富文本编辑器直接发送」，
提供 Gmail / Outlook 风格的阅读窗格，支持回复 / 转发与草稿保留。

## 功能

1. **顶部登录与状态**：使用 `amazon-connect-streams` 初始化 CCP（离屏隐藏），用于座席登录（获取 `username` / `userId`）以及处理电话 / Chat 实时渠道浮层。邮件回复**不再**使用 CCP。
2. **邮件处理状态（通用联系属性 `EmailStatus`）**：邮件的处理状态统一用一个自定义联系属性 `EmailStatus` 表示，取值为 `Unread` / `Read` / `Trash` / `NoNeedReply`（取代旧的布尔属性 `Unread=true/false`）。
   - 读写通过 [GetContactAttributes](https://docs.aws.amazon.com/connect/latest/APIReference/API_GetContactAttributes.html) / [UpdateContactAttributes](https://docs.aws.amazon.com/connect/latest/APIReference/API_UpdateContactAttributes.html)，属性存储在 `InitialContactId` 上（转接场景下取初始联系）。
   - **向后兼容**：读取时若不存在 `EmailStatus`，会回退解析旧的布尔属性（`Trash` / `NoNeedToReply` / `Unread`），都没有则默认视为 `Read`；写入 `EmailStatus` 时会同步镜像一份旧 `Unread` 布尔属性（仅 `Unread` 状态为 `true`），保证仍读旧属性的逻辑不受影响。
   - 前提：由入站流程或其它方式在邮件联系上设置该属性；未设置的（历史）邮件按上述回退规则处理。
3. **Unread（未读邮件，按会话线程分组）**：与 Read 相同的线程分组逻辑，但**不再从排队队列获取**，而是从历史邮件中**仅筛选 `EmailStatus=Unread` 的入站邮件**：
   - 通过 `SearchContacts` + `ListAssociatedContacts` 归并线程，对每封有正文的真实邮件读取 `EmailStatus`，**仅保留“入站且状态为 `Unread`”的邮件**（线程内无此类邮件则不显示）。
   - 注意：“未读”只对**入站客户邮件**有意义。座席回复 / 外发邮件即使因 Connect 在创建回复时复制了入站联系的属性而带有 `Unread`，也**不会**出现在 Unread（它们始终归入 Read），避免回复后线程仍停留在未读。
   - 若联系带有自定义属性 `LastAgent`，列表项会额外显示「上一处理座席」；没有该属性则不显示。
   - **在 Unread 中回复某封邮件并发送成功后，后端会自动把该联系的状态置为 `Read`**（回复即已处理），前端随即刷新未读列表将其移除。
   - 徽标显示未读邮件数量；滚动到底部自动加载更多。
4. **Read（历史邮件，按会话线程分组）**：调用 `SearchContacts`（`Channel=EMAIL`、已断开=已完成）查询历史邮件，并**按邮件线程（thread）归并**，与 Outlook 会话视图一致。**排除仍处于 `Unread` 的入站邮件**，其余邮件（已读入站、`Trash` / `NoNeedReply`、以及所有外发/座席回复）都归入 Read——与 Unread 标签互补。
   - 每条线程折叠为**一行**，展示该线程**最新一封**邮件（方向、发件人、时间）与**往来邮件数量**（如 `4 封`）。
   - 有多封时可点击箭头**展开 / 收缩**，查看该线程内其余历史邮件；点击任意一封在右侧打开详情。
   - 只统计 / 展示**有正文的真实邮件**，自动隐藏空的已丢弃草稿。
   - 列表按线程最新时间倒序，**滚动到底部自动加载更多**（按线程分页）。
   - 线程归并通过 `ListAssociatedContacts` 完成（每条线程一次调用，结果带短 TTL 缓存）；历史联系不可变，其概要信息长期缓存，滚动翻页几乎不重复请求。
5. **状态操作下拉（Unread / Read / 详情页通用）**：每封邮件（列表卡片、展开行、详情工具栏）都带一个**状态下拉**：
   - 下拉按钮显示该邮件的**当前状态**（`Unread` / `Read` / `Trash` / `No Need to Reply`），菜单提供切换到**其它三个状态**的操作（`Mark as Read` / `Mark as Unread` / `Trash` / `No Need to Reply`）。
   - 点击任一选项调用 `POST /api/set-status` 更新 `EmailStatus`，**成功后不重新加载列表**，而是就地把页面上所有对应该 `contactId` 的下拉刷新为最新状态（避免每次修改都整表重载、也能立即看到修改后的真实属性）。
   - 右侧详情：**再次点击已选中的同一封邮件不会重复调用 API 重新加载**；**初始未选中任何邮件时详情区显示空白占位提示**。
6. **邮件详情 / 会话线程（Gmail / Outlook 风格）**：选中任一联系后，右侧以阅读窗格展示：
   - 顶部大号主题标题 + 状态标签，下方一排「回复 / 转发」工具栏，以及显示该邮件当前状态、可切换状态的**状态下拉**。
   - 会话按时间排列为**可折叠消息卡片**：头像（客户来信橙色 / 座席回复蓝色）、发件人、方向标签、时间；折叠态显示正文预览，展开态显示「发件人 / 收件人 / 时间」与正文；**默认只展开最新一封**。
   - 每封消息底部有独立的「回复 / 转发」快捷按钮。
   - 后端链路：`ListAssociatedContacts` → 每个联系 `DescribeContact` + `ListContactReferences`(EMAIL_MESSAGE) → `GetAttachedFile`(预签名 URL) → 下载解析；正文在沙箱 `iframe` 中渲染（禁用脚本，防 XSS）。
   - 每封消息的**方向 / 主题**取自 `SegmentAttributes`（`connect:Direction` / `connect:EmailSubject`），**发件人 / 收件人 / 抄送**取自联系自身的 `CustomerEndpoint` / `SystemEndpoint`（含 **DisplayName**）与 `AdditionalEmailRecipients`，与 Connect 控制台展示一致。
   - **只展示“该邮件及其之前”的会话**：点击线程中某封邮件时，仅显示其**发起时间及更早**的往来邮件（即这封邮件当时能看到的历史），而不是整条线程；点击最新一封才会看到全部。
   - **无正文的空草稿**（多为 `DISCARDED` 的外发草稿）会被隐藏；**转接产生的重复联系**（前身被 `TRANSFERRED`、后继 `PreviousContactId` 指向它，承载同一封邮件）会被折叠，客户的同一封邮件只显示一次。
7. **定制化回复 / 转发（Unread / Read 通用）**：点击「回复」或「转发」在页面内打开 Quill 富文本编辑器：
   - **发送条件预检查**：点击「回复 / 转发」时先调用 `/api/reply-precheck` 校验是否具备发送条件——座席是否已登录、其路由配置是否启用了邮件渠道（并发≥1）、发件系统邮箱是否可解析。任一硬性条件不满足会**弹出友好提示并中止**（不打开编辑器），例如当前座席路由配置未含 Email 渠道时会明确提示改用具备邮件渠道的座席或启用该渠道，避免写完内容点发送才报 `User is not available to work on this contact`。（收件人邮箱缺失不阻断，仅提示手动填写；预检查网络异常时放行，交由发送环节兜底。）
   - **回复**：自动填客户邮箱为收件人，主题 `Re: …`，正文带引用原文。
   - **转发**：收件人留空待填，主题 `Fwd: …`，正文带「转发的邮件」引用块。
   - **添加附件**：编辑器底部有「添加附件」按钮，可选择一个或多个文件随邮件一起发出，已选文件以可删除的 chip 展示；单封邮件附件总大小上限约 20MB（与后端请求体上限匹配）。附件仅存于内存，不写入草稿。
   - 点击「发送」后，后端 `/api/send-reply` 通过 [CreateContact](https://docs.aws.amazon.com/connect/latest/APIReference/API_CreateContact.html) 创建座席回复联系；若带附件，则**对每个附件**依次调用 [StartAttachedFileUpload](https://docs.aws.amazon.com/connect/latest/APIReference/API_StartAttachedFileUpload.html)（拿预签名上传 URL）→ `PUT` 文件字节 → [CompleteAttachedFileUpload](https://docs.aws.amazon.com/connect/latest/APIReference/API_CompleteAttachedFileUpload.html) 关联到新联系；随后**轮询 `GetAttachedFile` 等待附件转为 `APPROVED`**（上传完成后附件先处于 `PROCESSING` 病毒扫描 / 处理中，未 `APPROVED` 就发送会报 `Attachment is not approved`）；最后调用 [StartOutboundEmailContact](https://docs.aws.amazon.com/connect/latest/APIReference/API_StartOutboundEmailContact.html)（`RAW` 邮件）发送，已关联的附件随邮件一起发出。
8. **草稿保留**：正在编辑但尚未发送的邮件会按 `contactId` 保存到 `localStorage`（记录回复 / 转发模式，编辑时自动防抖保存、切换联系时保存）。切换到其它邮件查看再切回可继续编辑，列表中带「草稿」标记。仅在**确有编辑**时才生成草稿（避免一点开就产生空草稿）；发送成功或点击「丢弃」后清除。
9. **AWS 凭证在环境变量中**：所有服务端 API 用到的 AWS 凭证及 Connect 配置均放在 `.env` 文件，凭证不会下发到浏览器。

> 说明：`SearchContacts`、`CreateContact`、`StartOutboundEmailContact`、`StartAttachedFileUpload` / `CompleteAttachedFileUpload`（附件）、`GetContactAttributes` / `UpdateContactAttributes` 及查看历史相关 API 都需要 AWS 凭证签名调用，因此统一由 Node.js 后端（`server/index.js`）代理执行；前端页面只与本后端交互。

### 关键实现细节

- **邮箱地址回退解析**：`OUTBOUND` 邮件联系自身通常不带 `SystemEndpoint` / `CustomerEndpoint`，其地址在关联的入站联系上。回复可能形成多级 `RelatedContactId` 链（`OUTBOUND → OUTBOUND → … → AGENT_REPLY / TRANSFER / INBOUND`），因此服务端会**沿 `RelatedContactId` 逐级向上查找**（含环路保护与最大深度），补全客户 / 系统邮箱与主题，用于 Read 列表展示与回复发送。
- **回复 / 转发采用 `InitiationMethod=OUTBOUND` + `RelatedContactId=<被回复联系>`**：`CreateContact` 的 `OUTBOUND` 发起方式允许 `RelatedContactId` 为**任意联系（包括已完成 / 已关闭的历史邮件）**，等价于 Connect 控制台的 “Reply to closed”，因此可直接回复历史邮件。
  > 为什么不用 `AGENT_REPLY`：它要求 `RelatedContactId` 必须是**仍处于活动状态的入站（INBOUND）**邮件联系——历史邮件的入站联系已处于终止状态（terminal），会报 `is not an inbound email contact` 或 `already in a terminal State`，无法用于回复历史邮件。
- **邮件状态解析（`resolveEmailStatus`）**：读取属性时**优先取通用属性 `EmailStatus`**（大小写不敏感，兼容 `NoNeedReply` / `NoNeedToReply` 等写法）；若不存在则**回退旧版布尔属性**，按 `Trash` → `NoNeedToReply` → `Unread` 的优先级判断，全都没有时默认 `Read`。写入统一走 `setEmailStatus`，除写 `EmailStatus` 外还**镜像一份旧 `Unread` 布尔属性**（仅 `Unread` 状态为 `true`）。
- **“未读”只对入站邮件生效**：`buildThreads` 逐封解析状态时，若某封邮件解析出 `Unread` 但**方向不是入站**（座席回复 / 外发邮件因创建回复时继承了属性），会强制改判为 `Read`，因此外发邮件永远不会出现在 Unread。
- **状态属性存于 `InitialContactId`**：读（`getContactAttributes`）与写（`updateContactAttrs`）都先解析联系的 `InitialContactId` 再操作，保证同一线程 / 转接链上读写同一份属性；写入后会**将 Unread / Read 两个列表缓存置为失效**（`unreadCache` / `threadsCache`），下次列表刷新即时反映。
- **状态切换后就地更新、不重载列表**：前端点击状态下拉调用 `POST /api/set-status` 成功后，通过选择器 `.status-dropdown[data-contact-id="…"]` 找到页面上**所有**对应该联系的下拉（列表卡片、展开行、详情工具栏）**原地重渲染**为最新状态，而不重新拉取整个列表；若该联系正显示在右侧详情，也同步更新其内存状态。下拉菜单以 `position: fixed` 挂到 `document.body` 并按按钮位置定位，避免被左侧滚动容器的 `overflow` 裁剪。
- **详情加载去重与初始空白**：再次点击**已选中的同一封邮件**时直接返回、不重复请求 `/api/history`；初始未选中任何邮件时，详情区显示静态空白占位（`从左侧选择一个 Email Contact 查看详情并回复。`）。状态切换后邮件仍保留在详情区并就地更新，不会被清空。

## 目录结构

```
.
├── email_m.html          # 前端页面（Vite 入口）
├── src/
│   └── main_m_plus.js    # 前端逻辑（CCP 初始化、邮件列表、Gmail 风格阅读窗格、回复/转发编辑器、草稿保留）
├── server/
│   └── index.js          # Node.js/Express 后端，代理调用 Connect API（可选接入 DynamoDB 索引）
├── streaming/            # 邮件列表加速方案（EventBridge + Lambda + DynamoDB，见下文「列表加速」）
│   ├── deploy.sh         # 交互式部署脚本：一键创建 DynamoDB 表 / Lambda / 执行角色 / EventBridge 规则
│   ├── backfill.mjs      # 历史邮件回填脚本（把过去 N 天的邮件写入索引表）
│   └── lambda/
│       ├── index.mjs         # Lambda 事件处理器（EventBridge 触发）
│       ├── ingest-core.mjs   # 摄取/重建/查询核心逻辑（Lambda / 回填 / 后端读接口三方共用）
│       └── package.json
├── .env                  # 实际配置（含 AWS 凭证，已加入 .gitignore）
├── vite.config.js        # Vite 配置（dev 端口 8080，/api 代理到 3001）
└── package.json
```

## 配置

在 `.env` 中填写以下环境变量：

| 变量 | 说明 |
| --- | --- |
| `PORT` | 后端监听端口，默认 3001（需与 `vite.config.js` 中的代理目标一致） |
| `AWS_REGION` | AWS 区域，如 `us-west-2` |
| `AWS_ACCESS_KEY_ID` | AWS Access Key ID |
| `AWS_SECRET_ACCESS_KEY` | AWS Secret Access Key |
| `AWS_SESSION_TOKEN` | （可选）临时凭证的 Session Token |
| `CONNECT_INSTANCE_ID` | Amazon Connect 实例 ID |
| `CONNECT_REGION` | 调用 Connect API 的区域（缺省用 `AWS_REGION`） |
| `SEARCH_LOOKBACK_DAYS` | `SearchContacts` 回溯天数，默认 7 |
| `CONNECT_HISTORY_INITIATION_METHODS` | （可选）历史邮件按发起方式过滤，留空=不限制 |
| `EMAIL_INDEX_TABLE` | （可选）DynamoDB 索引表名。**设置后 Unread / Read 列表改为查 DynamoDB（一次 Query），大幅加速**；留空或删除则回退到原有实时归并逻辑（行为不变）。表由 `streaming/deploy.sh` 创建。 |
| `EMAIL_INDEX_REGION` | （可选）索引表所在区域，缺省用 `AWS_REGION` |

> CCP 初始化相关的值（`instanceURL`、`instanceCCPURL`、`instanceRegion`、`loginURL`）硬编码在 `src/main_m_plus.js` 顶部常量区，如需切换实例请直接修改该文件。

## 所需 IAM 权限

后端使用的凭证需具备以下 Amazon Connect 权限：

- `connect:SearchContacts`
- `connect:DescribeContact`、`connect:DescribeUser`、`connect:ListUsers`
- `connect:ListAssociatedContacts`（查看邮件历史线程 / 归并会话）
- `connect:ListContactReferences`、`connect:GetAttachedFile`（查看邮件正文）
- `connect:GetContactAttributes`、`connect:UpdateContactAttributes`（读取 / 更新邮件处理状态属性 `EmailStatus`：Unread / Read / Trash / NoNeedReply）
- `connect:CreateContact`、`connect:StartOutboundEmailContact`（定制化回复 / 转发发送邮件）
- `connect:StopContact`（回复发送失败时清理刚创建的草稿联系，释放座席邮件并发槽位）
- `connect:DescribeRoutingProfile`（回复预检查：判断座席路由配置是否启用邮件渠道）
- `connect:StartAttachedFileUpload`、`connect:CompleteAttachedFileUpload`（回复邮件添加附件：申请上传 URL 并完成关联）

> 启用「列表加速」后，后端还需 DynamoDB 权限（对索引表及其 `GSI1`）：`dynamodb:PutItem`、`dynamodb:UpdateItem`、`dynamodb:GetItem`、`dynamodb:DeleteItem`、`dynamodb:Query`、`dynamodb:BatchWriteItem`。Lambda 执行角色所需权限由 `streaming/deploy.sh` 自动创建（DynamoDB + 上述 Connect 只读富化权限 + CloudWatch Logs），无需手动配置。

## 运行

安装依赖：

```bash
npm install
```

### 开发模式（前端热更新 + 后端）

同时启动 Vite 开发服务器（8080）与后端 API（3001），`/api` 请求会自动代理到后端：

```bash
npm run dev
```

浏览器会自动打开 `http://localhost:8080/email_m.html`。

也可分别启动：

```bash
npm run dev:server   # 仅后端 API (3001)
npm run dev:client   # 仅前端 (8080)
```

### 生产模式

先构建前端产物到 `dist/`，再由后端统一托管：

```bash
npm run build
npm start
```

然后打开 `http://localhost:3001`。

## 使用说明

1. 点击右上角「登录」完成 CCP 座席登录（发送回复需要座席身份）。
2. 在左侧 **Unread** / **Read** 标签中选择邮件：两个标签都**按会话线程折叠**，点击线程行打开最新一封，点击箭头展开查看整条线程；右侧以 Gmail / Outlook 风格阅读窗格查看会话（点击消息卡片可折叠 / 展开）。**Unread** 仅显示 `EmailStatus=Unread` 的入站邮件。
3. 点击顶部工具栏或某封消息底部的 **回复** / **转发** 打开定制化编辑器，填写收件人 / 抄送 / 主题与正文，点击「发送」。
4. 如需暂时切换其它邮件，直接点击其它联系即可，编辑内容会自动保存为草稿（含回复 / 转发模式）；切回后继续编辑。
5. 每封邮件都有**状态下拉**（列表与详情工具栏均可用）：按钮显示当前状态，菜单可切换到 `Mark as Read` / `Mark as Unread` / `Trash` / `No Need to Reply`；切换后会更新 `EmailStatus` 并就地刷新显示，不重新加载整个列表。

## 后端 API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/unread-emails` | Unread：按线程分组、仅含 `EmailStatus=Unread` 的入站邮件（线程分页） |
| POST | `/api/set-status` | 更新某邮件联系的处理状态属性 `EmailStatus`（`Unread` / `Read` / `Trash` / `NoNeedReply`）；body: `{ contactId, status }` |
| GET | `/api/history-emails` | Read：历史邮件按会话线程分组（每线程含最新邮件、往来数量与成员列表；线程分页） |
| GET | `/api/history?contactId=` | 某联系的邮件线程与正文（每封含方向 / 主题 / 发件人 / 收件人 / 抄送 / 显示名 / 座席；隐藏无正文空草稿） |
| GET | `/api/attachment?contactId=&fileId=` | 附件下载：点击时实时签发新鲜的预签名 URL 并 `302` 跳转（避免预签名 URL 300 秒过期） |
| POST | `/api/reply-precheck` | 回复预检查：校验座席登录、路由配置是否启用邮件渠道、发件邮箱是否可解析；不满足则返回友好提示，前端据此拦截并弹窗 |
| POST | `/api/send-reply` | 定制化回复 / 转发：以 OUTBOUND + RelatedContactId 创建座席联系并发送出站邮件（支持回复历史 / 已关闭邮件；支持携带附件，先上传关联到新联系再随邮件发出） |

> 设置了 `EMAIL_INDEX_TABLE` 后，`/api/unread-emails`、`/api/history-emails` 会改为查询 DynamoDB 索引（响应结构不变），`/api/set-status` 会同步双写索引。详见下文「列表加速」。

## 列表加速（可选）：邮件事件流式写入 DynamoDB

**解决的问题**：默认的 Unread / Read 列表由后端 `buildThreads()` 实时归并——每次都要 `SearchContacts` 翻页、逐线程 `ListAssociatedContacts`、逐封 `DescribeContact` / `ListContactReferences` / `GetContactAttributes`，一次列表加载可能触发数百上千次 Connect API 串行调用，首屏和缓存失效后都很慢，量大时还会被 API 限流。

**方案**：订阅 Amazon Connect 的 [Contact Events](https://docs.aws.amazon.com/connect/latest/adminguide/contact-events.html)（EventBridge 近实时推送，**支持 `EMAIL` 渠道**），用 Lambda 把邮件联系富化后写入 DynamoDB。前端读列表时只查一次 DynamoDB（GSI1），把「几百次串行 API」降到「一次 Query」，通常从数秒降到几十毫秒，且不受 Connect API 限流影响。

```
Connect 邮件联系生命周期事件 ──▶ EventBridge 规则(channel=EMAIL) ──▶ Lambda 富化 ──▶ DynamoDB 索引表
                                                                                        ▲
                                          后端 /api/*-emails 直接查询(几十ms) ───────────┘
                                          后端 /api/set-status 更新 Connect 属性时双写本表(秒级一致)
```

### DynamoDB 表结构（单表）

| 用途 | PK | SK | 说明 |
| --- | --- | --- | --- |
| 邮件明细 | `THREAD#<threadKey>` | `MSG#<ts>#<contactId>` | 每封邮件的富化字段（方向/主题/收发人/座席/状态/是否有正文…） |
| 状态索引行 | `THREAD#<threadKey>` | `IDX#<Unread\|Read>` | 线程在该状态下的摘要；`GSI1PK=LIST#<状态>#<yyyyMM>`、`GSI1SK=<最新时间>`，含前端直接可用的 `latest` / `emails` |
| 联系→线程映射 | `CONTACT#<contactId>` | `MAP` | 供 set-status 双写时定位线程 |

- **GSI1** 用于「按状态 + 时间倒序分页列出线程」：`Query GSI1PK=LIST#Read#<月>`，按 `GSI1SK` 倒序，按月分片避免热点。
- 一条线程若同时含未读入站与已读邮件，会分别写 `IDX#Unread` 与 `IDX#Read` 两行，从而在两个标签里都出现——与原有 `buildThreads` 的互补语义完全一致。

### 部署

依赖：`aws` cli v2、`zip`、`npm`；运行前确保已配置好有权限的 AWS 凭证。

```bash
cd streaming
./deploy.sh
```

脚本**交互式收集参数（均有默认值，直接回车即用默认）**，其中 AWS 区域和 Connect 实例 ID 会自动从项目根目录 `.env` 读取作为默认值，然后**幂等地**创建 / 更新：

1. **DynamoDB 表**（含 `GSI1`，按量计费）
2. **Lambda 执行角色**（最小权限：DynamoDB 读写本表 + Connect 只读富化 + CloudWatch Logs）
3. **Lambda 函数**（现场 `npm install` 打包依赖，注入 `TABLE_NAME` / `CONNECT_INSTANCE_ID`）
4. **EventBridge 规则**（`source=aws.connect`、`detail-type=Amazon Connect Contact Event`、`channel=EMAIL`、`instanceArn` 限定到该实例，目标指向 Lambda）

脚本结尾会询问是否**立即回填历史邮件**。

### 历史回填

EventBridge 只推送**新产生**的邮件事件；上线时用回填脚本把历史邮件一次性写入索引表（之后全靠增量事件维护）：

```bash
node streaming/backfill.mjs --table connect-email-index --days 7
```

回填脚本从 `.env` 读取凭证与实例配置，`SearchContacts` 拉取时间窗内邮件逐个富化写入，最后按线程重建索引。

### 让后端使用索引

在项目根目录 `.env` 设置表名并重启后端即可（不设置则自动回退原逻辑，行为不变）：

```dotenv
EMAIL_INDEX_TABLE=connect-email-index
# EMAIL_INDEX_REGION=us-west-2   # 可选，缺省用 AWS_REGION
```

启用后：`/api/unread-emails`、`/api/history-emails` 走 DynamoDB 查询（响应结构与原来完全一致，前端无需改动）；`/api/set-status`（及回复后自动置 Read）在更新 Connect 属性的同时双写本表以保证秒级一致，双写失败仅告警、由 EventBridge 事件兜底修正。

### 一致性说明

- 事件为 best-effort、无序但带时间戳；每个事件都会重建对应线程的索引行，最终一致。
- 极少数漏事件的兜底：可保留低频对账，或依赖回填脚本对最近时间窗重跑。
- 正文 / 附件仍实时从 Connect 读取（预签名 URL 会过期，不入库）；索引只承载列表所需的线程结构与元信息。

## 依赖说明

- [amazon-connect-streams](https://github.com/amazon-connect/amazon-connect-streams)：通过 CDN `<script>` 注入全局 `connect`，用于初始化 CCP 与座席登录。
- [Quill](https://quill.dev/)：通过 CDN 注入全局 `Quill`，作为定制化邮件正文富文本编辑器。
- [@aws-sdk/client-connect](https://www.npmjs.com/package/@aws-sdk/client-connect)：后端调用 Connect API。
- [@aws-sdk/client-dynamodb](https://www.npmjs.com/package/@aws-sdk/client-dynamodb) + [@aws-sdk/lib-dynamodb](https://www.npmjs.com/package/@aws-sdk/lib-dynamodb)：可选「列表加速」时，后端 / Lambda / 回填脚本读写 DynamoDB 索引表。
