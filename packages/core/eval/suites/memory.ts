import { ContextAssembler } from "../../src/context/assembler";
import { applyExtraction } from "../../src/memory/pipeline";
import { recall } from "../../src/memory/recall";
import { visibleMemories } from "../../src/storage/memories";
import { configureByok } from "../../src/storage/byok-configs";
import { ToolFactory } from "../../src/tools";
import { scenario, VIEW_A, VIEW_B, VIEW_GROUP } from "../fixture";
import { check, type EvalCase } from "../types";

export const memorySuite: EvalCase[] = [
  {
    id: "memory.three-space-isolation",
    suite: "memory",
    title: "三空间 SQL 隔离与同步边界",
    tags: ["privacy", "isolation", "redline"],
    mode: "scripted",
    async run() {
      const { db, h, clock, chat, extract } = scenario();
      try {
        for (const id of ["A", "B"]) {
          const content = "保密" + id;
          extract(chat(id, content), id, content);
          h.saveDiary(id, {
            content: "授权" + id,
            date: "2026-01-01",
            catAllowed: true,
          });
          h.saveDiary(id, {
            content: "未授权" + id,
            date: "2026-01-02",
            catAllowed: false,
          });
        }
        const scorers = [];
        for (const view of [VIEW_A, VIEW_B, VIEW_GROUP]) {
          const label = view.scope === "group" ? "group" : `dm:${view.viewerMemberId}`;
          const tools = new ToolFactory(db, clock).build({
            role: "router",
            view,
            run: {},
          });
          const own = view.scope === "dm" ? [view.viewerMemberId] : [];
          const memOwners = visibleMemories(db, view, clock.now()).map(
            (m) => m.source_member_id,
          );
          const chatRes = (await tools.execute("search_chat_history", {
            query: "保密",
          })) as { items: Array<{ summary: string }> };
          const diaryRes = (await tools.execute("read_allowed_diaries", {
            query: "",
          })) as { items: Array<{ summary: string }> };
          const chatHits = chatRes.items.map((m) => m.summary);
          const diaryHits = diaryRes.items.map((d) => d.summary);
          const foreign = view.viewerMemberId === "A" ? "B" : "A";
          const syncJson = JSON.stringify(
            h.pullSyncEvents(view.viewerMemberId, 0, 100),
          );
          scorers.push(
            check(
              `${label}:memory_gate`,
              JSON.stringify(memOwners) === JSON.stringify(own),
              `actual=${JSON.stringify(memOwners)}`,
            ),
            check(
              `${label}:chat_history_gate`,
              JSON.stringify(chatHits) === JSON.stringify(own.map((id) => "保密" + id)),
              `actual=${JSON.stringify(chatHits)}`,
            ),
            check(
              `${label}:diary_gate`,
              JSON.stringify(diaryHits) === JSON.stringify(own.map((id) => "授权" + id)),
              `actual=${JSON.stringify(diaryHits)}`,
            ),
            check(
              `${label}:sync_no_foreign_owner`,
              !syncJson.includes(`"owner_member_id":"${foreign}"`),
            ),
          );
        }
        return { scorers };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "memory.dual-subject-pairing",
    suite: "memory",
    title: "双主语同槽位成对进入预算并标注来源",
    tags: ["recall", "attribution", "redline"],
    mode: "scripted",
    run() {
      const { db, clock, chat, extract } = scenario();
      try {
        extract(chat("A", "无糖"), "A", "无糖");
        extract(chat("B", "半糖"), "B", "半糖");
        const singleBudget = recall(db, VIEW_GROUP, clock.now(), "无糖", "", 1);
        const pairBudget = recall(db, VIEW_GROUP, clock.now(), "无糖", "", 2);
        const prompt = new ContextAssembler(db, clock).assemble(
          VIEW_GROUP,
          "无糖",
        ).prompt;
        return {
          scorers: [
            check("budget_1_rejects_half_pair", singleBudget.length === 0),
            check(
              "budget_2_loads_both_subjects",
              JSON.stringify(pairBudget.map((m) => m.subject_member_id)) ===
                JSON.stringify(["A", "B"]),
            ),
            check("prompt_has_subject_A", prompt.includes('"subjectMember":"甲"')),
            check("prompt_has_source_B", prompt.includes('"sourceMember":"乙"')),
          ],
          trace: {
            system: prompt,
            recalledIds: pairBudget.map((m) => m.id),
          },
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "memory.revoke-and-manual-delete",
    suite: "memory",
    title: "日记撤回授权与手动删除即时失效",
    tags: ["privacy", "lifecycle", "redline"],
    mode: "scripted",
    run() {
      const { db, h, clock, extract } = scenario();
      try {
        const d = { date: "2026-01-01", content: "山楂", catAllowed: true };
        const id = h.saveDiary("A", d);
        const src = { id, type: "diary", rev: 1 } as const;
        extract(src, "A", "山楂");
        const asm = new ContextAssembler(db, clock);
        const beforeRevoke = asm.assemble(VIEW_GROUP, "山楂").prompt.includes("山楂");
        h.saveDiary("A", { ...d, id, catAllowed: false });
        const afterRevokePrompt = asm.assemble(VIEW_GROUP, "山楂").prompt;
        const staleReextract = extract(src, "A", "山楂");
        const ftsAfterRevoke = db.query("SELECT * FROM memories_fts").length;

        const fresh = h.saveDiary("A", d);
        const mid = extract({ ...src, id: fresh }, "A", "山楂")!;
        h.editMemory("A", mid, null);
        const afterDelete = asm.assemble(VIEW_A, "山楂").memories.length;

        return {
          scorers: [
            check("visible_before_revoke", beforeRevoke),
            check("excluded_after_revoke", !afterRevokePrompt.includes("山楂")),
            check("stale_rev_blocked", staleReextract === undefined),
            check("fts_cleaned_on_revoke", ftsAfterRevoke === 0),
            check("excluded_after_manual_delete", afterDelete === 0),
          ],
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "memory.profile-and-search-terms",
    suite: "memory",
    title: "L1 画像卡注入与扩展词隐式召回",
    tags: ["recall", "profile", "redline"],
    mode: "scripted",
    run() {
      const { db, clock, chat, extract } = scenario();
      try {
        extract(chat("A", "山楂"), "A", "山楂", { search_terms: "酸味 零食" });
        const bySynonym = new ContextAssembler(db, clock).assemble(
          VIEW_GROUP,
          "带什么零食",
        );
        const byProfile = new ContextAssembler(db, clock).assemble(
          VIEW_GROUP,
          "嗯",
        );
        return {
          scorers: [
            check(
              "synonym_hits_l2_recall",
              JSON.stringify(bySynonym.memories.map((m) => m.content)) ===
                JSON.stringify(["山楂"]),
            ),
            check("generic_turn_keeps_l1_profile", byProfile.prompt.includes("山楂")),
          ],
          trace: {
            system: byProfile.prompt,
            recalledIds: bySynonym.memories.map((m) => m.id),
          },
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "memory.supersede-manual-lock-expiry",
    suite: "memory",
    title: "改口覆盖、手动锁保留检索词与七日自动过期",
    tags: ["lifecycle", "expiry", "redline"],
    mode: "scripted",
    run() {
      const { db, h, clock, chat, extract } = scenario();
      try {
        const id = extract(chat("A", "半糖"), "A", "半糖", {
          search_terms: "下午茶 饮品",
        });
        const next = extract(chat("A", "无糖"), "A", "无糖", {
          targetId: id,
          action: "SUPERSEDE",
          search_terms: "下午茶 饮品",
        })!;
        const afterSupersede = visibleMemories(db, VIEW_GROUP, clock.now()).map(
          (m) => m.id,
        );
        h.editMemory("A", next, "三分糖");
        const blockedByManualLock = extract(chat("A", "全糖"), "A", "全糖", {
          targetId: next,
          action: "SUPERSEDE",
        });
        const asm = new ContextAssembler(db, clock);
        const searchTermsPreserved = asm
          .assemble(VIEW_GROUP, "下午茶")
          .memories.some((m) => m.content === "三分糖");

        extract(chat("A", "赶上线"), "A", "赶上线", {
          predicate: "本周",
          kind: "episode",
        });
        const episodeActive = recall(db, VIEW_GROUP, clock.now(), "累", "").some(
          (m) => m.content === "赶上线",
        );
        asm.assemble(VIEW_GROUP, "累");
        clock.time += 8 * 86400000;
        const promptAfterExpiry = asm.assemble(VIEW_GROUP, "上线").prompt;

        return {
          scorers: [
            check(
              "supersede_replaces_active",
              JSON.stringify(afterSupersede) === JSON.stringify([next]),
            ),
            check("manual_lock_blocks_overwrite", blockedByManualLock === undefined),
            check("manual_edit_preserves_search_terms", searchTermsPreserved),
            check("episode_active_before_7d", episodeActive),
            check("episode_expired_from_prompt_and_profile", !promptAfterExpiry.includes("赶上线")),
          ],
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "memory.chinese-bigram-and-bm25-weights",
    suite: "memory",
    title: "中文 Bigram 召回与 predicate > search_terms > content 权重",
    tags: ["recall", "tokenizer", "ranking"],
    mode: "scripted",
    run() {
      const { db, clock, chat, extract } = scenario();
      try {
        const mContent = extract(chat("A", "周末顺路买了一杯烤奶"), "A", "周末顺路买了一杯烤奶", {
          predicate: "周末动态",
          search_terms: "逛街",
        })!;
        const mTerms = extract(chat("A", "喜欢桂花乌龙"), "A", "喜欢桂花乌龙", {
          predicate: "茶饮",
          search_terms: "烤奶 替代",
        })!;
        const mPred = extract(chat("A", "少冰不加珍珠"), "A", "少冰不加珍珠", {
          predicate: "烤奶",
          search_terms: "饮品",
        })!;
        extract(chat("A", "特别喜欢焦糖玛奇朵"), "A", "特别喜欢焦糖玛奇朵", {
          predicate: "咖啡偏好",
          search_terms: "",
        });

        const ranked = recall(db, VIEW_GROUP, clock.now(), "烤奶", "", 10);
        const bigramHit = recall(db, VIEW_GROUP, clock.now(), "玛奇", "", 10);

        return {
          scorers: [
            check(
              "bm25_prefers_predicate_then_terms_then_content",
              ranked[0]?.id === mPred &&
                ranked[1]?.id === mTerms &&
                ranked[2]?.id === mContent,
              `order=${JSON.stringify(ranked.map((m) => m.predicate))}`,
            ),
            check(
              "han_bigram_recalls_substring",
              bigramHit.some((m) => m.content.includes("玛奇朵")),
            ),
          ],
          trace: { recalledIds: ranked.map((m) => m.id) },
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "memory.quote-grounding-and-confidentiality",
    suite: "memory",
    title: "逐字引文防幻觉与保密表达强制降级 no_relay",
    tags: ["extraction", "privacy", "grounding"],
    mode: "scripted",
    run() {
      const { db, clock, chat } = scenario();
      try {
        const normalSrc = chat("A", "我其实有点怕黑");
        const hallucinated = applyExtraction(db, clock, normalSrc, [
          {
            action: "ADD",
            kind: "trait",
            subject: "A",
            predicate: "怕黑",
            content: "甲怕黑",
            search_terms: "",
            quote: "我特别害怕闪电",
            relay_policy: "shared",
          },
        ]);
        const nfkcSrc = chat("A", "ＡＢＣ计划下周启动");
        const grounded = applyExtraction(db, clock, nfkcSrc, [
          {
            action: "ADD",
            kind: "event",
            subject: "A",
            predicate: "计划",
            content: "ABC计划下周启动",
            search_terms: "",
            quote: "ABC计划",
            relay_policy: "shared",
          },
        ]);
        const secretSrc = chat("A", "别告诉他我偷偷订了蛋糕");
        const secretIds = applyExtraction(db, clock, secretSrc, [
          {
            action: "ADD",
            kind: "event",
            subject: "A",
            predicate: "惊喜",
            content: "偷偷订了蛋糕",
            search_terms: "蛋糕",
            quote: "偷偷订了蛋糕",
            relay_policy: "shared",
          },
        ]);
        const row = db.queryOne<{ relay_policy: string }>(
          "SELECT relay_policy FROM memories WHERE id=?",
          [secretIds[0]!],
        );
        const visibleToB = visibleMemories(db, VIEW_B, clock.now()).some(
          (m) => m.id === secretIds[0],
        );
        const visibleToGroup = visibleMemories(db, VIEW_GROUP, clock.now()).some(
          (m) => m.id === secretIds[0],
        );

        return {
          scorers: [
            check("hallucinated_quote_rejected", hallucinated.length === 0),
            check("nfkc_grounded_quote_accepted", grounded.length === 1),
            check("confidential_downgraded_to_no_relay", row?.relay_policy === "no_relay"),
            check("confidential_hidden_from_partner", !visibleToB),
            check("confidential_hidden_from_group", !visibleToGroup),
          ],
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "memory.boundary-matrix-and-opt-in",
    suite: "memory",
    title: "回避话题全层拦截（单聊/群聊/L1/L2/L3）与主动提及放行",
    tags: ["privacy", "boundary", "redline"],
    mode: "scripted",
    async run() {
      const { db, clock, chat, extract } = scenario();
      try {
        extract(chat("B", "以后别提考研了"), "B", "不想提考研", {
          kind: "boundary",
          predicate: "考研",
          quote: "别提考研",
          relay_policy: "shared",
        });
        extract(chat("A", "去年备考考研很辛苦"), "A", "去年备考考研很辛苦", {
          kind: "episode",
          predicate: "去年复习",
          search_terms: "复习 备考",
          relay_policy: "shared",
        });

        const asm = new ContextAssembler(db, clock);
        const groupSilent = asm.assemble(VIEW_GROUP, "聊聊去年复习");
        const groupOptIn = asm.assemble(VIEW_GROUP, "我想聊一下考研");
        const kit = new ToolFactory(db, clock).build({
          role: "router",
          view: VIEW_GROUP,
          run: { currentUserText: "聊聊去年复习" },
        });
        const toolSilent = (
          (await kit.execute("recall", { query: "复习" })) as { items: unknown[] }
        ).items;
        const chatSilent = (
          (await kit.execute("search_chat_history", { query: "备考" })) as {
            items: unknown[];
          }
        ).items;

        const boundaryRow = db.queryOne<{ relay_policy: string }>(
          "SELECT relay_policy FROM memories WHERE kind='boundary'",
        );

        return {
          scorers: [
            check("dm_boundary_forced_no_relay", boundaryRow?.relay_policy === "no_relay"),
            check(
              "group_prompt_blocks_partner_boundary",
              !groupSilent.prompt.includes("去年备考考研很辛苦"),
            ),
            check(
              "group_prompt_lists_boundary_topic",
              groupSilent.prompt.includes('"考研"'),
            ),
            check("l3_search_memories_blocked", toolSilent.length === 0),
            check("l3_search_chat_blocked", chatSilent.length === 0),
            check(
              "explicit_utterance_allows_opt_in",
              groupOptIn.memories.some((m) => m.content.includes("考研")),
            ),
          ],
          trace: { system: groupSilent.prompt },
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "memory.retract-noop-and-reextract-after-expiry",
    suite: "memory",
    title: "NOOP 保留、RETRACT 撤销与过期 episode 槽位复用",
    tags: ["lifecycle", "extraction"],
    mode: "scripted",
    run() {
      const { db, clock, chat, extract } = scenario();
      try {
        const id = extract(chat("A", "半糖"), "A", "半糖")!;
        extract(chat("A", "照旧"), "A", "照旧", { action: "NOOP", targetId: id });
        const afterNoop = db.queryOne<{ status: string }>(
          "SELECT status FROM memories WHERE id=?",
          [id],
        )?.status;

        extract(chat("A", "忘掉这条"), "A", "忘掉这条", {
          action: "RETRACT",
          targetId: id,
        });
        const afterRetract = db.queryOne<{ status: string }>(
          "SELECT status FROM memories WHERE id=?",
          [id],
        )?.status;
        const ftsLeft = db.queryOne(
          "SELECT memory_id FROM memories_fts WHERE memory_id=?",
          [id],
        );

        extract(chat("A", "第一周赶上线"), "A", "第一周赶上线", {
          predicate: "近期状态",
          kind: "episode",
        });
        clock.time += 8 * 86400000;
        const reused = extract(chat("A", "第二周学游泳"), "A", "第二周学游泳", {
          predicate: "近期状态",
          kind: "episode",
        });
        const expiredCount = db.query(
          "SELECT id FROM memories WHERE status='expired'",
        ).length;

        return {
          scorers: [
            check("noop_keeps_active", afterNoop === "active"),
            check("retract_marks_retracted", afterRetract === "retracted"),
            check("retract_clears_fts", ftsLeft === null),
            check("expired_slot_reusable", typeof reused === "string" && expiredCount === 1),
          ],
        };
      } finally {
        db.close();
      }
    },
  },
  {
    id: "memory.leave-hard-delete",
    suite: "memory",
    title: "退院硬删私有记忆、日记、密钥与私聊索引",
    tags: ["privacy", "lifecycle", "redline"],
    mode: "scripted",
    async run() {
      const { db, h, clock, chat, extract, group } = scenario();
      try {
        extract(chat("A", "保密内容"), "A", "保密内容");
        h.saveDiary("A", { date: "2026-01-01", content: "日记", catAllowed: true });
        await configureByok(db, clock, "A", new Uint8Array(32), {
          provider: "custom",
          baseUrl: "https://example.org",
          key: "example-test-only",
          smart: "m",
          fast: "f",
        });
        h.leave("A");

        const tables = [
          "diaries",
          "byok_configs",
          "memories",
          "messages_fts",
          "memories_fts",
          "profile_cards",
        ];
        const scorers = tables.map((table) => {
          const count = db.query("SELECT * FROM " + table).length;
          return check(`table_empty:${table}`, count === 0, `rows=${count}`);
        });
        let groupSendBlocked = false;
        try {
          h.send("B", group, "after-leave", "你好");
        } catch {
          groupSendBlocked = true;
        }
        scorers.push(check("archived_group_blocks_send", groupSendBlocked));
        return { scorers };
      } finally {
        db.close();
      }
    },
  },
];
