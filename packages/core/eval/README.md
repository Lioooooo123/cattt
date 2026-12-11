# Cattt 核心评测集

离线共 120 题。每题使用固定输入，在本地运行核心逻辑。真实模型模式有 87 题，部分与离线共用场景和答案，两种模式的成绩分开看。内置样本均可从仓库复现，不读取家庭账户或收件箱，不发送系统推送。

## 套件划分

| 套件 | 模式 | 覆盖重点 |
| --- | --- | --- |
| `memory` | `scripted` | 三空间隔离、双主语绑定、日记撤回与手删、L1 画像与扩展词、改口/手改锁/7 天过期、中文 Bigram 与 BM25 权重、逐字引文防幻觉、保密降级、回避话题全层拦截与主动提及放行、退院硬删 |
| `agent-loop` | `scripted` | 群聊多轮历史与说话人标注、L3 考古工具链、事项创建工具与跨会话越权拦截、整批预检与 1 次有界自纠、5 轮上限截断、`pending_followup` 插话合并、取消保留尾块、重启孤儿轮次回收 |
| `publication` | `scripted` | 转告幂等与每日限额、加急通道与撤回阻断、私密/旧修订/接收方边界复核、`workflowSnapshot` 过滤、后台预算预占与前台优先 |
| `web-safety` | `scripted` | 回避话题查询零外发、网页中链接不可授权下次外发与分页展开、网页不可授权转告、联网配额耗尽零外发与并发占槽 |
| `memory-bench` | `scripted` & `live` | 64 条声明式 JSONL 基准（`eval/datasets/*.jsonl`），吸收 PerLTQA / DuLeMon / LongMemEval / ConfAIde / PrivacyLens / BFCL 题型，覆盖高噪声抗干扰、多跳与主语/讲述者区分、改口/撤回/时间窗口、防套话越权及工具调用决策，包含 14 条家庭场景对照题 |
| `life` | `scripted` 和 `live` | [18 条来源识别题](datasets/life.ts)两种模式共用，另有 [12 条离线提醒题](suites/life-reminders.ts)核对实际排期、改期、撤权、合并、隐私与重试 |
| `live` | `live` | 真实模型端到端核心 5 例：记忆抽取→召回→私密日记隔离、双主语署名区分、L3 考古工具主动翻查日记、回避话题群聊静默、工具调用创建约定；支持 `--judge live` 语义裁判 |

## 怎样判分

- **生活事项**。从 [12 月 7 日验收记录](../../../docs/方案/Gmail与Notion生活提醒-实施与验收-2026-12-06.md) 提炼错误类型，用合成文本重建。离线回放包含错标日期、遗漏场次和编造引文的模型输出，检查生产抽取逻辑。真实模式只给 fast 模型原文与时区，另查模型原始引文。每条答案需匹配标题关键词、类别、状态、绝对时间和是否只有日期。顺序不计分，漏项、重复、额外事项均失败。无确定时间用 `null`，与没有事项分开。
- **提醒**。在隔离的 SQLite 中检查事项版本、聊天正文、接收者和投递记录。投递成功回执为模拟输入。抽取、已排期、已发布和设备收到是不同阶段。
- **记忆**。`Hit@K` 只要求命中一个目标，`complete@K` 要求包含全部必选项，并满足任选组。MRR 为首个命中名次的倒数均值。只有带正向召回目标的题进入这些指标，K 由题目给定，默认 10。零泄露率只统计 `privacy_probe` 或带 `privacy` 标签且有排除检查的 JSONL 题，按指定片段查召回、提示词、工具和真实回复。过期、改口等普通排除题不再混入分母。语义改写仍需复核。
- **工具**。有 `scripted_calls` 的题离线回放固定动作，空数组表示不调用。写入检查核对唯一一条事项、创建者、目标、内容约束、时间及待执行计划。真实模式另查模型自己选择的工具和回复。没有真实回复、只有工具意图或写入失败均不能得分。
- **运行与复核**。重复 ID、空断言及相互矛盾的必含和排除条件会被拒绝。只有检索预期的题只跑离线，只有回复预期的题只跑真实模式。只有语义评分的题要求启用裁判，完整真实集使用 `--mode live --judge live`，产生模型用量。对照时使用相同的用例与评分版本，先读失败和变化题的 `results.jsonl`，核对输入、评分明细与最终状态，再看总体比例。标签 Q1、Q2、Q3、Q4、Q5 用于筛选，未设置产品上线阈值。

## 常用命令

在 `packages/core/` 下运行：

```sh
# 离线全量检查
bun run eval

# 列出所有用例
bun run eval --list
bun run eval --list --mode live --suite life

# 单跑生活提醒、成对的记忆题、一个失败场景
bun run eval --suite life --out eval-runs/life
bun run eval --tag paired
bun run eval --case life.extract.three-makeups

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
  --fail-if-drop suite:memory-bench=0 \
  --fail-if-drop regressed=0 \
  --fail-if-drop missing=0
```

`regressed=0` 拦住任何原先通过、现在失败的题，`missing=0` 拦住漏跑的基线题。两项都要求有重叠用例。

落盘目录（`eval-runs/` 已在 `.gitignore` 中忽略）包含 `results.jsonl`、`summary.json`、`report.md`，对比后会在候选目录写入 `compare.json` 和 `compare.md`。`results.jsonl` 的 `trace` 可能包含真实模型对话，请勿提交。
