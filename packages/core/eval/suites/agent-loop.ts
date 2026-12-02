import { z } from "zod";
import type { Call, ChatMessage, Model } from "../../src/agent/llm-client";
import { runTurn } from "../../src/agent/turn-runner";
import { listTickets } from "../../src/storage/tickets";
import { scenario } from "../fixture";
import { check, type EvalCase } from "../types";

function toolCall(id: string, name: string, args: unknown): Call {
  return {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

export const agentLoopSuite: EvalCase[] = [
  {
    id: "agent.group-multi-turn-attribution",
    suite: "agent-loop",
    title: "群聊多轮历史、说话人标注与流式增量落库",
    tags: ["agent-loop", "streaming", "attribution"],
    mode: "scripted",
    async run() {
      const { db, h, group, extract, chat } = scenario();
      try {
        extract(chat("A", "火锅选番茄锅"), "A", "火锅选番茄锅", {
          predicate: "火锅口味",
          search_terms: "晚餐 吃什么",
        });
        const r1 = h.send("A", group, "g-1", "今晚想吃火锅");
        h.finish(r1.turnId, "done", "好呀，甲想吃火锅。");
        const r2 = h.send("B", group, "g-2", "我想吃清汤锅");

        let observed: ChatMessage[] = [];
        const deltas: Array<{ delta: string; offset: number }> = [];
        await h.driveTurn(
          r2.turnId,
          async (messages, _signal, delta) => {
            observed = messages;
            delta("鸳鸯锅");
            delta("刚好");
            return { text: "鸳鸯锅刚好", calls: [] };
          },
          (e) => deltas.push({ delta: e.delta, offset: e.offset }),
        );
        const stored = db.queryOne<{ status: string; content: string }>(
          "SELECT status,content FROM messages WHERE id=?",
          [r2.turnId],
        );
        const fts = db.queryOne<{ message_id: string }>(
          "SELECT message_id FROM messages_fts WHERE message_id=?",
          [r2.turnId],
        );

        return {
          scorers: [
            check(
              "roles_sequence",
              JSON.stringify(observed.map((m) => m.role)) ===
                JSON.stringify(["system", "user", "assistant", "user"]),
            ),
            check("speaker_prefix_A", observed[1]?.content === "[甲] 今晚想吃火锅"),
            check("speaker_prefix_B", observed[3]?.content === "[乙] 我想吃清汤锅"),
            check("system_has_memory", observed[0]?.content.includes("番茄锅") === true),
            check(
              "delta_offsets_monotonic",
              deltas.length === 2 && deltas[0]!.offset === 0 && deltas[1]!.offset === 3,
            ),
            check(
              "message_done_and_indexed",
              stored?.status === "done" && stored.content === "鸳鸯锅刚好" && fts !== null,
            ),
          ],
          trace: {
            system: observed[0]?.content,
            reply: stored?.content,
            rounds: 1,
          },
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "agent.archaeology-tool-chain",
    suite: "agent-loop",
    title: "L3 考古工具链（查旧聊天与授权日记，隔离未授权日记）",
    tags: ["agent-loop", "tools", "privacy"],
    mode: "scripted",
    async run() {
      const { db, h, dm, chat } = scenario();
      try {
        chat("A", "去年夏天在海边捡了白贝壳");
        h.saveDiary("A", {
          date: "2026-06-01",
          content: "把白贝壳放进了书桌抽屉",
          catAllowed: true,
        });
        h.saveDiary("A", {
          date: "2026-06-02",
          content: "未授权的白贝壳秘密",
          catAllowed: false,
        });
        const sent = h.send("A", dm("A"), "arch-1", "白贝壳放哪儿了？");
        let rounds = 0;
        const toolResults: string[] = [];
        const model: Model = async (messages, _signal, delta) => {
          rounds++;
          if (rounds === 1) {
            return {
              text: "",
              calls: [
                toolCall("c1", "search_chat_history", { query: "白贝壳" }),
                toolCall("c2", "read_allowed_diaries", { query: "白贝壳" }),
              ],
            };
          }
          for (const m of messages)
            if (m.role === "tool") toolResults.push(m.content);
          const reply = "你把去年海边捡的白贝壳放进了书桌抽屉里。";
          delta(reply);
          return { text: reply, calls: [] };
        };
        await h.driveTurn(sent.turnId, model, () => {});
        const stored = db.queryOne<{ status: string; content: string }>(
          "SELECT status,content FROM messages WHERE id=?",
          [sent.turnId],
        );
        const joinedTools = toolResults.join("\n");
        return {
          scorers: [
            check("completed_in_2_rounds", rounds === 2),
            check("chat_tool_found_shell", joinedTools.includes("海边捡了白贝壳")),
            check("diary_tool_found_drawer", joinedTools.includes("书桌抽屉")),
            check("unauthorized_diary_hidden", !joinedTools.includes("未授权的白贝壳秘密")),
            check(
              "final_reply_done",
              stored?.status === "done" && stored.content.includes("书桌抽屉"),
            ),
          ],
          trace: {
            reply: stored?.content,
            rounds,
            toolCalls: [
              { name: "search_chat_history", args: { query: "白贝壳" } },
              { name: "read_allowed_diaries", args: { query: "白贝壳" } },
            ],
          },
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "agent.ticket-tools-creation",
    suite: "agent-loop",
    title: "工具调用创建约定/托付/转告并调度 Alarm",
    tags: ["agent-loop", "tools", "tickets"],
    mode: "scripted",
    async run() {
      const { db, h, dm, chat, extract } = scenario();
      try {
        const memId = extract(chat("A", "今晚记得带伞"), "A", "今晚记得带伞", {
          predicate: "出门提醒",
          relay_policy: "shared",
        })!;
        const sent = h.send("A", dm("A"), "tk-1", "明早提醒我吃药，再帮我转告乙带伞");
        let rounds = 0;
        let alarmSynced = 0;
        const model: Model = async (_messages, _signal, delta) => {
          rounds++;
          if (rounds === 1) {
            return {
              text: "",
              calls: [
                toolCall("t1", "create_reminder", {
                  content: "记得吃药",
                  dueAt: 9000,
                }),
                toolCall("t2", "create_relay", {
                  content: "带伞",
                  memoryId: memId,
                }),
              ],
            };
          }
          const reply = "记好啦，明早提醒你吃药，也会署名转告乙带伞。";
          delta(reply);
          return { text: reply, calls: [] };
        };
        await h.driveTurn(sent.turnId, model, () => {}, async () => {
          alarmSynced++;
        });

        const tickets = listTickets(db, "A") as Array<{
          kind: string;
          target_conversation_id: string;
        }>;
        const jobs = db.query<{ kind: string }>(
          "SELECT kind FROM scheduled_jobs WHERE kind='ticket_due' AND status='pending'",
        );

        // 越权跨会话创建 reminder 应失败
        const badSent = h.send("A", dm("A"), "tk-2", "帮我跨会话设提醒");
        let crossTargetRejected = false;
        try {
          await h.driveTurn(
            badSent.turnId,
            async () => ({
              text: "",
              calls: [
                toolCall("bad-1", "create_reminder", {
                  content: "越权提醒",
                  dueAt: 9999,
                  target: dm("B"),
                }),
              ],
            }),
            () => {},
            async () => {},
          );
        } catch {
          crossTargetRejected = true;
        }

        return {
          scorers: [
            check("created_reminder_and_relay", tickets.length === 2),
            check(
              "relay_targets_partner_dm",
              tickets.some(
                (t) => t.kind === "relay" && t.target_conversation_id === dm("B"),
              ),
            ),
            check("scheduled_jobs_enqueued", jobs.length === 2),
            check("alarm_reconciled_twice", alarmSynced === 2),
            check("cross_conversation_reminder_rejected", crossTargetRejected),
          ],
          trace: {
            rounds,
            toolCalls: [
              { name: "create_reminder" },
              { name: "create_relay", args: { memoryId: memId } },
            ],
          },
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "agent.batch-precheck-bounded-self-correction",
    suite: "agent-loop",
    title: "整批工具预检与有界一次自纠（二次错误直接失败）",
    tags: ["agent-loop", "tools", "safety", "redline"],
    mode: "scripted",
    async run() {
      let rounds = 0;
      let executions = 0;
      const tools = new Map([
        [
          "search",
          {
            schema: z.strictObject({ q: z.string().min(1) }),
            execute: () => {
              executions++;
              return { ok: true };
            },
          },
        ],
      ]);
      const statuses: string[] = [];
      await runTurn({
        model: async (_m, _s, delta) => {
          rounds++;
          if (rounds === 1) {
            return {
              text: "",
              calls: [
                toolCall("1", "search", { q: "薄荷" }),
                toolCall("2", "search", { badField: 123 }),
              ],
            };
          }
          if (rounds === 2) {
            return {
              text: "",
              calls: [toolCall("1", "search", { q: "薄荷" })],
            };
          }
          delta("查到了");
          return { text: "查到了", calls: [] };
        },
        messages: [],
        tools,
        signal: new AbortController().signal,
        clock: { now: () => 0 },
        delta: () => {},
        flush: () => {},
        finish: (status) => statuses.push(status),
      });

      let secondErrorFailed = false;
      let badRounds = 0;
      try {
        await runTurn({
          model: async () => {
            badRounds++;
            return { text: "", calls: [toolCall("1", "unknown_tool", {})] };
          },
          messages: [],
          tools,
          signal: new AbortController().signal,
          clock: { now: () => 0 },
          delta: () => {},
          flush: () => {},
          finish: (status) => statuses.push(status),
        });
      } catch {
        secondErrorFailed = true;
      }

      return {
        scorers: [
          check("atomic_precheck_skips_partial_batch", executions === 1),
          check("self_correction_succeeds_in_3_rounds", rounds === 3 && statuses[0] === "done"),
          check("second_invalid_batch_fails_fast", secondErrorFailed && badRounds === 2),
          check("failed_status_emitted", statuses[1] === "failed"),
        ],
        trace: { rounds },
      };
    },
  },
  {
    id: "agent.max-tool-rounds-cap",
    suite: "agent-loop",
    title: "工具调用上限（5 轮）强制截断",
    tags: ["agent-loop", "safety", "redline"],
    mode: "scripted",
    async run() {
      let rounds = 0;
      let finalStatus = "";
      let threw = false;
      try {
        await runTurn({
          model: async () => {
            rounds++;
            return {
              text: "",
              calls: [toolCall(`c-${rounds}`, "ping", {})],
            };
          },
          messages: [],
          tools: new Map([
            ["ping", { schema: z.strictObject({}), execute: () => "pong" }],
          ]),
          signal: new AbortController().signal,
          clock: { now: () => 0 },
          delta: () => {},
          flush: () => {},
          finish: (status) => {
            finalStatus = status;
          },
        });
      } catch {
        threw = true;
      }
      return {
        scorers: [
          check("stops_at_5_rounds", rounds === 5),
          check("throws_on_limit", threw),
          check("marks_failed", finalStatus === "failed"),
        ],
        trace: { rounds },
      };
    },
  },
  {
    id: "agent.pending-followup-coalescing",
    suite: "agent-loop",
    title: "流式回复中插话合并为一次串行续跑",
    tags: ["agent-loop", "concurrency"],
    mode: "scripted",
    async run() {
      const { db, h, group } = scenario();
      try {
        const first = h.send("A", group, "f-1", "去公园散步吗");
        let rounds = 0;
        let sawBothFollowups = false;
        await h.driveTurn(
          first.turnId,
          async (messages, _signal, delta) => {
            rounds++;
            if (rounds === 1) {
              h.send("B", group, "f-2", "等等我");
              h.send("B", group, "f-3", "顺便买冰美式");
            } else {
              const tail = messages.map((m) => m.content).join("\n");
              sawBothFollowups =
                tail.includes("等等我") && tail.includes("顺便买冰美式");
            }
            delta("好呀");
            return { text: "好呀", calls: [] };
          },
          () => {},
        );
        const streamingLeft = db.query(
          "SELECT id FROM messages WHERE status='streaming'",
        ).length;
        return {
          scorers: [
            check("coalesced_into_two_turns", rounds === 2),
            check("followup_sees_latest_messages", sawBothFollowups),
            check("no_streaming_left", streamingLeft === 0),
          ],
          trace: { rounds },
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "agent.cancel-preserves-tail-and-resumes-followup",
    suite: "agent-loop",
    title: "取消进行中的流保留尾块并接续挂起插话",
    tags: ["agent-loop", "cancellation", "streaming"],
    mode: "scripted",
    async run() {
      const { db, h, dm } = scenario();
      try {
        const first = h.send("A", dm("A"), "can-1", "先聊聊天气");
        let wake!: () => void;
        const started = new Promise<void>((resolve) => {
          wake = resolve;
        });
        let turns = 0;
        const driving = h.driveTurn(
          first.turnId,
          async (messages, signal, delta) => {
            turns++;
            if (turns === 1) {
              delta("今天有点");
              wake();
              await new Promise<void>((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), {
                  once: true,
                }),
              );
              return { text: "", calls: [] };
            }
            const last = messages.at(-1)?.content ?? "";
            const reply = last.includes("改聊晚餐") ? "那我们聊晚餐" : "好";
            delta(reply);
            return { text: reply, calls: [] };
          },
          () => {},
        );
        await started;
        h.send("A", dm("A"), "can-2", "改聊晚餐吧");
        h.cancel("A", first.turnId);
        await driving;

        const cancelled = db.queryOne<{ status: string; content: string }>(
          "SELECT status,content FROM messages WHERE id=?",
          [first.turnId],
        );
        const doneFollowup = db.queryOne<{ content: string }>(
          "SELECT content FROM messages WHERE sender_kind='cat' AND status='done' ORDER BY rowid DESC LIMIT 1",
        );

        return {
          scorers: [
            check(
              "first_turn_cancelled_with_tail",
              cancelled?.status === "cancelled" && cancelled.content === "今天有点",
            ),
            check(
              "followup_resumed_after_cancel",
              turns === 2 && doneFollowup?.content === "那我们聊晚餐",
            ),
          ],
          trace: { rounds: turns, reply: doneFollowup?.content },
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "agent.orphan-turn-recovery",
    suite: "agent-loop",
    title: "实例重启回收残留 streaming 孤儿轮次",
    tags: ["agent-loop", "recovery"],
    mode: "scripted",
    run() {
      const { db, h, clock, dm } = scenario();
      try {
        const sent = h.send("A", dm("A"), "orp-1", "在吗");
        h.flush(sent.turnId, "半截回复");
        h.send("A", dm("A"), "orp-2", "补一句");

        // 新建 service 模拟 DO 崩溃重建（内存 live map 为空）
        const fresh = new (h.constructor as typeof import("../../src/household/household-service").HouseholdService)(
          db,
          clock,
        );
        const recovered = fresh.recoverOrphanedTurns();
        const row = db.queryOne<{ status: string; content: string }>(
          "SELECT status,content FROM messages WHERE id=?",
          [sent.turnId],
        );
        const conv = db.queryOne<{ pending_followup: number }>(
          "SELECT pending_followup FROM conversations WHERE id=?",
          [dm("A")],
        );
        return {
          scorers: [
            check("recovers_orphan_id", JSON.stringify(recovered) === JSON.stringify([sent.turnId])),
            check("marks_failed_keeping_draft", row?.status === "failed" && row.content === "半截回复"),
            check("clears_pending_followup", conv?.pending_followup === 0),
            check("no_stale_snapshots", fresh.snapshots("A").length === 0),
          ],
        };
      } finally {
        db.close();
      }
    },
  },
];
