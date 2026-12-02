import { z } from "zod";
import type { View } from "../types";
import type { SqlDriver } from "../storage/driver";
import type { Clock } from "../ids";
import type { WebSearch } from "../web/types";

export type Role = "router" | "worker";
export type Run = {
  conversationId?: string;
  messageId?: string;
  ticketId?: string;
  currentUserText?: string;
  since?: number;
  saveProgress?: (note: string) => void;
  setFollowup?: (at: number, note: string) => boolean;
  takeWebSlot?: () => boolean;
  active?: () => boolean;
  saveToolResult?: (output: unknown) => void;
  afterTicket?: () => Promise<void>;
};
export type Context = {
  db: SqlDriver;
  clock: Clock;
  view: View;
  run: Run;
  web?: WebSearch;
  issued: Set<string>;
  sawWeb: boolean;
  searchEnabled: boolean;
};
export type ToolSpec = {
  name: string;
  description: string;
  input: z.ZodType;
  roles: readonly Role[];
  group: "core" | "web";
  effect: "read" | "internal_write" | "external_write" | "device";
  available(ctx: Context): boolean;
  execute(ctx: Context, args: unknown): unknown;
};
export function spec<T extends z.ZodType>(
  name: string,
  description: string,
  input: T,
  execute: (ctx: Context, args: z.output<T>) => unknown,
  options: Partial<
    Pick<ToolSpec, "roles" | "group" | "effect" | "available">
  > = {},
): ToolSpec {
  return {
    name,
    description,
    input,
    roles: ["router", "worker"],
    group: "core",
    effect: "read",
    available: () => true,
    ...options,
    execute: (ctx, args) => execute(ctx, input.parse(args)),
  };
}
export function item(ref: string, text: string, related: string[] = []) {
  return { ref, summary: text.slice(0, 160), related };
}
