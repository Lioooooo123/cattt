import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { Env, JobParams } from "../env";
export class ExtractMemoryWorkflow extends WorkflowEntrypoint<Env, JobParams> {
  async run({ payload }: WorkflowEvent<JobParams>, step: WorkflowStep) {
    const actor = this.env.HOUSEHOLDS.get(
      this.env.HOUSEHOLDS.idFromString(payload.objectId),
    );
    for (const id of [...(payload.sources ?? []), ...(payload.sourceIds ?? [])])
      await step.do(
        "extract-" + (typeof id === "string" ? id : id.id + "-" + id.rev),
        async () => {
          await actor.extractSource(id);
        },
      );
    await step.do("profiles", () => actor.refreshProfiles());
  }
}
