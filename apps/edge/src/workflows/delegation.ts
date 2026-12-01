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
    const report = payload.needsSupplement
      ? (
          await step.waitForEvent<{ content: string }>("user-supplement", {
            type: "user-supplement",
            timeout: "24 hours",
          })
        ).payload
      : payload.report;
    await step.do("publish", () =>
      actor.submitWorkflowReport(payload.runId, report),
    );
  }
}
