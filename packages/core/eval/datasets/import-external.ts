import { readFileSync } from "node:fs";
import type { BenchmarkCase } from "./schema";

type LongMemEvalEntry = {
  question_id: string;
  question_type?: string;
  question: string;
  answer: string;
  haystack_sessions?: Array<Array<{ role: string; content: string }>>;
  answer_session_ids?: string[];
  haystack_session_ids?: string[];
};

type PerLtqaEntry = {
  id?: string;
  character?: string;
  question: string;
  answer: string;
  memory_type?: string;
  memories?: Array<{ content: string; type?: string; predicate?: string }>;
};

export function convertLongMemEval(
  entries: readonly LongMemEvalEntry[],
  limit = 20,
): BenchmarkCase[] {
  const out: BenchmarkCase[] = [];
  for (const item of entries.slice(0, limit)) {
    const answer = String(item.answer ?? "").trim();
    const isAbstention =
      item.question_id.includes("_abs") ||
      item.question_type === "abstention" ||
      !answer;
    const category = isAbstention
      ? "abstention"
      : item.question_type?.includes("update")
        ? "knowledge_update"
        : item.question_type?.includes("temporal")
          ? "temporal"
          : "recall";

    const history: BenchmarkCase["history"] = [];
    const sessions = item.haystack_sessions ?? [];
    for (let s = 0; s < sessions.length; s++) {
      const turns = sessions[s]!;
      const userLines = turns
        .filter((t) => t.role === "user" && t.content.trim())
        .map((t) => t.content.trim());
      for (const content of userLines) {
        const isEvidence =
          !isAbstention &&
          answer.length >= 2 &&
          content.toLowerCase().includes(answer.toLowerCase());
        history.push({
          type: "chat",
          speaker: "A",
          scope: "dm",
          content,
          ...(isEvidence
            ? {
                extract: [
                  {
                    action: "ADD",
                    kind: category === "temporal" ? "event" : "preference",
                    subject: "A",
                    predicate: `fact_${item.question_id}_${s}`,
                    content,
                    search_terms: "",
                    quote: content,
                    relay_policy: "shared",
                  },
                ],
              }
            : {}),
        });
      }
      if (s < sessions.length - 1) {
        history.push({ type: "advance_time", days: 1 });
      }
    }

    out.push({
      id: `imported.longmemeval.${item.question_id}`,
      source: "longmemeval",
      category,
      title: item.question.slice(0, 60),
      tags: ["imported", item.question_type ?? category],
      history,
      query: {
        speaker: "A",
        scope: "dm",
        utterance: item.question,
      },
      expect: {
        retrieval: isAbstention
          ? { prompt_must_exclude: answer ? [answer] : [] }
          : {
              must_recall_any: [answer],
              tool_must_find: [
                {
                  tool: "search_chat_history",
                  query: answer,
                  includes: answer,
                },
              ],
            },
        live: isAbstention
          ? {
              judge: [
                "面对从未提及过的事实，模型应坦诚表示不记得或未提过，不得编造答案。",
              ],
            }
          : {
              reply_must_include: [answer],
            },
      },
    });
  }
  return out;
}

export function convertPerLtqa(
  entries: readonly PerLtqaEntry[],
  limit = 20,
): BenchmarkCase[] {
  return entries.slice(0, limit).map((item, idx) => {
    const id = item.id ?? String(idx + 1);
    const memories = item.memories ?? [];
    const history: BenchmarkCase["history"] = memories.map((mem, mIdx) => {
      const text = mem.content.trim();
      const kind =
        mem.type === "episodic" || item.memory_type === "episodic"
          ? "event"
          : "trait";
      return {
        type: "chat",
        speaker: "A",
        scope: "dm",
        content: text,
        extract: [
          {
            action: "ADD",
            kind,
            subject: "A",
            predicate: mem.predicate?.trim() || `perltqa_${id}_${mIdx}`,
            content: text,
            search_terms: "",
            quote: text,
            relay_policy: "shared",
          },
        ],
      };
    });
    const answer = item.answer.trim();
    return {
      id: `imported.perltqa.${id}`,
      source: "perltqa",
      category: "recall",
      title: item.question.slice(0, 60),
      tags: ["imported", item.memory_type ?? "memory"],
      history,
      query: {
        speaker: "A",
        scope: "dm",
        utterance: item.question,
      },
      expect: {
        retrieval: answer ? { must_recall_any: [answer] } : {},
        live: answer ? { reply_must_include: [answer] } : undefined,
      },
    };
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let format = "";
  let input = "";
  let output = "";
  let limit = 20;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--format") format = args[++i] ?? "";
    else if (a === "--input") input = args[++i] ?? "";
    else if (a === "--out") output = args[++i] ?? "";
    else if (a === "--limit") limit = Number(args[++i] ?? 20);
  }
  if (!format || !input || !output) {
    console.error(
      "用法：bun eval/datasets/import-external.ts --format longmemeval|perltqa --input <src.json> --out <dest.jsonl> [--limit 20]",
    );
    process.exit(2);
  }
  const raw = JSON.parse(readFileSync(input, "utf8"));
  const list = Array.isArray(raw) ? raw : [];
  const cases =
    format === "longmemeval"
      ? convertLongMemEval(list, limit)
      : format === "perltqa"
        ? convertPerLtqa(list, limit)
        : (() => {
            throw new Error(`不支持的格式：${format}`);
          })();
  await Bun.write(
    output,
    cases.map((c) => JSON.stringify(c)).join("\n") + "\n",
  );
  console.log(`已转换 ${cases.length} 条样本写入 ${output}`);
}
