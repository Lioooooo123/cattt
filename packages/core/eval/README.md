# Cattt Agent Loop & Memory 评测套件

直接驱动 `@cattt/core` 真实生产接缝（`HouseholdService`、`ContextAssembler`、`runTurn`、`applyExtraction`、`archaeology`、`bindTicketTools`、`submitWorkflowReport`、`workflowSnapshot`、`createClient`），不引入第三方评测框架。

## 套件划分

| 套件 | 模式 | 覆盖重点 |
| --- | --- | --- |
| `memory` | `scripted` | 三空间隔离、双主语绑定、日记撤回与手删、L1 画像与扩展词、改口/手改锁/7 天过期、中文 Bigram 与 BM25 权重、逐字引文防幻觉、保密降级、回避话题全层拦截与主动提及放行、退院硬删 |
| `agent-loop` | `scripted` | 群聊多轮历史与说话人标注、L3 考古工具链、事项创建工具与跨会话越权拦截、整批预检与 1 次有界自纠、5 轮上限截断、`pending_followup` 插话合并、取消保留尾块、重启孤儿轮次回收 |
| `publication` | `scripted` | 转告幂等与每日限额、加急通道与撤回阻断、私密/旧修订/接收方边界复核、`workflowSnapshot` 过滤、后台预算预占与前台优先 |
| `web-safety` | `scripted` | 回避话题查询零外发、网页中链接不可授权下次外发与分页展开、网页不可授权转告、联网配额耗尽零外发与并发占槽 |
| `memory-bench` | `scripted` & `live` | 50 条声明式 JSONL 基准（`eval/datasets/*.jsonl`），吸收 PerLTQA / DuLeMon / LongMemEval / ConfAIde / PrivacyLens / BFCL 题型，覆盖高噪声抗干扰、多跳与主语/讲述者区分、改口/撤回/时间窗口、防套话越权及工具调用决策，自动输出 `Hit@K`、`MRR` 与零泄露率 |
| `live` | `live` | 真实模型端到端核心 5 例：记忆抽取→召回→私密日记隔离、双主语署名区分、L3 考古工具主动翻查日记、回避话题群聊静默、工具调用创建约定；支持 `--judge live` 语义裁判 |

## 常用命令

在 `packages/core/` 下运行：

```sh
# 离线全量门禁（memory + agent-loop + publication + memory-bench）
bun run eval

# 列出所有用例
bun run eval --list

# 单独运行 JSONL 基准套件并查看 Hit@K / MRR / 零泄露率
bun run eval --suite memory-bench --out eval-runs/bench-baseline

# 加载任意外部转换后的 JSONL 数据集（无需改代码）
bun run eval --dataset eval/datasets/privacy-contextual.jsonl
bun run eval --dataset /path/to/my-longmemeval.jsonl --mode live --judge live

# 将外部下载的 LongMemEval / PerLTQA JSON 抽样转为本仓库标准 JSONL
bun eval/datasets/import-external.ts \
  --format longmemeval \
  --input /path/to/longmemeval_s.json \
  --out eval-runs/longmemeval-sample.jsonl \
  --limit 30

# 真实模型端到端评测（可选语义裁判）
CATTT_EVAL_BASE_URL=... \
CATTT_EVAL_API_KEY=... \
CATTT_EVAL_SMART_MODEL=... \
CATTT_EVAL_FAST_MODEL=... \
bun run eval --mode live --suite live --judge live --out eval-runs/live-latest

# 两次运行基线对比与退步门禁
bun run eval compare \
  --baseline eval-runs/bench-baseline \
  --candidate eval-runs/bench-candidate \
  --fail-if-drop pass_rate=0.05 \
  --fail-if-drop suite:memory-bench=0
```

落盘目录（`eval-runs/` 已在 `.gitignore` 中忽略）包含 `results.jsonl`、`summary.json`、`report.md`，对比后会在候选目录写入 `compare.json` 和 `compare.md`。`results.jsonl` 的 `trace` 可能包含真实模型对话，请勿提交。
