import type { SqlDriver } from "../storage/driver";
import type { Clock } from "../ids";
import type { View, Memory } from "../types";
import { profileCard } from "../memory/profile-cards";
import { effectiveBoundaries, recall } from "../memory/recall";
import { archaeology } from "../memory/tools";
export class ContextAssembler {
  constructor(
    private db: SqlDriver,
    private clock: Clock,
  ) {}
  assemble(view: View, current: string, previousCatQuestion = "") {
    const now = this.clock.now(),
      profile = profileCard(this.db, view, now);
    const topics = effectiveBoundaries(this.db, view, now);
    const names = new Map(
      this.db
        .query<{ id: string; nickname: string }>(
          "SELECT id,nickname FROM members",
        )
        .map((m) => [m.id, m.nickname]),
    );
    function render(rows: Memory[]) {
      const sections = new Map<string | null, string[]>();
      for (const m of rows) {
        const section = sections.get(m.subject_member_id) ?? [];
        section.push(
          JSON.stringify({
            subjectMember: names.get(m.subject_member_id ?? "") ?? "你们俩",
            subjectMemberId: m.subject_member_id,
            predicate: m.predicate,
            content: m.content,
            sourceMember: names.get(m.source_member_id),
            sourceMemberId: m.source_member_id,
            relayNote: m.relay_policy,
          }),
        );
        sections.set(m.subject_member_id, section);
      }
      return [...sections]
        .map(
          ([id, lines]) =>
            "### 关于 " +
            JSON.stringify(id ? names.get(id) : "你们俩") +
            "\n" +
            lines.join("\n"),
        )
        .join("\n");
    }
    const memories = recall(
      this.db,
      view,
      now,
      current + " " + previousCatQuestion,
      current,
      10,
      2400,
      render,
    );
    return {
      prompt: [
        "## 当前日期",
        new Date(now).toISOString().slice(0, 10),
        "## 画像",
        profile,
        "## 回避话题",
        JSON.stringify(topics),
        "## 相关记忆",
        render(memories),
        "跨人转述须署名来源；区分事实主语与讲述者；未调用工具不得声称已设提醒或查日程，仅在成员明确要求时创建事项。",
      ].join("\n"),
      memories,
      tools: archaeology(this.db, view, this.clock, current),
    };
  }
}
