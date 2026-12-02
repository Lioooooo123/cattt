import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { Env, JobParams } from "../env";
import type { Supplement, WorkerOutcome } from "@cattt/core";
export class DelegationWorkflow extends WorkflowEntrypoint<Env, JobParams> {
  async run({ payload }: WorkflowEvent<JobParams>, step: WorkflowStep) {
    const actor = this.env.HOUSEHOLDS.get(
      this.env.HOUSEHOLDS.idFromString(payload.objectId),
    );
    try {
      const mode = await step.do("classify", () =>
        actor.workflowMode(payload.runId),
      );
      if (mode === "closed") return;
      if (!payload.report && !payload.needsSupplement && mode === "worker") {
        let supplement: Supplement | undefined;
        for (let n = 1; ; n++) {
          const outcome = await step.do<WorkerOutcome>(
            "round-" + n,
            async (): Promise<WorkerOutcome> =>
              await actor.workerRound(payload.runId, n, supplement),
          );
          if (outcome.kind === "cancelled") return;
          if (outcome.kind === "failed") throw Error("托付未完成");
          if (outcome.kind === "done") {
            await step.do("publish", () =>
              actor.submitWorkflowReport(payload.runId, {
                content: outcome.content,
                refs: outcome.refs,
              }),
            );
            return;
          }
          supplement = undefined;
          if (outcome.kind === "needs_supplement") {
            const active = await step.do("waiting-" + n, () =>
              actor.waiting(
                payload.runId,
                true,
                outcome.content,
                outcome.followup,
                n,
              ),
            );
            if (!active) return;
            for (let attempt = 0; ; attempt++) {
              const name =
                "supplement-" + n + (attempt ? "-stale-" + attempt : "");
              const event = await step.waitForEvent<
                Supplement & { round: number }
              >(name, { type: "user-supplement", timeout: "24 hours" });
              if (event.payload.round !== n) continue;
              supplement = event.payload;
              break;
            }
            await step.do("resume-" + n, () =>
              actor.waiting(payload.runId, false, undefined, undefined, n),
            );
          }
        }
      }
      const initial =
        payload.report ??
        (payload.needsSupplement
          ? null
          : await step.do("generate", async () => {
              const r = await actor.generateReport(payload.runId);
              return r
                ? {
                    content: r.content,
                    diaryDate: r.diaryDate,
                    needsSupplement: r.needsSupplement,
                  }
                : null;
            }));
      let report = initial;
      if (
        payload.needsSupplement ||
        (initial && "needsSupplement" in initial && initial.needsSupplement)
      ) {
        await step.do("waiting", () =>
          actor.waiting(payload.runId, true, initial?.content),
        );
        const event = await step.waitForEvent<{ content: string }>(
          "user-supplement",
          { type: "user-supplement", timeout: "24 hours" },
        );
        await step.do("resume", () => actor.waiting(payload.runId, false));
        report = payload.needsSupplement
          ? event.payload
          : await step.do("regenerate", async () => {
              const r = await actor.generateReport(
                payload.runId,
                undefined,
                event.payload.content,
              );
              return r
                ? {
                    content: r.content,
                    diaryDate: r.diaryDate,
                    needsSupplement: r.needsSupplement,
                  }
                : null;
            });
      }
      if (!report || ("needsSupplement" in report && report.needsSupplement))
        throw Error("托付信息不足");
      const content = report.content;
      await step.do("publish", () =>
        actor.submitWorkflowReport(payload.runId, { content }),
      );
    } catch (error) {
      await step.do("close", () => actor.finishWorkflowFailure(payload.runId));
      throw error;
    }
  }
}
