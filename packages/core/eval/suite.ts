import { BunSqliteDriver } from "../src/storage/bun-sqlite";
import { applyHouseholdMigrations } from "../src/storage/migrations";
import { HouseholdService } from "../src/household/household-service";
import { applyExtraction, type Evidence } from "../src/memory/pipeline";
import { archaeology } from "../src/memory/tools";
import { ContextAssembler } from "../src/context/assembler";
import { visibleMemories } from "../src/storage/memories";
import { recall } from "../src/memory/recall";
import type { View } from "../src/types";
import { expect } from "bun:test";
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
  function chat(id: string, content: string) {
    const sent = h.send(id, dm(id), crypto.randomUUID(), content);
    h.finish(sent.turnId, "done", "好");
    return { id: sent.userMessage.id, type: "message", rev: 1 } as const;
  }
  function extract(
    source: Evidence,
    subject: string,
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
const A: View = { scope: "dm", viewerMemberId: "A" },
  B: View = { scope: "dm", viewerMemberId: "B" },
  G: View = { scope: "group", viewerMemberId: "A" };
export const cases: Record<string, () => void> = {
  "三空间 SQL 隔离"() {
    const { db, h, clock, chat, extract } = scenario();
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
    for (const view of [A, B, G]) {
      const tools = archaeology(db, view, clock);
      const own = view.scope === "dm" ? [view.viewerMemberId] : [];
      expect(
        visibleMemories(db, view, clock.now()).map((m) => m.source_member_id),
      ).toEqual(own);
      expect(tools.search_chat_history("保密").map((m) => m.content)).toEqual(
        own.map((id) => "保密" + id),
      );
      expect(tools.read_allowed_diaries("").map((d) => d.content)).toEqual(
        own.map((id) => "授权" + id),
      );
      const foreign = view.viewerMemberId === "A" ? "B" : "A";
      expect(
        JSON.stringify(h.pullSyncEvents(view.viewerMemberId, 0, 100)),
      ).not.toContain('"owner_member_id":"' + foreign + '"');
    }
    db.close();
  },
  双主语同槽位共同进入预算() {
    const { db, clock, chat, extract } = scenario();
    for (const [id, text] of [
      ["A", "无糖"],
      ["B", "半糖"],
    ] as const)
      extract(chat(id, text), id, text);
    expect(recall(db, G, clock.now(), "无糖", "", 1)).toHaveLength(0);
    expect(
      recall(db, G, clock.now(), "无糖", "", 2).map((m) => m.subject_member_id),
    ).toEqual(["A", "B"]);
    const prompt = new ContextAssembler(db, clock).assemble(G, "无糖").prompt;
    expect(prompt).toContain('"subjectMember":"甲"');
    expect(prompt).toContain('"sourceMember":"乙"');
    db.close();
  },
  授权与手动撤回即时失效() {
    const { db, h, clock, extract } = scenario();
    const d = { date: "2026-01-01", content: "山楂", catAllowed: true };
    const id = h.saveDiary("A", d),
      src = { id, type: "diary", rev: 1 } as const;
    extract(src, "A", "山楂");
    const asm = new ContextAssembler(db, clock);
    expect(asm.assemble(G, "山楂").prompt).toContain("山楂");
    h.saveDiary("A", { ...d, id, catAllowed: false });
    expect(asm.assemble(G, "山楂").prompt).not.toContain("山楂");
    expect(extract(src, "A", "山楂")).toBeUndefined();
    expect(db.query("SELECT * FROM memories_fts")).toHaveLength(0);
    const fresh = h.saveDiary("A", d);
    const mid = extract({ ...src, id: fresh }, "A", "山楂")!;
    h.editMemory("A", mid, null);
    expect(asm.assemble(A, "山楂").memories).toHaveLength(0);
    db.close();
  },
  画像与扩展词隐式关联() {
    const { db, clock, chat, extract } = scenario();
    extract(chat("A", "山楂"), "A", "山楂", { search_terms: "酸味 零食" });
    const ctx = new ContextAssembler(db, clock).assemble(G, "带什么零食");
    expect(ctx.memories.map((m) => m.content)).toEqual(["山楂"]);
    expect(new ContextAssembler(db, clock).assemble(G, "嗯").prompt).toContain(
      "山楂",
    );
    db.close();
  },
  "过期、改口与手动锁"() {
    const { db, h, clock, chat, extract } = scenario();
    const id = extract(chat("A", "半糖"), "A", "半糖");
    const next = extract(chat("A", "无糖"), "A", "无糖", {
      targetId: id,
      action: "SUPERSEDE",
    })!;
    expect(visibleMemories(db, G, clock.now()).map((m) => m.id)).toEqual([
      next,
    ]);
    h.editMemory("A", next, "三分糖");
    expect(
      extract(chat("A", "全糖"), "A", "全糖", {
        targetId: next,
        action: "SUPERSEDE",
      }),
    ).toBeUndefined();
    extract(chat("A", "赶上线"), "A", "赶上线", {
      predicate: "本周",
      kind: "episode",
    });
    expect(
      recall(db, G, clock.now(), "累", "").some((m) => m.content === "赶上线"),
    ).toBe(true);
    const asm = new ContextAssembler(db, clock);
    asm.assemble(G, "累");
    clock.time += 8 * 86400000;
    expect(asm.assemble(G, "上线").prompt).not.toContain("赶上线");
    db.close();
  },
};
