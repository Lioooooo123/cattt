export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: Date.now };

// Workers 在一次请求内冻结 Date.now()，同一请求写入的用户消息与团子回合会拿到同一毫秒。
// 按 RFC 9562 方法一，同一毫秒内用 12 位 rand_a 作递增计数，客户端按 (created_at, id) 排序时仍保持写入顺序。
let lastTime = -1;
let counter = 0;

export function uuidv7(clock: Clock = systemClock) {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let time = clock.now();
  if (time === lastTime && counter < 0xfff) counter++;
  else counter = bytes[6]! & 0x03; // 新毫秒从小随机值起步，留足同毫秒递增空间
  lastTime = time;
  bytes[6] = 0x70 | (counter >> 8);
  bytes[7] = counter & 0xff;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[8] = 0x80 | (bytes[8]! & 63);
  const hex = Array.from(bytes, (v) => v.toString(16).padStart(2, "0")).join(
    "",
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}
