import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { Env, JobParams } from "../env";
export class DelegationWorkflow extends WorkflowEntrypoint<Env, JobParams> {
  async run({ payload }: WorkflowEvent<JobParams>, step: WorkflowStep) {
    const actor = this.env.HOUSEHOLDS.get(
      this.env.HOUSEHOLDS.idFromString(payload.objectId),
    );
    try {
      const initial =
        payload.report ??
        (payload.needsSupplement
          ? null
          : await step.do("generate", () =>
              actor.generateReport(payload.runId),
            ));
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
          : await step.do("regenerate", () =>
              actor.generateReport(
                payload.runId,
                undefined,
                event.payload.content,
              ),
            );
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
