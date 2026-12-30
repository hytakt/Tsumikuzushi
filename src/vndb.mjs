import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { InputError } from './db.mjs';

const VN_FIELDS = 'title, alttitle, titles.lang, titles.title, titles.latin, titles.main, aliases, votecount, image.url, image.sexual, released, length_minutes, developers.name, developers.original';

const anyOf = (list) => (list.length === 1 ? list[0] : ['or', ...list]);

// メインキャラをルートの仮候補にする。女性がいる作品では男性を外す
export function routeCandidates(chars) {
  const main = chars.filter((c) => c.role === 'primary');
  const women = main.some((c) => c.sex === 'f');
  return main.filter((c) => !(women && c.sex === 'm')).map(({ name, spoiler }) => ({ name, spoiler }));
}

export function createVndb({ endpoint = process.env.VNDB_ENDPOINT ?? 'https://api.vndb.org/kana', fetch: f = fetch } = {}) {
  async function post(path, body) {
    let res;
    try {
      res = await f(`${endpoint}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    } catch { throw Object.assign(new InputError('VNDBに接続できませんでした。ネットワークを確認してください'), { status: 502 }); }
    if (res.status === 429) throw Object.assign(new InputError('VNDBの利用制限に達しました。数分待ってからもう一度試してください'), { status: 502 });
    if (!res.ok) throw Object.assign(new InputError(`VNDBがエラーを返しました（${res.status}）`), { status: 502 });
    return res.json();
  }

  const toGame = (v) => {
    const ja = v.titles?.find((t) => t.lang === 'ja' && t.main) ?? v.titles?.find((t) => t.lang === 'ja');
    return {
      vndb_id: v.id, title: ja?.title ?? v.alttitle ?? v.title,
      brand: (v.developers ?? []).map((d) => d.original || d.name).join(' / '),
      released: v.released ?? null, length_minutes: v.length_minutes ?? null, votes: v.votecount ?? 0,
      names: [v.title, v.alttitle, ...(v.titles ?? []).flatMap((t) => [t.title, t.latin]), ...(v.aliases ?? [])].filter(Boolean),
      image: v.image?.url ?? null, nsfw: (v.image?.sexual ?? 0) >= 0.5,
    };
  };
  const META = 'rating, votecount, length_minutes, released, developers.id, developers.name, developers.original, tags.id, tags.name, tags.rating, tags.spoiler, tags.category, relations.id, relations.relation, relations.relation_official';
  const checkId = (id) => { if (!/^v\d+$/.test(id)) throw new InputError('VNDBのIDが正しくありません'); return id; };

  return {
    async search(q) {
      const id = q.trim().match(/(?:^|vndb\.org\/)(v\d+)$/)?.[1];
      const filters = id ? ['id', '=', id] : ['search', '=', q.trim()];
      const r = await post('/vn', { filters, fields: VN_FIELDS, results: 15, ...(id ? {} : { sort: 'searchrank' }) });
      return r.results.map(toGame);
    },
    async cards(ids) {
      const r = await post('/vn', { filters: anyOf(ids.map((id) => ['id', '=', checkId(id)])), fields: VN_FIELDS, results: 100 });
      return r.results.map(toGame);
    },
    // 遊んだことのある作品を選ぶための一覧。よく知られた順
    async browse({ dev, page = 1 }) {
      if (dev && !/^p\d+$/.test(dev)) throw new InputError('ブランドのIDが正しくありません');
      const filters = ['and', ['olang', '=', 'ja'], ['votecount', '>=', dev ? 5 : 300], ...(dev ? [['developer', '=', ['id', '=', dev]]] : [])];
      const r = await post('/vn', { filters, fields: VN_FIELDS, sort: 'votecount', reverse: true, results: 60, page: Math.max(1, Math.min(20, page)) });
      return { items: r.results.map(toGame), more: Boolean(r.more) };
    },
    // SteamのアプリIDから作品を引く
    async bySteam(appids) {
      const r = await post('/release', { filters: anyOf(appids.map((id) => ['extlink', '=', ['steam', Number(id)]])), fields: 'extlinks.name, extlinks.id, vns.id', results: 100 });
      const map = new Map();
      for (const x of r.results) for (const l of x.extlinks ?? []) if (l.name === 'steam' && x.vns?.length === 1) map.set(String(l.id), x.vns[0].id);
      return map;
    },
    async details(ids) {
      const r = await post('/vn', { filters: anyOf(ids.map((id) => ['id', '=', checkId(id)])), fields: META, results: 100 });
      return r.results;
    },
    discoverQueries({ tags, devs, related }) {
      const today = new Date().toISOString().slice(0, 10);
      const base = [['olang', '=', 'ja'], ['platform', '=', 'win'], ['released', '<=', today]];
      const pairs = tags.flatMap((a, i) => tags.slice(i + 1).map((b) => [a, b])).slice(0, 5);
      return [
        ...pairs.map(([a, b]) => ({ filters: ['and', ['tag', '=', [a, 0, 1.5]], ['tag', '=', [b, 0, 1.5]], ['votecount', '>=', 100], ...base], sort: 'rating', reverse: true, results: 25 })),
        ...(devs.length ? [{ filters: ['and', anyOf(devs.map((d) => ['developer', '=', ['id', '=', d]])), ['votecount', '>=', 30], ...base], sort: 'rating', reverse: true, results: 40 }] : []),
        ...(related.length ? [{ filters: ['and', anyOf(related.map((id) => ['id', '=', id])), ...base], results: 30 }] : []),
      ];
    },
    async discover(query) {
      const r = await post('/vn', { ...query, fields: `${META}, title, alttitle, titles.lang, titles.title, titles.main, image.url, image.sexual` });
      return r.results.map((v) => { const g = toGame(v); return { ...v, card: { title: g.title, brand: g.brand, image: g.image, nsfw: g.nsfw } }; });
    },
    async vn(id) {
      const r = await post('/vn', { filters: ['id', '=', checkId(id)], fields: VN_FIELDS });
      if (!r.results[0]) throw new InputError('VNDBに作品が見つかりません');
      return toGame(r.results[0]);
    },
    async characters(id) {
      checkId(id);
      const r = await post('/character', { filters: ['vn', '=', ['id', '=', id]], fields: 'name, original, sex, vns.id, vns.role, vns.spoiler', results: 100 });
      const order = { primary: 0, main: 1, side: 2, appears: 3 };
      return r.results.map((c) => {
        const links = c.vns.filter((v) => v.id === id);
        const role = links.map((v) => v.role).sort((a, b) => order[a] - order[b])[0] ?? 'appears';
        return { name: (c.original || c.name).replace(/\s+/g, ' '), role, sex: c.sex?.[0] ?? null, spoiler: links.length > 0 && Math.min(...links.map((v) => v.spoiler)) > 0 };
      }).sort((a, b) => order[a.role] - order[b.role]);
    },
    async saveCover(id, url, dir) {
      const u = new URL(url);
      if (u.protocol !== 'https:' || !/(^|\.)vndb\.org$/.test(u.hostname)) return null;
      const res = await f(u, { signal: AbortSignal.timeout(15000) });
      const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[res.headers.get('content-type')?.split(';')[0]];
      if (!res.ok || !ext) return null;
      await mkdir(dir, { recursive: true });
      const file = `${checkId(id)}.${ext}`;
      await writeFile(join(dir, file), Buffer.from(await res.arrayBuffer()));
      return file;
    },
  };
}
