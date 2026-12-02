import { z } from "zod";
export type View = { viewerMemberId: string; scope: "group" | "dm" };
export const kind = z.enum([
  "trait",
  "preference",
  "episode",
  "event",
  "boundary",
  "relationship",
]);
export const relay = z.enum(["shared", "attribute_only", "no_relay"]);
export const extraction = z.strictObject({
  action: z.enum(["ADD", "SUPERSEDE", "RETRACT", "NOOP"]),
  targetId: z.string().optional(),
  kind,
  subject: z.string().nullable(),
  predicate: z.string().trim().min(1),
  content: z.string().min(1),
  search_terms: z.string().default(""),
  quote: z.string().trim().min(1),
  relay_policy: relay,
});
export type Memory = {
  status: "active" | "expired" | "retracted" | "superseded";
  id: string;
  kind: z.infer<typeof kind>;
  predicate: string;
  content: string;
  search_terms: string;
  source_member_id: string;
  subject_member_id: string | null;
  relay_policy: z.infer<typeof relay>;
  valid_until: number | null;
  is_manual: number;
  updated_at: number;
};
export type SourceRef = {
  type: "diary" | "message" | "memory" | "web" | "ticket";
  id: string;
  rev?: number;
};
export const sendMessage = z.strictObject({
  client_op_id: z.string().min(1),
  content: z.string().trim().min(1),
});
export class DomainError extends Error {
  constructor(
    readonly code:
      | "forbidden"
      | "conflict"
      | "capacity"
      | "invalid"
      | "model_error"
      | "byok_unauthorized"
      | "byok_quota_exceeded"
      | "model_rate_limited"
      | "web_blocked",
  ) {
    super(code);
  }
}
export const turnDelta = z.strictObject({
  type: z.literal("turn.delta"),
  conversationId: z.string(),
  messageId: z.string(),
  turnId: z.string(),
  offset: z.number().int().nonnegative(),
  delta: z.string(),
});
export const turnSnapshot = z.strictObject({
  type: z.literal("turn.snapshot"),
  messageId: z.string(),
  turnId: z.string(),
  content: z.string(),
  offset: z.number().int().nonnegative(),
});
