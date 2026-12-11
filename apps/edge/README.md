# 猫猫云端服务

本文是部署配置说明。以下命令在 `apps/edge` 目录运行，要求已安装 `pnpm`、Node.js（`>= 22.23.0`）并登录目标个人 Cloudflare 账户。统一使用仓库锁定的 `pnpm exec cf`（`cf@1.0.0-rc.7` + `wrangler@4.169.1`）。

## 资源与迁移

运行 `pnpm install --frozen-lockfile`。随后通过 `cf` CLI 创建 D1 控制面数据库并按顺序执行全部建表迁移；`HouseholdDO` SQLite 迁移与三条 Workflow 已在 `cloudflare.config.ts` 和 `wrangler.toml` 中声明，R2（`ASSETS`）当前为可选绑定，无需提前开通。

```sh
pnpm exec cf auth create cattt
pnpm exec cf d1 create --name cattt-control --profile cattt
# 记录返回的 D1 UUID 为 CATTT_D1_ID
# 全新库按顺序执行全部迁移（遇错即停）：
set -e
for f in migrations/*.sql; do
  pnpm exec cf d1 query "$CATTT_D1_ID" --profile cattt --sql "$(cat "$f")"
done
# 若已执行过 0001_control_plane.sql，仅单独增量执行新迁移：
# pnpm exec cf d1 query "$CATTT_D1_ID" --profile cattt --sql "$(cat migrations/0002_auth_replay.sql)"
```

## 本地调试

本地 `.dev.vars` 放置 `JWT_SECRET`、`CATTT_KEK_V1`。前者使用高熵随机签名密钥（至少 32 字节），后者为 32 字节随机数的 Base64 编码，可用 `openssl rand -base64 32` 生成。仅本地测试可打开 `TEST_EMAIL_LOGIN=1`。首次本地启动前需对同一个本地 D1 占位 ID（`00000000-0000-0000-0000-000000000000`）应用迁移并启动开发服务，避免受外部 `CATTT_D1_ID` 环境变量干扰：

```sh
CATTT_D1_ID=00000000-0000-0000-0000-000000000000 pnpm exec wrangler d1 migrations apply cattt-control --local --persist-to .cloudflare/state
CATTT_D1_ID=00000000-0000-0000-0000-000000000000 pnpm exec cf dev
```

`cf dev` 的本地状态在 `.cloudflare/state`（不是 wrangler 默认的 `.wrangler/state`），迁移必须写到同一处，否则首次登录会因缺表返回 500。启动后可通过开发端口调用 `/healthz` 和 `/api`；模拟传输的本地集成验收用 `pnpm test`，无凭证构建检查用 `pnpm exec cf build`。

### 集成测试的后台异常门禁

`pnpm test` 通过 `tools/test-runtime.mjs` 启动真实 workerd 测试，保留完整标准输出/错误输出，并将原生 `uncaught exception` 或请求挂起取消判为失败。Vitest 断言通过不再覆盖这些后台异常。可用 `pnpm test test/edge.test.ts -t '单轮 Workflow 的生成'` 单独运行回归。排查与修复依据见[Workflow 后台告警记录](../../docs/参考/Workflow后台告警根因与修复-2026-12-06.md)。

## 生产配置与发布

生产登录支持两种方式：
- **内置 Sign in with Apple JWKS 校验（推荐，零额外 Worker）**：设置 `APPLE_CLIENT_IDS`（逗号分隔允许的 Bundle ID，例如 `com.maomao.app`）。客户端先调用 `POST /api/auth/apple/nonce` 获取无状态 HMAC 签名的短期一次性 `{ nonce, nonceHash }`（不消耗 D1 写入），将 `nonceHash` 交给 Apple 授权，再用 `{ identityToken, nonce, deviceId, nickname }` 调用 `POST /api/auth/login`。网关先校验 HMAC 与 Apple JWKS（RS256 验签 + 严格声明校验 + 24 小时旧键停用上限），验签通过后才原子写入 D1 记录已消费 nonce 防重放。
- **外部校验 Service Binding（可选）**：如需接入自定义 Apple / 邮箱校验服务，可继续绑定 `APPLE_VERIFIER` 或 `EMAIL_VERIFIER`。

生产环境务必关闭 `TEST_EMAIL_LOGIN`（不设置或通过 `cf workers secrets delete TEST_EMAIL_LOGIN` 移除）。家庭 API Key 由成员在应用内通过 BYOK 配置。请妥善备份 `CATTT_KEK_V1`，现有密文依赖同一 KEK 解密。

```sh
# 准备临时 secrets JSON（含 JWT_SECRET、CATTT_KEK_V1、APPLE_CLIENT_IDS，以及可选 APNS_*），部署后立即删除
CATTT_D1_ID="$CATTT_D1_ID" pnpm exec cf deploy --profile cattt --secrets-file /tmp/cattt-secrets.json
```

`@cattt/core` 以 `link:` 直接引用 `packages/core` 源码（不再在安装时复制快照，避免部署到旧版核心）；部署或跑测试前先在 `packages/core` 执行一次 `bun install --frozen-lockfile` 装好核心自身依赖。

### Staging（真机联调用）

`CATTT_STAGE=staging` 会把 Worker、D1 绑定名和四个 Workflow 名都加上 `-staging` 后缀，部署成与生产完全隔离的一套（独立 D1、DO 与 Workflow）。`TEST_EMAIL_LOGIN=1` 只允许用于隔离假数据，接入真实 Gmail / Notion 时禁止开启。

首批本人试用可由管理员核对身份后，在 secret `TRIAL_LOGIN_GRANTS` 中配置至多两个短期邀请：JSON 数组，每项为 `{tokenHash,email,issuedAt,expiresAt}`。凭证必须来自至少 32 字节安全随机数的 base64url，服务端仅保存 SHA-256 十六进制摘要；有效期最多 30 分钟，以 D1 原子消费防重放。客户端已有的“邮箱凭证”登录提交 `emailToken`；邮箱取自管理员配置，不能由登录请求更换。默认未配置时完全关闭；这不是邮箱验证码服务或开放注册。试用后移除该 secret，后续登录使用 Apple / 邮箱校验服务。

```sh
pnpm exec cf d1 create --name cattt-control-staging --profile cattt          # 首次，记下 uuid
CATTT_STAGE=staging CATTT_D1_ID=<staging-uuid> pnpm exec cf d1 migrations apply <staging-uuid> --profile cattt
# 临时 secrets JSON 含 JWT_SECRET、CATTT_KEK_V1，以及真实身份校验配置或短期 TRIAL_LOGIN_GRANTS
CATTT_STAGE=staging CATTT_D1_ID=<staging-uuid> pnpm exec cf deploy --profile cattt --secrets-file /tmp/cattt-staging-secrets.json
```

上线验收：
1. 存活探针：`curl -fsS https://<your-worker>.workers.dev/healthz` 返回 `{"ok":true,"service":"cattt-edge"}`。
2. 鉴权锁紧：不带有效凭证调用 `/api/auth/login`（如明文邮箱或伪造 `identityToken`）返回 `401`。
3. 真机闭环：以真实 Apple 登录（先取 `/api/auth/apple/nonce` 再登录）、家庭建院/组队、BYOK 探针、WSS 院子同步及真机通知作为最终验收。

推送需要 `APNS_TEAM_ID`、`APNS_KEY_ID`、`APNS_PRIVATE_KEY`（完整 `.p8` PEM 私钥）和 `APNS_TOPIC`（应用 Bundle ID）。设备注册时区分 `sandbox` 与 `production`。

两人群聊建立且配置 BYOK 后，按家庭首位活跃成员的本地时间，每天 21:00 触发一次猫日记；未上报时区时采用 Asia/Shanghai。开启主动联系的成员在本地 10:30 生成每日巡检事件，可用 `GET /inbox/status` 查看本人计数与最近研判。用量与后台预算按 UTC 自然日计算。预设模型可以覆盖，`custom` 需明确填写 `baseUrl`、`smart`、`fast`。

## 模型评测

在 `packages/core` 运行 `bun run eval --mode scripted` 可做离线验收。真实模型评测需要通过环境注入 `CATTT_EVAL_BASE_URL`、`CATTT_EVAL_API_KEY`、`CATTT_EVAL_SMART_MODEL` 和 `CATTT_EVAL_FAST_MODEL`，完整真实集运行 `bun run eval --mode live --judge live`，会产生模型用量。只检查生活资料抽取可运行 `bun run eval --mode live --suite life`。分组、评分和报告见[核心评测集](../../packages/core/eval/README.md)。


## Gmail / Notion 生活信息接入

2026-12-07 独立 staging 已完成本人 Gmail / Notion 授权、DeepSeek 探针与真实同步；日期修复与多场次同步已复验，模拟器提醒通过，真机 APNs 暂缓，功能验证与限制见[实施与验收](../../docs/方案/Gmail与Notion生活提醒-实施与验收-2026-12-06.md)。缺少对应配置时客户端显示“暂时无法授权”，不伪装为已接入。

在目标环境的安全变量或 secrets 中设置以下值，不把密钥写入仓库或聊天：

| 配置 | 含义 |
|---|---|
| `CONNECTOR_PUBLIC_URL` | 对外 HTTPS Worker 根地址，两种来源共用 |
| `NOTION_CLIENT_ID` / `NOTION_CLIENT_SECRET` | Notion 公共连接 OAuth 应用；只启用读取内容能力 |
| `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` | Google Web OAuth 应用，启用 Gmail API |

两个应用的回调地址均为 `https://<Worker 域名>/connectors/callback`，必须与注册配置精确一致。沿用现有 `JWT_SECRET` 签名短期状态、`CATTT_KEK_V1` 信封加密账号凭证；不生成新的明文 token 配置项。Google 请求 `gmail.readonly` + offline + PKCE，首次授权须返回 refresh token；开发试用账号需在 OAuth 测试用户范围内。Notion 在 App 中粘贴页面/数据库链接，授权时勾选对应内容。应用内范围限制不能缩小 Google 本身授予的邮箱只读权限，资料读取由服务端搜索条件约束。

首次试用流程：完成环境配置与部署 → 客户端连接页选择范围 → 用户在提供方页面完成授权 → 返回 App 刷新或“现在同步” → 检查识别事项的原文与日期 → 等待提醒并验证“已处理”停止后续提醒。模型沿用小院 BYOK 的 fast/memory 计费路径；无可用模型时非结构化内容显示同步未完成，不补造事项。Notion 有明确结构化日期的条目可直接识别。

自动同步成功后约 15 分钟重试，失败约 30 分钟重试。Gmail 搜索范围最多 50 封邮件，超出需缩小；不读附件。Notion 最多选 12 个页面、6 个数据库，单轮有 60 次请求、100 条数据库记录等上限，子页面要显式选择。日期仅支持完整年份的明确格式，含糊时间保留为待核实；本轮不是全邮箱历史导入或跨邮件语义合并系统。

“断开连接”删除本服务保存的密钥、导入资料、事项及直接生成的提醒；提供方授权可另在 Google / Notion 管理页撤销。用户手动发出的消息以及此前模型回复不承诺被整段删除。模型供应商的数据处理遵循用户的小院配置。

接口参考：[Google OAuth Web 流程](https://developers.google.com/identity/protocols/oauth2/web-server)、[Gmail messages.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list)、[Notion 授权](https://developers.notion.com/guides/authorization/overview)、[Notion data source 查询](https://developers.notion.com/reference/query-a-data-source)。Notion 请求固定 `Notion-Version: 2025-09-03`。

部署已配置的 OAuth 环境时，同时提供 `CONNECTOR_PUBLIC_URL`、`GMAIL_CLIENT_ID`、`NOTION_CLIENT_ID` 环境变量；`cloudflare.config.ts` 使用 `bindings.text` 写入非敏感变量。客户端 secret 使用 Worker Secret，不能加入普通变量、版本控制或日志。
