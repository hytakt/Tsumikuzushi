import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { InputError } from './db.mjs';

const VN_FIELDS = 'title, alttitle, titles.lang, titles.title, titles.latin, titles.main, aliases, image.url, image.sexual, released, length_minutes, developers.name, developers.original';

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
      released: v.released ?? null, length_minutes: v.length_minutes ?? null,
      names: [v.title, v.alttitle, ...(v.titles ?? []).flatMap((t) => [t.title, t.latin]), ...(v.aliases ?? [])].filter(Boolean),
      image: v.image?.url ?? null, nsfw: (v.image?.sexual ?? 0) >= 0.5,
    };
  };
  const checkId = (id) => { if (!/^v\d+$/.test(id)) throw new InputError('VNDBのIDが正しくありません'); return id; };

  return {
    async search(q) {
      const id = q.trim().match(/(?:^|vndb\.org\/)(v\d+)$/)?.[1];
      const filters = id ? ['id', '=', id] : ['search', '=', q.trim()];
      const r = await post('/vn', { filters, fields: VN_FIELDS, results: 15, ...(id ? {} : { sort: 'searchrank' }) });
      return r.results.map(toGame);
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
