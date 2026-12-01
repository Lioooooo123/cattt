# 猫猫云端服务

本文是部署配置说明。以下命令在本目录运行，要求已安装 pnpm 并登录目标 Cloudflare 账户。

## 资源与迁移

运行 `pnpm install --frozen-lockfile`。随后创建资源，将返回的 D1 标识写入 wrangler.toml 的 database_id，并核对 R2 桶名。HOUSEHOLDS 的 SQLite 类迁移和三条 Workflow 绑定已在配置中声明。

```sh
pnpm exec wrangler d1 create cattt-control
pnpm exec wrangler r2 bucket create cattt-assets
pnpm exec wrangler d1 migrations apply cattt-control --local
```

## 本地调试

本地 .dev.vars 放置 JWT_SECRET、CATTT_KEK_V1。前者使用高熵随机签名密钥，后者为 32 字节随机数的 Base64 编码，可用 `openssl rand -base64 32` 生成。仅本地测试可打开 TEST_EMAIL_LOGIN=1。运行 `pnpm exec wrangler dev` 后，通过开发端口调用 /api；模拟传输的本地集成验收用 `pnpm test`。

## 生产配置与发布

生产登录需绑定受信任的 APPLE_VERIFIER 或 EMAIL_VERIFIER 服务，分别校验 Apple 凭证或邮箱凭证。按网关的请求和返回契约配置对应 service binding。生产关闭 TEST_EMAIL_LOGIN。家庭 API Key 由成员在应用内配置。请妥善备份 CATTT_KEK_V1，现有密文依赖同一 KEK 解密。

```sh
pnpm exec wrangler secret put JWT_SECRET
pnpm exec wrangler secret put CATTT_KEK_V1
pnpm exec wrangler secret put APNS_TEAM_ID
pnpm exec wrangler secret put APNS_KEY_ID
pnpm exec wrangler secret put APNS_PRIVATE_KEY
pnpm exec wrangler secret put APNS_TOPIC
pnpm exec wrangler d1 migrations apply cattt-control --remote
pnpm exec wrangler deploy
```

推送需要 Apple 团队 ID、Key ID、完整 .p8 PEM 私钥和应用的 Bundle ID。设备注册时区分 sandbox 与 production。上线后以实际登录、家庭组队、模型探针和真机收到通知作为线上验收。

两人群聊建立且配置 BYOK 后，每天 21:00 UTC 触发一次猫日记。用量与后台预算按 UTC 自然日计算。预设模型可以覆盖，custom 需明确填写 baseUrl、smart、fast。

## 模型评测

在 packages/core 运行 `bun run eval --mode scripted` 可做离线验收。真实模型评测需要通过环境注入 CATTT_EVAL_BASE_URL、CATTT_EVAL_API_KEY、CATTT_EVAL_SMART_MODEL 和 CATTT_EVAL_FAST_MODEL，再运行 `bun run eval --mode live`。该命令会产生模型用量，仅输出抽取、召回与隔离的布尔结果。
