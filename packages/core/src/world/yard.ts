import type { BehaviorParams } from "./behavior";
export const sceneVersion = 4;
export const destinationIds = [
  "house",
  "tree",
  "bed",
  "grass",
  "pond",
  "fence",
] as const;
type Location = (typeof destinationIds)[number];
type Legacy = {
  action: "sleep" | "drink" | "watch" | "explore";
  since: number;
};
type Weather = "sunny" | "cloudy" | "rain";
export type YardAction =
  | { type: "pour_water" | "pet" }
  | { type: "set_weather"; weather: Weather }
  | { type: "invite_seat"; location: Location; memberId: string };
export type YardIntent = Legacy & {
  location: Location;
  activity: "sit" | "rest" | "watch" | "drink" | "happy";
  mood: "happy" | "calm";
  waterLevel: number;
  companionSeat: { memberId: string; since: number } | null;
  weather: Weather;
};
export function advanceYardIntent(
  previous: Legacy | YardIntent,
  input: {
    now: number;
    hour: number;
    rain: boolean;
    water: boolean;
    behavior: BehaviorParams;
    interaction?: YardAction;
  },
): YardIntent {
  const { now, behavior, interaction } = input;
  const prior: YardIntent =
    "location" in previous
      ? previous
      : {
          ...previous,
          location: "house",
          activity: "watch",
          mood: "calm",
          waterLevel: 0,
          companionSeat: null,
          weather: input.rain ? "rain" : "sunny",
        };
  if (interaction) {
    const next = { ...prior, since: now };
    switch (interaction.type) {
      case "invite_seat":
        return {
          ...next,
          location: interaction.location,
          activity: "sit",
          companionSeat: { memberId: interaction.memberId, since: now },
        };
      case "pet":
        return { ...next, mood: "happy", activity: "happy" };
      case "set_weather":
        return { ...next, weather: interaction.weather };
      case "pour_water":
        return { ...next, waterLevel: 1 };
    }
  }
  const elapsed = now - prior.since;
  if (
    (input.water || prior.waterLevel > 0) &&
    elapsed >= behavior.drinkDelay[0] * 1000
  )
    return {
      ...prior,
      action: "drink",
      activity: "drink",
      location: "pond",
      since: now,
      waterLevel: Math.max(0, prior.waterLevel - 0.5),
      companionSeat: null,
    };
  const interval = 60000 * behavior.idleScale;
  if (elapsed < interval) return prior;
  const sleep = input.hour < 6 || input.hour >= 22;
  const location = sleep
    ? "bed"
    : prior.weather === "rain"
      ? "house"
      : destinationIds[
          (destinationIds.indexOf(prior.location) +
            Math.floor(elapsed / interval)) %
            6
        ]!;
  return {
    ...prior,
    location,
    action: sleep ? "sleep" : "explore",
    activity: sleep ? "rest" : "watch",
    mood: "calm",
    companionSeat: null,
    since: now,
  };
}
