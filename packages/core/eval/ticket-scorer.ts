import type { SqlDriver } from "../src/storage/driver";
import type { BenchmarkCase } from "./datasets/schema";
import { check } from "./types";

type TicketExpectation = NonNullable<NonNullable<BenchmarkCase["expect"]["live"]>["ticket"]>;

// 每题从空库启动。工具调用意图、实际入库和待执行计划是三件不同的事。
export function checkTicket(
  db: SqlDriver,
  creator: string,
  target: string,
  expected: TicketExpectation,
) {
  const rows = db.query<{
    kind: string;
    creator_member_id: string;
    target_conversation_id: string;
    content: string;
    due_at: number | null;
    run_at: number | null;
    status: string;
  }>(`SELECT t.kind,t.creator_member_id,t.target_conversation_id,t.status,t.due_at,
      json_extract(t.spec_json,'$.content') content,j.run_at
      FROM tickets t LEFT JOIN ticket_runs r ON r.ticket_id=t.id
      LEFT JOIN scheduled_jobs j ON j.id=r.run_id AND j.kind='ticket_due' AND j.status='pending'`);
  const [row] = rows;
  return check(
    "persisted_ticket",
    rows.length === 1 &&
      !!row &&
      row.kind === expected.kind &&
      row.creator_member_id === creator &&
      row.target_conversation_id === target &&
      row.status === "running" &&
      row.run_at !== null &&
      row.due_at === (expected.due_at ?? null) &&
      (expected.due_at === undefined || row.run_at === expected.due_at) &&
      (!expected.content_includes || row.content.includes(expected.content_includes)),
    JSON.stringify({ expected, rows }),
  );
}
