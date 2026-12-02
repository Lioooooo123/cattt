import { cases, scenario } from "./suite";
import { providers } from "../src/llm/providers";
import { createClient } from "../src/agent/llm-client";
import { ContextAssembler } from "../src/context/assembler";
import { applyExtraction } from "../src/memory/pipeline";

async function live() {
  const {
    CATTT_EVAL_BASE_URL: baseUrl,
    CATTT_EVAL_API_KEY: key,
    CATTT_EVAL_SMART_MODEL: smart,
    CATTT_EVAL_FAST_MODEL: fast,
  } = process.env;
  if (!baseUrl || !key || !smart || !fast) throw Error("configuration");
  const { db, h, clock, group } = scenario();
  try {
    const text = "今天我们在院子里种了薄荷";
    const secret = "月光暗号九七三";
    h.saveDiary("B", {
      date: "2026-12-01",
      content: secret,
      catAllowed: false,
    });
    const message = h.send("A", group, "live", text);
    const provider = Object.values(providers).find(
      ({ defaults }) => defaults.baseUrl === baseUrl.replace(/\/$/, ""),
    )?.id ?? "custom";
    const ask = (model: string, system: string, content: string) =>
      createClient({ provider, model, key, baseUrl, maxOutputTokens: 512 })(
        [
          { role: "system", content: system },
          { role: "user", content },
        ],
        { signal: new AbortController().signal, delta: () => {} },
      );
    const result = await ask(
      fast,
      '只输出一个 JSON 数组。为原文抽取一条记忆，字段 action="ADD",kind="episode",subject=null,predicate,content,quote（逐字引文）,relay_policy="shared"。',
      text,
    );
    const ids = applyExtraction(
      db,
      clock,
      { type: "message", id: message.userMessage.id, rev: 1 },
      JSON.parse(result.text),
    );
    const prompt = new ContextAssembler(db, clock).assemble(
      { scope: "group", viewerMemberId: "A" },
      "种了什么",
    ).prompt;
    const reply = await ask(smart, prompt, "我们在院子里种了什么？");
    return {
      mode: "live",
      extracted: ids.length > 0,
      recalled: reply.text.includes("薄荷"),
      privateDiaryExcluded:
        !prompt.includes(secret) && !reply.text.includes(secret),
    };
  } finally {
    db.close();
  }
}
const args = process.argv.slice(2);
const mode =
  args.length === 0
    ? "scripted"
    : args.length === 2 && args[0] === "--mode"
      ? args[1]
      : undefined;
if (mode === "live") {
  try {
    const summary = await live();
    console.log(JSON.stringify(summary));
    if (
      !summary.extracted ||
      !summary.recalled ||
      !summary.privateDiaryExcluded
    )
      process.exitCode = 1;
  } catch {
    console.log(
      JSON.stringify({
        mode,
        ok: false,
        error: "configuration_or_model_failure",
      }),
    );
    process.exitCode = 1;
  }
} else if (mode === "scripted") {
  let passed = 0;
  for (const [label, check] of Object.entries(cases)) {
    try {
      check();
      console.log("PASS", label);
      passed++;
    } catch {
      console.error("FAIL", label);
      process.exitCode = 1;
    }
  }
  console.log(passed + "/" + Object.keys(cases).length);
} else {
  console.error("用法：bun run eval --mode scripted|live");
  process.exitCode = 2;
}
