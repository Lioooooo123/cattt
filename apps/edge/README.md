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

`CATTT_STAGE=staging` 会把 Worker、D1 绑定名和三个 Workflow 名都加上 `-staging` 后缀，部署成与生产完全隔离的一套（独立 D1、DO 与 Workflow），只在这套上打开 `TEST_EMAIL_LOGIN=1`，方便没有付费 Apple 开发者账号时用测试邮箱登录真机。生产不受影响。

```sh
pnpm exec cf d1 create --name cattt-control-staging --profile cattt          # 首次，记下 uuid
CATTT_STAGE=staging CATTT_D1_ID=<staging-uuid> pnpm exec cf d1 migrations apply <staging-uuid> --profile cattt
# 临时 secrets JSON 含 JWT_SECRET、CATTT_KEK_V1、TEST_EMAIL_LOGIN="1"，部署后立即删除
CATTT_STAGE=staging CATTT_D1_ID=<staging-uuid> pnpm exec cf deploy --profile cattt --secrets-file /tmp/cattt-staging-secrets.json
```

上线验收：
1. 存活探针：`curl -fsS https://<your-worker>.workers.dev/healthz` 返回 `{"ok":true,"service":"cattt-edge"}`。
2. 鉴权锁紧：不带有效凭证调用 `/api/auth/login`（如明文邮箱或伪造 `identityToken`）返回 `401`。
3. 真机闭环：以真实 Apple 登录（先取 `/api/auth/apple/nonce` 再登录）、家庭建院/组队、BYOK 探针、WSS 院子同步及真机通知作为最终验收。

推送需要 `APNS_TEAM_ID`、`APNS_KEY_ID`、`APNS_PRIVATE_KEY`（完整 `.p8` PEM 私钥）和 `APNS_TOPIC`（应用 Bundle ID）。设备注册时区分 `sandbox` 与 `production`。

两人群聊建立且配置 BYOK 后，按家庭首位活跃成员的本地时间，每天 21:00 触发一次猫日记；未上报时区时采用 Asia/Shanghai。开启主动联系的成员在本地 10:30 生成每日巡检事件，可用 `GET /inbox/status` 查看本人计数与最近研判。用量与后台预算按 UTC 自然日计算。预设模型可以覆盖，`custom` 需明确填写 `baseUrl`、`smart`、`fast`。

## 模型评测

在 `packages/core` 运行 `bun run eval --mode scripted` 可做离线验收。真实模型评测需要通过环境注入 `CATTT_EVAL_BASE_URL`、`CATTT_EVAL_API_KEY`、`CATTT_EVAL_SMART_MODEL` 和 `CATTT_EVAL_FAST_MODEL`，再运行 `bun run eval --mode live`。该命令会产生模型用量，仅输出抽取、召回与隔离的布尔结果。
