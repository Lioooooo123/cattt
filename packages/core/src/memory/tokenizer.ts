const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const stop = new Set("的 了 是 和 我 你 他 一下 可以 知道 什么".split(" "));
export function tokens(text: string) {
  const normalized = text.normalize("NFKC").toLowerCase();
  const words = new Set<string>();
  for (const part of segmenter.segment(normalized))
    if (part.isWordLike && !stop.has(part.segment)) words.add(part.segment);
  for (const run of normalized.matchAll(/\p{Script=Han}+/gu)) {
    const chars = Array.from(run[0]);
    for (let i = 1; i < chars.length; i++) {
      const pair = chars[i - 1]! + chars[i]!;
      if (!stop.has(pair)) words.add(pair);
    }
  }
  return [...words];
}
export function indexed(text: string) {
  return tokens(text).join(" ");
}
export function ftsQuery(text: string) {
  return tokens(text)
    .slice(0, 96)
    .map((s) => '"' + s.replaceAll('"', '""') + '"')
    .join(" OR ");
}
