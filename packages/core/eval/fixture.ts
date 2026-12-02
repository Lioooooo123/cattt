import { BunSqliteDriver } from "../src/storage/bun-sqlite";
import { applyHouseholdMigrations } from "../src/storage/migrations";
import { HouseholdService } from "../src/household/household-service";
import { applyExtraction, type Evidence } from "../src/memory/pipeline";
import type { View } from "../src/types";

export const VIEW_A: View = { scope: "dm", viewerMemberId: "A" };
export const VIEW_B: View = { scope: "dm", viewerMemberId: "B" };
export const VIEW_GROUP: View = { scope: "group", viewerMemberId: "A" };

export function scenario() {
  const db = new BunSqliteDriver();
  applyHouseholdMigrations(db);
  const clock = {
    time: 1000,
    now() {
      return this.time;
    },
  };
  const h = new HouseholdService(db, clock);
  h.join("A", "甲");
  h.join("B", "乙");
  const group = db.queryOne<{ id: string }>(
    "SELECT id FROM conversations WHERE kind='group'",
  )!.id;
  function dm(id: string) {
    return db.queryOne<{ id: string }>(
      "SELECT id FROM conversations WHERE owner_member_id=?",
      [id],
    )!.id;
  }
  function chat(id: string, content: string, conversationId = dm(id)) {
    const sent = h.send(id, conversationId, crypto.randomUUID(), content);
    h.finish(sent.turnId, "done", "好");
    return { id: sent.userMessage.id, type: "message", rev: 1 } as const;
  }
  function extract(
    source: Evidence,
    subject: string | null,
    content: string,
    extra: Record<string, unknown> = {},
  ) {
    return applyExtraction(db, clock, source, [
      {
        action: "ADD",
        subject,
        predicate: "饮料甜度",
        kind: "preference",
        content,
        quote: content,
        relay_policy: "shared",
        ...extra,
      },
    ])[0];
  }
  return { db, h, clock, group, dm, chat, extract };
}
