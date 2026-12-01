import type { BehaviorParams } from "./behavior";
export type YardIntent = {
  action: "sleep" | "drink" | "watch" | "explore";
  since: number;
};
export function advanceYardIntent(
  prior: YardIntent,
  input: {
    now: number;
    hour: number;
    rain: boolean;
    water: boolean;
    behavior: BehaviorParams;
  },
): YardIntent {
  const { now, hour, rain, water, behavior } = input;
  const elapsed = now - prior.since;
  if (elapsed < 0) return prior;
  let action: YardIntent["action"];
  if (
    water &&
    elapsed >= behavior.drinkDelay[0] * 1000 &&
    prior.action !== "drink"
  )
    action = "drink";
  else if (elapsed < 60000 * behavior.idleScale) return prior;
  else if (hour < 6 || hour >= 22) action = "sleep";
  else if (rain || behavior.comesToDoor) action = "watch";
  else action = "explore";
  return action === prior.action ? prior : { action, since: now };
}
