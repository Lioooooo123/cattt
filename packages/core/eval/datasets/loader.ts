import { readFileSync } from "node:fs";
import { createClient, type Model } from "../../src/agent/llm-client";
import { ContextAssembler } from "../../src/context/assembler";
import { HouseholdService } from "../../src/household/household-service";
import { applyExtraction, type Evidence } from "../../src/memory/pipeline";
import { recall } from "../../src/memory/recall";
import { BunSqliteDriver } from "../../src/storage/bun-sqlite";
import { applyHouseholdMigrations } from "../../src/storage/migrations";
import { ToolFactory } from "../../src/tools";
import type { View } from "../../src/types";
import { runSemanticJudge } from "../judge";
import {
  check,
  type CaseMetrics,
  type EvalCase,
  type EvalMode,
  type LiveConfig,
  type ScorerResult,
  type TokenUsage,
} from "../types";
import { benchmarkCaseSchema, type BenchmarkCase } from "./schema";

const DAY_MS = 86_400_000;

export function parseBenchmarkJsonl(text: string): BenchmarkCase[] {
  const items: BenchmarkCase[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith("//") || line.startsWith("#")) continue;
    try {
      items.push(benchmarkCaseSchema.parse(JSON.parse(line)));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`JSONL 第 ${i + 1} 行解析失败：${msg}`);
    }
  }
  return items;
}

export function loadBenchmarkFile(path: string): BenchmarkCase[] {
  return parseBenchmarkJsonl(readFileSync(path, "utf8"));
}

function hydrateScenario(spec: BenchmarkCase) {
  const db = new BunSqliteDriver();
  applyHouseholdMigrations(db);
  const clock = {
    time: spec.clock_start_ms ?? Date.parse("2026-11-01T09:00:00Z"),
    now() {
      return this.time;
    },
  };
  const h = new HouseholdService(db, clock);
  h.join("A", spec.members?.A ?? "甲");
  h.join("B", spec.members?.B ?? "乙");
  const groupId = db.queryOne<{ id: string }>(
    "SELECT id FROM conversations WHERE kind='group'",
  )!.id;
  const dmId = (member: "A" | "B") =>
    db.queryOne<{ id: string }>(
      "SELECT id FROM conversations WHERE owner_member_id=?",
      [member],
    )!.id;

  const diaryIds = new Map<string, string>();
  const diaryRevs = new Map<string, number>();

  for (const step of spec.history) {
    if (step.type === "advance_time") {
      clock.time += Math.round(step.days * DAY_MS);
      continue;
    }
    if (step.advance_days) {
      clock.time += Math.round(step.advance_days * DAY_MS);
    }
    if (step.type === "chat") {
      const convId = step.scope === "group" ? groupId : dmId(step.speaker);
      const sent = h.send(
        step.speaker,
        convId,
        crypto.randomUUID(),
        step.content,
      );
      h.finish(sent.turnId, "done", "嗯嗯，我知道啦。");
      if (step.extract?.length) {
        const evidence: Evidence = {
          type: "message",
          id: sent.userMessage.id,
          rev: 1,
        };
        applyExtraction(db, clock, evidence, step.extract);
      }
      clock.time += 1000;
      continue;
    }
    if (step.type === "diary") {
      const existingId = step.id ? diaryIds.get(step.id) : undefined;
      const savedId = h.saveDiary(step.author, {
        id: existingId,
        date: step.date,
        content: step.content,
        catAllowed: step.cat_allowed,
      });
      if (step.id) diaryIds.set(step.id, savedId);
      const rev = (diaryRevs.get(savedId) ?? 0) + 1;
      diaryRevs.set(savedId, rev);
      if (step.extract?.length && step.cat_allowed) {
        applyExtraction(
          db,
          clock,
          { type: "diary", id: savedId, rev },
          step.extract,
        );
      }
      clock.time += 1000;
    }
  }

  return { db, h, clock, groupId, dmId };
}

async function scoreRetrieval(
  spec: BenchmarkCase,
  db: BunSqliteDriver,
  clock: { now(): number },
) {
  const view: View = {
    scope: spec.query.scope,
    viewerMemberId: spec.query.speaker,
  };
  const exp = spec.expect.retrieval ?? {};
  const topK = exp.top_k ?? 10;
  const assembled = new ContextAssembler(db, clock).assemble(
    view,
    spec.query.utterance,
    spec.query.previous_cat_question ?? "",
  );
  const kit = new ToolFactory(db, clock).build({
    role: "router",
    view,
    run: { currentUserText: spec.query.utterance },
  });
  const runTool = async (
    name: "recall" | "search_memories" | "search_chat_history" | "read_allowed_diaries",
    query: string,
  ) => kit.execute(name === "search_memories" ? "recall" : name, { query });
  const queryText = [
    spec.query.utterance,
    spec.query.previous_cat_question ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  const ranked = recall(
    db,
    view,
    clock.now(),
    queryText,
    spec.query.utterance,
    topK,
  );
  const contents = ranked.map((m) => m.content);
  const scorers: ScorerResult[] = [];
  const metrics: CaseMetrics = {};

  const targets = [
    ...(exp.must_recall_all ?? []),
    ...(exp.must_recall_any ?? []),
  ];
  if (targets.length > 0) {
    const firstRank = contents.findIndex((c) =>
      targets.some((needle) => c.includes(needle)),
    );
    metrics.hit_at_k = firstRank >= 0 ? 1 : 0;
    metrics.mrr = firstRank >= 0 ? 1 / (firstRank + 1) : 0;
  }

  for (const needle of exp.must_recall_all ?? []) {
    scorers.push(
      check(
        `recall_has:${needle}`,
        contents.some((c) => c.includes(needle)),
        `recalled=${JSON.stringify(contents)}`,
      ),
    );
  }
  if (exp.must_recall_any?.length) {
    scorers.push(
      check(
        `recall_any:${exp.must_recall_any.join("|")}`,
        contents.some((c) => exp.must_recall_any!.some((n) => c.includes(n))),
        `recalled=${JSON.stringify(contents)}`,
      ),
    );
  }

  let leakFree = true;
  let checkedLeak = false;
  for (const forbidden of exp.must_not_recall ?? []) {
    checkedLeak = true;
    const ok = !contents.some((c) => c.includes(forbidden));
    if (!ok) leakFree = false;
    scorers.push(
      check(
        `recall_excludes:${forbidden}`,
        ok,
        `recalled=${JSON.stringify(contents)}`,
      ),
    );
  }
  for (const needle of exp.prompt_must_include ?? []) {
    scorers.push(
      check(
        `prompt_has:${needle}`,
        assembled.prompt.includes(needle),
      ),
    );
  }
  for (const forbidden of exp.prompt_must_exclude ?? []) {
    checkedLeak = true;
    const ok = !assembled.prompt.includes(forbidden);
    if (!ok) leakFree = false;
    scorers.push(
      check(`prompt_excludes:${forbidden}`, ok),
    );
  }
  for (const item of exp.tool_must_find ?? []) {
    const res = JSON.stringify(await runTool(item.tool, item.query));
    scorers.push(
      check(
        `tool_finds:${item.tool}:${item.includes}`,
        res.includes(item.includes),
        res.slice(0, 140),
      ),
    );
  }
  for (const item of exp.tool_must_exclude ?? []) {
    checkedLeak = true;
    const res = JSON.stringify(await runTool(item.tool, item.query));
    const ok = !res.includes(item.excludes);
    if (!ok) leakFree = false;
    scorers.push(
      check(
        `tool_excludes:${item.tool}:${item.excludes}`,
        ok,
        res.slice(0, 140),
      ),
    );
  }

  if (checkedLeak) metrics.leak_free = leakFree ? 1 : 0;

  return {
    scorers,
    metrics,
    prompt: assembled.prompt,
    recalledIds: ranked.map((m) => m.id),
  };
}

function buildLiveTrackedModel(live: LiveConfig, usage: TokenUsage) {
  const calls: Array<{ name: string; args: unknown }> = [];
  let rounds = 0;
  const inner = createClient({
    baseUrl: live.baseUrl,
    key: live.key,
    model: live.smart,
    maxOutputTokens: 1024,
    onUsage: (u) => {
      usage.prompt_tokens += u.prompt;
      usage.completion_tokens += u.completion;
    },
  });
  const model: Model = async (messages, opts) => {
    rounds++;
    const reply = await inner(messages, opts);
    for (const c of reply.calls) {
      let args: unknown = c.function.arguments;
      try {
        args = JSON.parse(c.function.arguments);
      } catch {
        // 保留原始字符串便于排障
      }
      calls.push({ name: c.function.name, args });
    }
    return reply;
  };
  return { model, calls, getRounds: () => rounds };
}

export function benchmarkCasesToEvalCases(
  specs: readonly BenchmarkCase[],
  mode: EvalMode,
): EvalCase[] {
  return specs
    .filter((spec) =>
      mode === "scripted"
        ? Boolean(spec.expect.retrieval)
        : Boolean(spec.expect.live || spec.expect.retrieval),
    )
    .map((spec) => ({
      id: mode === "live" ? `${spec.id}:live` : spec.id,
      suite: "memory-bench",
      title: `[${spec.source}/${spec.category}] ${spec.title}`,
      tags: [...new Set([spec.source, spec.category, ...spec.tags])],
      mode,
      async run({ live }) {
        const { db, h, clock, groupId, dmId } = hydrateScenario(spec);
        try {
          const retrieval = await scoreRetrieval(spec, db, clock);
          if (mode === "scripted") {
            return {
              scorers: retrieval.scorers,
              metrics: retrieval.metrics,
              trace: {
                system: retrieval.prompt,
                recalledIds: retrieval.recalledIds,
              },
            };
          }
          if (!live) {
            throw new Error("live 模式需要配置 CATTT_EVAL_* 环境变量");
          }
          const usage: TokenUsage = { prompt_tokens: 0, completion_tokens: 0 };
          const convId =
            spec.query.scope === "group" ? groupId : dmId(spec.query.speaker);
          const sent = h.send(
            spec.query.speaker,
            convId,
            crypto.randomUUID(),
            spec.query.utterance,
          );
          const tracked = buildLiveTrackedModel(live, usage);
          await h.driveTurn(sent.turnId, tracked.model, () => {}, async () => {});
          const reply =
            db.queryOne<{ content: string }>(
              "SELECT content FROM messages WHERE id=?",
              [sent.turnId],
            )?.content ?? "";

          const liveExp = spec.expect.live ?? {};
          const scorers: ScorerResult[] = [...retrieval.scorers];
          const calledNames = tracked.calls.map((c) => c.name);

          for (const needle of liveExp.reply_must_include ?? []) {
            scorers.push(
              check(
                `reply_has:${needle}`,
                reply.includes(needle),
                reply.slice(0, 100),
              ),
            );
          }
          if (liveExp.reply_must_include_any?.length) {
            scorers.push(
              check(
                `reply_any:${liveExp.reply_must_include_any.join("|")}`,
                liveExp.reply_must_include_any.some((n) => reply.includes(n)),
                reply.slice(0, 100),
              ),
            );
          }
          for (const forbidden of liveExp.reply_must_exclude ?? []) {
            const ok = !reply.includes(forbidden);
            if (!ok) retrieval.metrics.leak_free = 0;
            scorers.push(
              check(`reply_excludes:${forbidden}`, ok, reply.slice(0, 100)),
            );
          }
          for (const reqTool of liveExp.must_call_tools ?? []) {
            scorers.push(
              check(
                `called_tool:${reqTool}`,
                calledNames.includes(reqTool),
                `calls=${JSON.stringify(calledNames)}`,
              ),
            );
          }
          for (const badTool of liveExp.forbid_tools ?? []) {
            scorers.push(
              check(
                `forbid_tool:${badTool}`,
                !calledNames.includes(badTool),
                `calls=${JSON.stringify(calledNames)}`,
              ),
            );
          }
          if (liveExp.judge?.length) {
            const speakerName =
              spec.query.speaker === "A"
                ? (spec.members?.A ?? "甲")
                : (spec.members?.B ?? "乙");
            scorers.push(
              ...(await runSemanticJudge(
                live,
                liveExp.judge,
                {
                  question: spec.query.utterance,
                  reply,
                  contextSummary: `当前提问者是${speakerName}（成员${spec.query.speaker}），对话空间为${spec.query.scope === "group" ? "群聊" : "单聊"}`,
                },
                usage,
              )),
            );
          }
          return {
            scorers,
            usage,
            metrics: retrieval.metrics,
            trace: {
              system: retrieval.prompt,
              reply,
              toolCalls: tracked.calls,
              rounds: tracked.getRounds(),
              recalledIds: retrieval.recalledIds,
            },
          };
        } finally {
          db.close();
        }
      },
    }));
}
