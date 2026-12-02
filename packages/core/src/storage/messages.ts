import type { SqlDriver } from "./driver";
import { uuidv7, type Clock } from "../ids";
import { indexed } from "../memory/tokenizer";
import { appendEvent } from "../sync";
export type Message = {
  id: string;
  conversation_id: string;
  sender_kind: "member" | "cat" | "system";
  sender_member_id: string | null;
  content: string;
  status: string;
  reply_to_id: string | null;
  created_at: number;
};
export function insertMessage(
  db: SqlDriver,
  clock: Clock,
  c: { id: string; owner_member_id: string | null },
  sender: string | null,
  content: string,
  status: string,
  op: string | null,
  reply: string | null,
) {
  const id = uuidv7(clock),
    now = clock.now();
  db.exec(
    "INSERT INTO messages(id,conversation_id,sender_kind,sender_member_id,status,content,visible_len,client_op_id,reply_to_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    [
      id,
      c.id,
      sender ? "member" : "cat",
      sender,
      status,
      content,
      content.length,
      op,
      reply,
      now,
      now,
    ],
  );
  if (status === "done")
    db.exec("INSERT INTO messages_fts VALUES(?,?,?)", [
      id,
      c.id,
      indexed(content),
    ]);
  appendEvent(db, now, "message", id, c.owner_member_id);
  return db.queryOne<Message>("SELECT * FROM messages WHERE id=?", [id])!;
}
