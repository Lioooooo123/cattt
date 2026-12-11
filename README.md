# Cattt · 猫猫

> 2026-12-07 主线统一采用云端架构，并合入本地新增的 Gmail / Notion 本人生活提醒、通知偏好和轻量消息反馈；代码与隔离验证已完成，2026-12-07 两来源真实授权与同步成功，DeepSeek 已验证；日期语义与多次补课已修复并复验，模拟器通知展示与点击跳转通过，真机推送暂缓。[范围与验收](docs/方案/Gmail与Notion生活提醒-实施与验收-2026-12-06.md)。
Cattt 是支持双人协作的 Personal Agent，以 3D 猫咪“团子”承接个人事务、生活提醒与两人的共同安排，支持 iOS 和 macOS。团子住在毛毡 3D 小院里，有自己的性格、作息和小情绪。

项目采用 **云端每户单写权威（Cloudflare Durable Objects + 内置 SQLite）+ 无向量记忆引擎 + 云端 BYOK** 架构，面向更多情侣开箱即用。旧版 R9.8 双 Mac 局域网宿主与 PostgreSQL 后端已退役，源码仍可从 Git 历史追溯，主线不再保留旧宿主。见[主线统一决定](docs/决策/2026-12-07-main统一云端架构.md)。

## 主要功能

- **3D 小院**：团子会散步、喝水、休息和玩耍，院子随时段与天气变化；权威意图由云端家庭实例懒推进并经 WebSocket 实时同步给在线双端。
- **三空间聊天与无向量记忆**：保留“我们仨”群聊、各自与团子的单聊（界面互不可见对方单聊，团子共享家庭大脑并署名转告）及按条授权日记；记忆采用三层无向量引擎（L1 三空间隔离画像卡 + L2 预分词中文 FTS5 BM25 与双主语绑定 + L3 按需考古工具），支持改错、撤回即失效与回避话题硬拦截。
- **异步陪伴与离线推送**：支持约定、异步托付（可补充续跑）、署名转告与每日猫日记，经 Cloudflare Workflows 与单 Alarm 时间轮编排，所有输出统一经 DO 复核发布并按需触发 APNs。
- **BYOK 家庭共享**：支持 DeepSeek / OpenRouter / OpenAI / Gemini / 自定义兼容接口预设、单 Key 自动映射 Smart/Fast 双档、AES-256-GCM 信封加密、连通探针与 30 天透明用量账单。
- **关系生命周期**：单人注册即可建院，6 位邀请码随时组队；退院支持个人数据导出，随后由 DO 单事务硬删离开方私有单聊、日记、私有记忆与密钥。

院子是 App 首页，聊天、日记和“我的”从场景进入。产品围绕陪伴展开，不设置打卡、等级或喂养任务。

## 技术栈与架构

| 部分 | 技术 |
| --- | --- |
| 云端核心引擎（`packages/core/`） | 纯 TypeScript、同步 `SqlDriver`、SQLite + 预分词 FTS5、Zod、自研流式 Agent 循环与 Bun Eval |
| Cloudflare 边缘服务（`apps/edge/`） | Cloudflare Workers、Hono、Durable Objects (SQLite + WS Hibernation + Alarm)、Workflows、Global D1、R2、APNs |
| 跨端共享 Swift 核心（`packages/cattt-core-swift/`） | Swift 5.9+（iOS 17+ / macOS 14+）、零第三方依赖、Keychain + Single-Flight Refresh、SQLite WAL、离线发件箱与 WS 续接 |
| iOS / macOS 客户端（`ios/`、`desktop/macos/`） | SwiftUI 原生轻客户端 + WKWebView 内嵌 Three.js 3D 小院 |
| 3D 世界与展示页（`web/`） | TypeScript、Three.js、Vite、Blender 3D 资源 |

完整架构设计见 [目标架构方案](docs/方案/云端Actor与无向量记忆目标架构-方案-2026-12-02.md) 与 [架构决策](docs/决策/2026-12-02-云端Actor架构与无向量记忆重构.md)。

## 快速开始

### 环境要求

- Node.js 22+、pnpm 11、Bun（见 `packages/core/.bun-version`）。
- 构建 iOS / macOS：macOS 14+、Xcode / Swift 5.9+、Python 3。
- 修改 3D 源资源时需要 Blender，运行现有资源不需要。

### 常用检查与开发命令

```bash
# 本机能跑的全部检查（仓库规范 + 跨端规则 + iOS 逻辑 + 网页 + core + edge workerd + Swift）
sh tools/check_all.sh

# 云端核心引擎（类型检查 + 单测 + 120 项离线 Eval）
(cd packages/core && bun install --frozen-lockfile && bun run typecheck && bun test && bun run eval)

# Cloudflare 边缘服务（类型检查 + 本地真实 workerd 集成测试）
pnpm --dir apps/edge install --no-frozen-lockfile && pnpm --dir apps/edge typecheck && pnpm --dir apps/edge test

# 跨端共享 Swift 核心与 macOS 轻客户端
swift test --package-path packages/cattt-core-swift
swift test --package-path desktop/macos
CATTT_CLOUD_URL=http://127.0.0.1:8787 swift run --package-path desktop/macos CatttCloudApp

# 3D 小院展示页
pnpm --dir web install --frozen-lockfile && pnpm --dir web dev
```

[核心评测集](packages/core/eval/README.md)涵盖记忆、工具调用、隐私和生活提醒，支持按用例重跑与基线对比。

Cloudflare 生产资源创建、D1 迁移、Secrets 注入与真实模型 `--mode live` 评测见 [apps/edge/README.md](apps/edge/README.md)。

iOS 增删源文件后，在 `ios/` 目录运行 `python3 generate_project.py` 更新工程；小院网页由 Xcode 构建阶段自动打包。

## 目录结构

```text
.
├── packages/
│   ├── core/              零平台依赖云端核心引擎、无向量记忆、Agent 循环与 Eval
│   └── cattt-core-swift/  iOS / macOS 共享 Swift 客户端核心库
├── apps/
│   └── edge/              Cloudflare Workers、D1、HouseholdDO、Workflows 与 APNs
├── ios/                   iOS SwiftUI App、CloudV3Bridge 与 Xcode 工程生成脚本
├── desktop/macos/         macOS 云端轻客户端（CatttCloud / CatttCloudApp）
├── web/                   3D 小院、团子运行时与网页展示页
├── assets/                3D 模型、美术源文件与资源工具
├── docs/                  产品文档、架构决策、目标方案与工作约定
├── outputs/               资源交付与历史验收记录
├── tools/                 仓库检查、跨端一致性与验证脚本
└── .githooks/             提交前检查
```

## 文档与开发约定

- [文档索引](docs/README.md)：当前决策、目标方案与历史验收证据。
- [产品文档](docs/产品/)：产品需求、页面清单和猫的个性设计。
- [边缘部署说明](apps/edge/README.md)、[iOS 开发说明](ios/README.md)、[macOS 轻客户端说明](desktop/macos/README.md)。
- [小院资源](assets/yard-3d/README.md)、[团子资源](assets/tuanzi-3d/README.md)：模型与资源的生成方式。
- [工作约定](docs/工作约定.md)、[AGENTS.md](AGENTS.md)：开发、资源验收和提交规则。

仓库是项目事实的唯一来源。开发使用独立 worktree，保持 main 干净；世界层以 3D 为准，旧 Swift 2D 层与逐帧素材已冻结。
