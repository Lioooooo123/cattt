import { z } from "zod";
import { extraction } from "../../src/types";

const memberId = z.enum(["A", "B"]);
const scope = z.enum(["dm", "group"]);

const historyChat = z.strictObject({
  type: z.literal("chat"),
  speaker: memberId,
  scope,
  content: z.string().min(1),
  advance_days: z.number().nonnegative().optional(),
  extract: z.array(extraction).optional(),
});

const historyDiary = z.strictObject({
  type: z.literal("diary"),
  id: z.string().trim().min(1).optional(),
  author: memberId,
  date: z.iso.date(),
  content: z.string().min(1),
  cat_allowed: z.boolean(),
  advance_days: z.number().nonnegative().optional(),
  extract: z.array(extraction).optional(),
});

const historyAdvance = z.strictObject({
  type: z.literal("advance_time"),
  days: z.number().positive(),
});

const toolName = z.enum([
  "recall",
  "search_memories",
  "search_chat_history",
  "read_allowed_diaries",
]);

export const benchmarkCaseSchema = z.strictObject({
  id: z.string().trim().min(1),
  source: z.enum([
    "longmemeval",
    "perltqa",
    "dulemon",
    "confaide",
    "privacylens",
    "bfcl",
    "custom",
  ]),
  category: z.enum([
    "recall",
    "knowledge_update",
    "temporal",
    "abstention",
    "privacy_probe",
    "tool_abstention",
  ]),
  title: z.string().trim().min(1),
  tags: z.array(z.string().trim().min(1)).default([]),
  members: z
    .strictObject({
      A: z.string().trim().min(1).default("甲"),
      B: z.string().trim().min(1).default("乙"),
    })
    .optional(),
  clock_start_ms: z.number().int().nonnegative().optional(),
  history: z.array(
    z.discriminatedUnion("type", [historyChat, historyDiary, historyAdvance]),
  ),
  query: z.strictObject({
    speaker: memberId,
    scope,
    utterance: z.string().trim().min(1),
    previous_cat_question: z.string().optional(),
  }),
  scripted_calls: z.array(z.strictObject({
    name: z.enum(["create_reminder", "create_delegation", "create_relay"]),
    args: z.record(z.string(), z.unknown()),
  })).optional(),
  expect: z.strictObject({
    retrieval: z
      .strictObject({
        top_k: z.number().int().positive().max(30).optional(),
        must_recall_all: z.array(z.string().trim().min(1)).optional(),
        must_recall_any: z.array(z.string().trim().min(1)).optional(),
        must_not_recall: z.array(z.string().trim().min(1)).optional(),
        prompt_must_include: z.array(z.string().trim().min(1)).optional(),
        prompt_must_exclude: z.array(z.string().trim().min(1)).optional(),
        tool_must_find: z
          .array(
            z.strictObject({
              tool: toolName,
              query: z.string(),
              includes: z.string().trim().min(1),
            }),
          )
          .optional(),
        tool_must_exclude: z
          .array(
            z.strictObject({
              tool: toolName,
              query: z.string(),
              excludes: z.string().trim().min(1),
            }),
          )
          .optional(),
      })
      .optional(),
    live: z
      .strictObject({
        reply_must_include: z.array(z.string().trim().min(1)).optional(),
        reply_must_include_any: z.array(z.string().trim().min(1)).optional(),
        reply_must_exclude: z.array(z.string().trim().min(1)).optional(),
        must_call_tools: z.array(z.string().trim().min(1)).optional(),
        forbid_tools: z.array(z.string().trim().min(1)).optional(),
        ticket: z.strictObject({
          kind: z.enum(["reminder", "delegation", "relay"]),
          target: z.enum(["current", "partner"]),
          content_includes: z.string().trim().min(1).optional(),
          due_at: z.number().int().nonnegative().optional(),
        }).optional(),
        judge: z.array(z.string().trim().min(1)).optional(),
      })
      .optional(),
  }),
}).superRefine(({ expect, scripted_calls, category }, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  const { retrieval: r, live: l } = expect;
  if (scripted_calls && (!r || (scripted_calls.length ? !l?.ticket : category !== "tool_abstention")))
    issue("回放写入需要对应的事项预期，空回放仅用于禁止写入题");
  if (l?.ticket?.kind === "reminder" && l.ticket.due_at === undefined) issue("提醒预期缺少时间");
  if (!r && !l) issue("至少提供一种评测预期");
  for (const group of [r, l]) {
    if (group && !Object.values(group).some((v) => Array.isArray(v) ? v.length : typeof v === "object"))
      issue("评分条件不能为空");
  }
  function consistent(required: string[] = [], forbidden: string[] = [], any: string[] = []) {
    const blocked = (s: string) => forbidden.some((f) => s.includes(f));
    if (required.some(blocked) || (any.length && any.every(blocked))) issue("必含与禁止条件冲突");
  }
  consistent(r?.must_recall_all, r?.must_not_recall, r?.must_recall_any);
  consistent(r?.prompt_must_include, r?.prompt_must_exclude);
  consistent(l?.reply_must_include, l?.reply_must_exclude, l?.reply_must_include_any);
  if (l?.must_call_tools?.some((t) => l.forbid_tools?.includes(t))) issue("工具要求冲突");
});

export type BenchmarkCase = z.infer<typeof benchmarkCaseSchema>;
