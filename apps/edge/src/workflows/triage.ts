import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { Env, JobParams } from "../env";
export class TriageWorkflow extends WorkflowEntrypoint<Env, JobParams> {
  async run(
    { payload, instanceId }: WorkflowEvent<JobParams>,
    step: WorkflowStep,
  ) {
    const actor = this.env.HOUSEHOLDS.get(
      this.env.HOUSEHOLDS.idFromString(payload.objectId),
    );
    await step.do("claim", () => actor.claimTriage(instanceId));
    await step.do("triage", () => actor.triage(instanceId));
  }
}
