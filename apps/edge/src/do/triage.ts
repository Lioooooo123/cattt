import {
  applyTriage,
  batchEvents,
  type Clock,
  type SqlDriver,
  type createModelGateway,
} from "@cattt/core";

export async function runTriage(
  db: SqlDriver,
  clock: Clock,
  gateway: ReturnType<typeof createModelGateway>,
  batchId: string,
) {
  const events = batchEvents(db, batchId).filter(
    (e) => e.status === "processing",
  );
  if (events.length) {
    const model = gateway.model({
      slot: "fast",
      purpose: "memory",
      thinking: "off",
      maxOutputTokens: 1024,
    });
    const result = await model(
      [
        {
          role: "system",
          content:
            "研判伴侣动作，只根据结构化事件，尽量忽略，避免透露隐私。输出 JSON 数组，每项含 eventId、decision(ignore/speak/ticket)、reason。speak 附 draft；ticket 附 ticketSpec:{content}。",
        },
        {
          role: "user",
          content: JSON.stringify(
            events.map((e) => ({
              eventId: e.id,
              action: JSON.parse(e.payload_json),
            })),
          ),
        },
      ],
      { signal: new AbortController().signal, delta: () => {} },
    );
    return applyTriage(db, clock, batchId, result.text);
  }
  return [];
}
