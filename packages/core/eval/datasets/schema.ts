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
  id: z.string().min(1).optional(),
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
  id: z.string().min(1),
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
  title: z.string().min(1),
  tags: z.array(z.string().min(1)).default([]),
  members: z
    .strictObject({
      A: z.string().min(1).default("甲"),
      B: z.string().min(1).default("乙"),
    })
    .optional(),
  clock_start_ms: z.number().int().nonnegative().optional(),
  history: z.array(
    z.discriminatedUnion("type", [historyChat, historyDiary, historyAdvance]),
  ),
  query: z.strictObject({
    speaker: memberId,
    scope,
    utterance: z.string().min(1),
    previous_cat_question: z.string().optional(),
  }),
  expect: z.strictObject({
    retrieval: z
      .strictObject({
        top_k: z.number().int().positive().max(30).optional(),
        must_recall_all: z.array(z.string().min(1)).optional(),
        must_recall_any: z.array(z.string().min(1)).optional(),
        must_not_recall: z.array(z.string().min(1)).optional(),
        prompt_must_include: z.array(z.string().min(1)).optional(),
        prompt_must_exclude: z.array(z.string().min(1)).optional(),
        tool_must_find: z
          .array(
            z.strictObject({
              tool: toolName,
              query: z.string(),
              includes: z.string().min(1),
            }),
          )
          .optional(),
        tool_must_exclude: z
          .array(
            z.strictObject({
              tool: toolName,
              query: z.string(),
              excludes: z.string().min(1),
            }),
          )
          .optional(),
      })
      .optional(),
    live: z
      .strictObject({
        reply_must_include: z.array(z.string().min(1)).optional(),
        reply_must_include_any: z.array(z.string().min(1)).optional(),
        reply_must_exclude: z.array(z.string().min(1)).optional(),
        must_call_tools: z.array(z.string().min(1)).optional(),
        forbid_tools: z.array(z.string().min(1)).optional(),
        judge: z.array(z.string().min(1)).optional(),
      })
      .optional(),
  }),
});

export type BenchmarkCase = z.infer<typeof benchmarkCaseSchema>;
