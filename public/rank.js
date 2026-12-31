// 点数の集計。画面に依存しないので node からもテストできる
export const median = (v) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);

// 点数の高い順に並べて順位を付ける。同点は同じ順位で、次はその人数分だけ飛ばす（1位、1位、3位）
export function rank(items, score = (x) => x.score) {
  const list = items.filter((x) => score(x) !== null && score(x) !== undefined).sort((a, b) => score(b) - score(a) || (a.title ?? a.name).localeCompare(b.title ?? b.name, 'ja'));
  let no = 0;
  return list.map((x, i) => { if (!i || score(list[i - 1]) !== score(x)) no = i + 1; return { ...x, rank: no }; });
}

// ブランドごとの中央値。同じ中央値なら本数の多い方を上に並べる
export function byBrand(games) {
  const m = new Map();
  for (const g of games) if (g.score !== null && g.brand) m.set(g.brand, [...(m.get(g.brand) ?? []), g]);
  const rows = [...m].map(([name, list]) => { const v = list.map((g) => g.score); return { name, games: rank(list), count: list.length, median: median(v), mean: mean(v) }; });
  return rank(rows, (b) => b.median).sort((a, b) => a.rank - b.rank || b.count - a.count);
}

// 0〜9、10〜19、…、90〜100 の10段階
export function histogram(scores) {
  const bins = Array(10).fill(0);
  for (const s of scores) bins[Math.min(9, Math.floor(s / 10))]++;
  return bins;
}

// その点を付けると何位で、前後はどの作品か
export function place(games, id, score) {
  const rest = rank(games.filter((g) => g.id !== id));
  return { rank: rest.filter((g) => g.score > score).length + 1, total: rest.length + 1, above: rest.filter((g) => g.score > score).pop() ?? null, same: rest.filter((g) => g.score === score), below: rest.find((g) => g.score < score) ?? null };
}
