// 「次にやる」の計算。通信はせず、VNDBから取っておいた情報だけを使う
import { normalize } from './detect.mjs';

const TAG_JA = {
  'Drama': 'ドラマ', 'Comedy': 'コメディ', 'Mystery': 'ミステリー', 'Romance': '恋愛', 'Fantasy': 'ファンタジー', 'Science Fiction': 'SF', 'Horror': 'ホラー', 'Thriller': 'サスペンス', 'Action': 'アクション', 'Slice of Life': '日常',
  'School Life Comedy': '学園コメディ', 'High School': '学園もの', 'Time Travel': 'タイムトラベル', 'Time Loop': 'ループもの', 'Past Trauma': '過去の傷', 'Utsuge': '鬱ゲー', 'Nakige': '泣きゲー', 'Superpowers': '異能', 'Magic': '魔法', 'Post Apocalypse': '終末もの',
  'Philosophy': '哲学的', 'Friendship': '友情', 'Coming-of-Age Drama': '成長物語', 'Tragedy': '悲劇', 'Detective Work': '推理', 'War': '戦争', 'Crime': '犯罪もの', 'Robots': 'ロボット', 'Artificial Intelligence': 'AI', 'Tournament': '勝負もの', 'Summer': '夏', 'Winter': '冬', 'Rural Setting': '田舎',
  'True End': 'TRUEあり', 'Kinetic Novel': '一本道', 'Protagonist with Voice Acting': '主人公ボイスあり', 'Unlockable Routes': '解放ルートあり', 'Sudden Tragedy': '急展開', 'Parallel Worlds': '並行世界', 'Family Drama': '家族ドラマ', 'Music': '音楽', 'Art': '芸術',
};
// 未成年を性的に描くことを示すタグが付いた作品は、手持ち以外からは勧めない
const EXCLUDE = /\bloli|\bshota|child|underage|prepubescent/i;

export const slimMeta = (v) => ({
  id: v.id, rating: v.rating ?? null, votes: v.votecount ?? 0, length: v.length_minutes ?? null, released: v.released ?? null,
  devs: (v.developers ?? []).map((d) => ({ id: d.id, name: d.original || d.name })),
  tags: (v.tags ?? []).filter((t) => t.spoiler === 0 && t.category !== 'ero' && t.rating >= 1).map((t) => ({ id: t.id, name: t.name, w: t.rating })),
  relations: (v.relations ?? []).filter((r) => r.relation_official).map((r) => ({ id: r.id, kind: r.relation })),
  flagged: (v.tags ?? []).some((t) => EXCLUDE.test(t.name)),
});

// どのくらい気に入っているか。点数があれば点数、無ければ遊んだ量から控えめに推定
export function affection(g) {
  if (g.score !== null) return Math.max(-1, Math.min(1, (g.score - 60) / 30));
  if (g.status === 'complete') return 0.6;
  const h = g.total_seconds / 3600;
  return g.status === 'playing' ? 0.4 : h >= 10 ? 0.3 : 0;
}

// ありふれたタグほど軽くする
export function weights(metas) {
  const n = metas.length, df = new Map();
  for (const m of metas) for (const t of m.tags) df.set(t.id, (df.get(t.id) ?? 0) + 1);
  return (id) => Math.log(1 + (n + 1) / (1 + (df.get(id) ?? 0)));
}
export function similarity(a, b, idf) {
  const vec = (m) => new Map(m.tags.map((t) => [t.id, t.w * idf(t.id)])), x = vec(a), y = vec(b);
  let dot = 0; for (const [k, v] of x) dot += v * (y.get(k) ?? 0);
  const len = (m) => Math.sqrt([...m.values()].reduce((s, v) => s + v * v, 0));
  return dot ? dot / (len(x) * len(y)) : 0;
}

function taste(meta, liked, idf) {
  let best = null, sum = 0, total = 0;
  for (const l of liked) {
    if (l.meta.id === meta.id) continue;
    const s = similarity(meta, l.meta, idf); sum += s * l.love; total += Math.abs(l.love);
    if (l.love > 0 && (!best || s * l.love > best.value)) best = { value: s * l.love, s, game: l.game };
  }
  return { score: total ? (0.5 * sum) / total + 0.5 * (best?.value ?? 0) : 0, best };
}
const commonTags = (a, b) => { const ids = new Map(b.tags.map((t) => [t.id, t.w])); return a.tags.filter((t) => ids.has(t.id) && TAG_JA[t.name]).sort((x, y) => y.w * ids.get(y.id) - x.w * ids.get(x.id)).slice(0, 2).map((t) => TAG_JA[t.name]); };
const quality = (m) => (m.rating === null ? 0.3 : Math.max(0, Math.min(1, (m.rating - 60) / 25)) * Math.min(1, 0.5 + m.votes / 200));
export const lengthClass = (min) => (!min ? null : min < 900 ? 'short' : min < 2400 ? 'medium' : 'long');

export function recommend({ games, metas, candidates = [], hidden = new Set(), now = Date.now() }) {
  const meta = new Map(metas.map((m) => [m.id, m])), all = [...metas, ...candidates], idf = weights(all);
  const byVn = new Map(games.filter((g) => g.vndb_id).map((g) => [g.vndb_id, g]));
  const liked = games.filter((g) => meta.has(g.vndb_id)).map((game) => ({ game, meta: meta.get(game.vndb_id), love: affection(game) })).filter((l) => l.love);
  const likedDevs = new Map(); for (const l of liked) if (l.love > 0) for (const d of l.meta.devs) if (!likedDevs.has(d.id) || l.love > likedDevs.get(d.id).love) likedDevs.set(d.id, l);

  const judge = (m, self) => {
    const reasons = []; let score = 0;
    const t = taste(m, liked, idf); score += 0.9 * t.score;
    const q = quality(m); score += 0.35 * q;
    const prequel = m.relations.filter((r) => r.kind === 'preq').map((r) => byVn.get(r.id)).filter(Boolean);
    const unfinished = prequel.find((g) => g.status !== 'complete'), finished = prequel.find((g) => g.status === 'complete');
    if (unfinished) { score -= 0.5; reasons.push(`先に『${unfinished.title}』を終えるのがよさそうです`); }
    else if (finished) { score += 0.3; reasons.push(`クリア済みの『${finished.title}』の続編`); }
    if (t.best && t.best.s > 0.25) { const c = commonTags(m, meta.get(t.best.game.vndb_id)); reasons.push(`『${t.best.game.title}』と傾向が近い${c.length ? `（${c.join('・')}）` : ''}`); }
    const dev = m.devs.find((d) => likedDevs.has(d.id) && likedDevs.get(d.id).game !== self && !prequel.includes(likedDevs.get(d.id).game));
    if (dev) { score += 0.08; reasons.push(`『${likedDevs.get(dev.id).game.title}』と同じ${dev.name}`); }
    if (m.rating !== null && m.votes >= 50 && m.rating >= 78) reasons.push(`VNDBの評価 ${(m.rating / 10).toFixed(1)}`);
    return { score, reasons, blocked: Boolean(unfinished) };
  };

  const owned = games.filter((g) => ['backlog', 'paused'].includes(g.status) && !hidden.has(`g:${g.id}`)).map((g) => {
    const m = meta.get(g.vndb_id);
    const r = m ? judge(m, g) : { score: 0.1, reasons: [], blocked: false };
    const pct = g.progress?.percent ?? null, done = g.routes.filter((x) => x.status === 'done').length;
    if (done && done < g.routes.length) { r.score += 0.2; r.reasons.unshift(`残り${g.routes.length - done}ルート`); }
    else if (pct !== null && pct >= 50) { r.score += 0.2; r.reasons.unshift(`既読 ${Math.floor(pct)}%。もう少しです`); }
    else if (pct !== null && pct >= 10) { r.score += 0.1; r.reasons.unshift(`既読 ${Math.floor(pct)}%まで進んでいます`); }
    if (g.last_played && now - new Date(g.last_played) > 365 * 86400000) r.reasons.push('1年以上触っていません');
    if (g.purchased_on && now - new Date(g.purchased_on) > 730 * 86400000) { r.score += 0.05; r.reasons.push('2年以上積んでいます'); }
    const length = m?.length ?? g.length_minutes;
    return { key: `g:${g.id}`, id: g.id, title: g.title, length, size: lengthClass(length), ...r };
  }).sort((a, b) => b.score - a.score);

  // 持っているかどうかは、IDのほかに題名でも確かめる（VNDBに無い手入力の作品のため）
  const titles = new Set(games.map((g) => normalize(g.title)));
  const fresh = candidates.filter((c) => !byVn.has(c.id) && !hidden.has(`v:${c.id}`) && !c.flagged && !titles.has(normalize(c.title)))
    .map((c) => ({ key: `v:${c.id}`, vndb_id: c.id, title: c.title, brand: c.brand, image: c.image, nsfw: c.nsfw, released: c.released, length: c.length, size: lengthClass(c.length), ...judge(c, null) }))
    .sort((a, b) => b.score - a.score).slice(0, 24);
  return { owned, fresh };
}

// 手持ち以外の候補を探すための検索条件
export function seedQueries(games, metas) {
  const idf = weights(metas), meta = new Map(metas.map((m) => [m.id, m])), tags = new Map(), devs = new Map(), related = new Set();
  for (const g of games) {
    const m = meta.get(g.vndb_id), love = m ? affection(g) : 0; if (!love) continue;
    for (const t of m.tags) tags.set(t.id, (tags.get(t.id) ?? 0) + love * t.w * idf(t.id));
    if (love > 0) { for (const d of m.devs) devs.set(d.id, (devs.get(d.id) ?? 0) + love); if (g.status === 'complete') for (const r of m.relations) if (['seq', 'fan', 'side'].includes(r.kind)) related.add(r.id); }
  }
  const top = (map, n) => [...map].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
  return { tags: top(tags, 6), devs: top(devs, 5), related: [...related].slice(0, 30) };
}
