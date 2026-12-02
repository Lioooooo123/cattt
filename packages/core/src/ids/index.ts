export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: Date.now };

// Workers 在一次请求内冻结 Date.now()，同一请求写入的用户消息与团子回合会拿到同一毫秒。
// 按 RFC 9562 方法一，同一毫秒内用 12 位 rand_a 作递增计数，客户端按 (created_at, id) 排序时仍保持写入顺序。
// 状态按 Clock 实例隔离（测试里的固定时钟互不干扰）；时钟回拨时沿用上次时间戳，计数用尽时把时间戳推进 1ms。
const states = new WeakMap<Clock, { lastTime: number; counter: number }>();

export function uuidv7(clock: Clock = systemClock) {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let state = states.get(clock);
  if (!state) states.set(clock, (state = { lastTime: -1, counter: 0 }));
  let time = clock.now();
  if (time <= state.lastTime) {
    time = state.lastTime;
    if (state.counter < 0xfff) state.counter++;
    else {
      time++;
      state.counter = bytes[6]! & 0x03;
    }
  } else state.counter = bytes[6]! & 0x03; // 新毫秒从小随机值起步，留足同毫秒递增空间
  const counter = state.counter;
  state.lastTime = time;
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
