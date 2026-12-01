import { z } from "zod";
import type { SqlDriver } from "../storage/driver";
import {
  assertViewer,
  conversationGate,
  diaryGate,
} from "../context/visibility";
import type { View } from "../types";
import { ftsQuery } from "./tokenizer";
import { blocked, boundaries, recall } from "./recall";
import { visibleMemories } from "../storage/memories";
import type { Clock } from "../ids";
export function archaeology(
  db: SqlDriver,
  v: View,
  clock: Clock,
  utterance = "",
) {
  function allowed(rows: { id: string; content: string }[]) {
    const topics = boundaries(visibleMemories(db, v, clock.now()));
    return rows.filter((r) => !blocked(r.content, topics, utterance));
  }
  return {
    search_memories: (query: string) =>
      recall(db, v, clock.now(), query, utterance).map((m) => ({
        id: m.id,
        content: m.content,
        predicate: m.predicate,
        sourceMemberId: m.source_member_id,
        subjectMemberId: m.subject_member_id,
        relayPolicy: m.relay_policy,
      })),
    search_chat_history(query: string) {
      assertViewer(db, v);
      const g = conversationGate(v),
        match = ftsQuery(query);
      if (!match) return [];
      return allowed(
        db.query(
          `SELECT m.id,m.content FROM messages_fts JOIN messages m ON m.id=message_id JOIN conversations c ON c.id=m.conversation_id WHERE messages_fts MATCH ? AND m.status='done' AND ${g.sql} ORDER BY bm25(messages_fts) LIMIT 30`,
          [match, ...g.args],
        ),
      );
    },
    read_allowed_diaries(query: string) {
      assertViewer(db, v);
      const g = diaryGate(v);
      return allowed(
        db.query(
          "SELECT d.id,d.content FROM diaries d WHERE " +
            g.sql +
            " AND instr(d.content,?)>0 ORDER BY date_key DESC LIMIT 30",
          [...g.args, query],
        ),
      );
    },
  };
}

const names = [
  "search_memories",
  "search_chat_history",
  "read_allowed_diaries",
] as const;
const queryArguments = z.strictObject({ query: z.string().max(2000) });
export const archaeologyDefinitions = names.map((name) => ({
  type: "function",
  function: {
    name,
    description: {
      search_memories: "查找当前空间可见的事实和记忆。",
      search_chat_history: "查找有权限阅读的聊天原话。",
      read_allowed_diaries: "阅读成员已授权的日记片段。",
    }[name],
    parameters: z.toJSONSchema(queryArguments),
  },
}));
export function bindArchaeology(tools: ReturnType<typeof archaeology>) {
  return new Map(
    names.map((name) => [
      name,
      {
        schema: queryArguments,
        execute: (input: unknown) =>
          tools[name](queryArguments.parse(input).query),
      },
    ]),
  );
}
