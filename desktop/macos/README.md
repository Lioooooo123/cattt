# Cattt macOS 轻客户端

macOS 端已从旧版菜单栏本地宿主（Node/PG/Bun/Ollama）收敛为纯粹的云端轻客户端，复用跨端共享包 [packages/cattt-core-swift](../../packages/cattt-core-swift) 与 Cloudflare 边缘服务 [apps/edge](../../apps/edge)。旧版 R9.8 本地宿主源码归档在 git tag `archive/r9.8-local-host`。

## 要求

- macOS 14+，Swift 5.9+。

## 常用命令

```bash
# 运行测试
swift test --package-path desktop/macos

# 构建并启动云端轻客户端（可在窗口内直接切换服务地址并测 /healthz 连通，默认连接 http://127.0.0.1:8787，也可用环境变量覆盖）
CATTT_CLOUD_URL=http://127.0.0.1:8787 swift run --package-path desktop/macos CatttCloudApp
```

## 目录

- `Sources/CatttCloud/`：云端会话控制器（`CloudSessionController`）与 SwiftUI 轻客户端视图（`CloudWindow`）。
- `Sources/CatttCloudApp/`：独立 macOS 可执行入口（按规范化服务地址隔离钥匙串与 SQLite 缓存 `Application Support/CatttCloud/local-<slug>.sqlite`，升级时仅在核实同一账号归属后自动迁移旧 `local.sqlite` 中的待发送项）。
- `Tests/CatttCloudTests/`：登录、邀请、个人导出、未同步草稿登出保护与退院清理测试。
