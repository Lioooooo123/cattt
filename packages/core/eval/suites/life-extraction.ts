import { extractLifeCandidates, LIFE_EXTRACTION_VERSION } from "../../src/life/extract";
import type { LifeCandidate } from "../../src/life/types";
import { lifeExamples, type LifeExample } from "../datasets/life";
import { requireLive, trackModel } from "../live-model";
import { extractJsonText } from "../judge";
import { check, type EvalCase, type EvalMode } from "../types";

export function scoreItems(spec: LifeExample, actual: LifeCandidate[]) {
  const remaining = [...actual];
  const scores = spec.expected.map((expected, i) => {
    const due = expected.at === null ? null : Date.parse(expected.at);
    const match = remaining.findIndex(
      (item) =>
        item.title.includes(expected.title) &&
        item.category === (expected.category ?? "course") &&
        item.status === (expected.status ?? "open") &&
        item.dueAt === due &&
        item.dateOnly === (expected.dateOnly ?? false),
    );
    if (match >= 0) remaining.splice(match, 1);
    return check(`item:${i + 1}`, match >= 0, JSON.stringify(expected));
  });
  scores.push(
    check("no_extra_items", !remaining.length, JSON.stringify(remaining)),
    check("distinct_keys", new Set(actual.map((i) => i.key)).size === actual.length),
    check(
      "source_quotes",
      actual.every((i) => i.evidence.trim() && spec.text.includes(i.evidence)),
    ),
  );
  return scores;
}

export function lifeExtractionSuite(mode: EvalMode): EvalCase[] {
  return lifeExamples.map((spec) => ({
    id: "life.extract." + spec.id + (mode === "live" ? ":live" : ""),
    suite: "life",
    title: spec.title,
    mode,
    tags: ["extraction", "Q1", "synthetic", ...spec.tags],
    async run({ live }) {
      const usage = { prompt_tokens: 0, completion_tokens: 0 };
      const tz = spec.tz ?? "Asia/Shanghai";
      const tracked =
        mode === "live"
          ? trackModel(requireLive(live), "fast", usage, { maxOutputTokens: 4096 })
          : undefined;
      let reply = "";
      let toolsOff = false;
      const extra = {
        source: spec.text,
        tz,
        expected: spec.expected,
        extractionVersion: LIFE_EXTRACTION_VERSION,
      };
      try {
        const items = await extractLifeCandidates(
          async (messages, opts) => {
            const result = tracked
              ? await tracked.model(messages, opts)
              : {
                  text: JSON.stringify(
                    spec.picks.map((p) => ({
                      evidence: spec.text,
                      category: "course",
                      status: "open",
                      ...p,
                    })),
                  ),
                  calls: [],
                };
            toolsOff = !opts.tools?.length && !result.calls.length;
            reply = result.text;
            return result;
          },
          spec.text,
          tz,
          AbortSignal.timeout(45000),
        );
        const scorers = [check("no_tools", toolsOff), ...scoreItems(spec, items)];
        // 真实模型还需为被生产过滤器丢弃的虚构引文负责。
        if (tracked) {
          const raw: { evidence: string }[] = JSON.parse(extractJsonText(reply));
          scorers.push(
            check(
              "model_quotes",
              raw.every((p) => p.evidence.trim() && spec.text.includes(p.evidence)),
            ),
          );
        }
        return {
          scorers,
          usage,
          trace: { reply, extra: { ...extra, items } },
        };
      } catch (error) {
        if (!reply) throw error;
        return {
          scorers: [check("valid_extraction", false, String(error))],
          usage,
          trace: { reply, extra },
        };
      }
    },
  }));
}
