// ゲームのセーブデータから進み具合を読む（読むだけで、書き込みは一切しない）
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';

/* 吉里吉里の .ksd */
export function decodeKsd(b) {
  if (b[0] === 0xfe && b[1] === 0xfe) {
    if (b[2] === 2) return inflateSync(b.subarray(21)).toString('utf16le');
    const d = Buffer.from(b.subarray(5));
    for (let i = 0; i + 1 < d.length; i += 2) {
      let c = d.readUInt16LE(i);
      if (b[2] === 1) c = ((c & 0xaaaa) >> 1) | ((c & 0x5555) << 1);
      else if (c >= 0x20) c ^= ((c & 0xfe) << 8) ^ 1;
      d.writeUInt16LE(c & 0xffff, i);
    }
    return d.toString('utf16le');
  }
  return b.toString('utf16le').replace(/^\ufeff/, '');
}
const ksdPairs = (t) => new Map([...t.matchAll(/"([^"\n]+)" => (?:int |string )?"?([^",\r\n]*)/g)].map((m) => [m[1], m[2]]));
const truthy = (v) => v !== undefined && v !== null && !['', '0', 'void', 0, false].includes(v);

/* Artemis の saveg.dat（zlib + Lua の値を並べた形式） */
export function decodeArtemis(b) {
  if (b.toString('latin1', 0, 3) !== 'BOW') return null;
  const d = inflateSync(b.subarray(12));
  const root = Buffer.from([1, 0, 0, 0, 1, 0, 0, 0, 5, 0, 0, 0]);
  const parse = (start, width) => {
    const seen = new Map(); let p = start;
    const value = () => {
      const fresh = d.readUInt32LE(p), id = d.readUInt32LE(p + 4); p += 8;
      if (!fresh) return seen.get(id) ?? null;
      const type = d.readUInt32LE(p); p += 4;
      let x;
      if (type === 1) { x = d.readUInt32LE(p) !== 0; p += 4; }
      else if (type === 3) { x = d.readDoubleLE(p); p += 8; }
      else if (type === 4) { const n = d.readUInt32LE(p); p += width; x = d.toString('utf8', p, p + n); p += n; }
      else if (type === 5) {
        x = new Map(); seen.set(id, x);
        if (d.readUInt32LE(p)) throw new Error('unsupported'); p += 4; value();
        for (let k = value(); k !== null; k = value()) x.set(k, value());
      } else throw new Error('unsupported');
      seen.set(id, x); return x;
    };
    return value();
  };
  for (let o = d.indexOf(root); o >= 0; o = d.indexOf(root, o + 1))
    for (const width of [4, 8]) { try { const t = parse(o, width); if (t instanceof Map && t.get('vari') instanceof Map) return t; } catch { /* 別の表 */ } }
  return null;
}

/* RealLive：SEEN.TXT の全文章数と read.sav の既読印 */
async function readRealLive(dir, savFile) {
  const b = await readFile(savFile), base = b.readUInt32LE(0) + 8;
  const f = await open(join(dir, 'SEEN.TXT'));
  try {
    const { size } = await f.stat(), head = Buffer.alloc(80000);
    await f.read(head, 0, 80000, 0);
    let p = base + 40000, read = 0, total = 0;
    for (let i = 0; i < 10000; i++) {
      const bytes = b.readUInt32LE(base + 4 * i), at = head.readUInt32LE(8 * i), len = head.readUInt32LE(8 * i + 4);
      if (!bytes) continue;
      if (!len || at + 16 > size || p + bytes > b.length) return null;
      const h = Buffer.alloc(4); await f.read(h, 0, 4, at + 12);
      const n = h.readUInt32LE(0);
      if (bytes !== Math.ceil(n / 8)) return null; // 想定と違う版なら数字を出さない
      for (let k = 0; k < n; k++) read += (b[p + (k >> 3)] >> (k & 7)) & 1;
      total += n; p += bytes;
    }
    return total ? (read / total) * 100 : null;
  } finally { await f.close(); }
}

/* XP3 のファイル一覧（名前と大きさだけ。中身は取り出さない） */
async function xp3List(file) {
  const f = await open(file);
  const at = async (pos, n) => { const b = Buffer.alloc(n); await f.read(b, 0, n, pos); return b; };
  try {
    let pos = Number((await at(11, 8)).readBigUInt64LE(0)), flag;
    while ((flag = (await at(pos, 1))[0]) & 0x80) pos = Number((await at(pos + 9, 8)).readBigUInt64LE(0));
    const n = Number((await at(pos + 1, 8)).readBigUInt64LE(0));
    if (n > 50e6) return [];
    const d = (flag & 7) === 1 ? inflateSync(await at(pos + 17, n)) : await at(pos + 9, n), out = [];
    for (let p = 0; p + 12 <= d.length;) {
      const len = Number(d.readBigUInt64LE(p + 4)), end = p + 12 + len;
      if (d.toString('latin1', p, p + 4) === 'File') for (let q = p + 12; q + 12 <= end;) {
        const m = Number(d.readBigUInt64LE(q + 4));
        if (d.toString('latin1', q, q + 4) === 'info') { const x = q + 12; out.push({ name: d.toString('utf16le', x + 22, x + 22 + 2 * d.readUInt16LE(x + 20)), size: Number(d.readBigUInt64LE(x + 4)) }); }
        q += 12 + m;
      }
      p = end;
    }
    return out;
  } finally { await f.close(); }
}

/* 旧式の吉里吉里：読んだページ数と台本の大きさから割合を見積もる */
export function pagesProgress(flags, files, pattern) {
  const re = new RegExp(pattern), pages = new Map();
  for (const k of flags.keys()) { const m = k.match(/^trail_(.+)_page\d+$/); if (m) pages.set(m[1], (pages.get(m[1]) ?? 0) + 1); }
  const scripts = files.map((f) => ({ name: f.name.match(re)?.[1], size: f.size })).filter((s) => s.name);
  const touched = scripts.filter((s) => pages.has(s.name)), total = scripts.reduce((n, s) => n + s.size, 0);
  if (!total) return { percent: null, script: () => 0 };
  // 最後に開いた台本は途中かもしれないので、それ以外から1ページの大きさを測る
  const full = touched.slice(0, -1);
  const perPage = full.length ? full.reduce((n, s) => n + s.size, 0) / full.reduce((n, s) => n + pages.get(s.name), 0) : 85;
  const part = (s) => Math.min(1, ((pages.get(s.name) ?? 0) * perPage) / s.size);
  return { percent: (scripts.reduce((n, s) => n + part(s) * s.size, 0) / total) * 100, script: (name) => { const s = scripts.find((x) => x.name === name); return s ? part(s) : 0; } };
}

async function saveFiles(dir) {
  for (const sub of ['savedata', 'SAVEDATA', 'save']) {
    const d = join(dir, sub);
    let names; try { names = await readdir(d); } catch { continue; }
    const files = [];
    for (const n of names) { const s = await stat(join(d, n)).catch(() => null); if (s?.isFile()) files.push({ name: n, path: join(d, n), mtime: s.mtimeMs }); }
    if (files.length) return files;
  }
  return [];
}

// 返り値: { savedAt, percent, playSeconds, done: [ルート名の一部], started: [...], complete }
export async function readProgress(dir, rule = {}, since = null) {
  const files = (await saveFiles(dir)).filter((f) => /\.(ksd|kdt|dat|sav|sd)$/i.test(f.name) && !/^crc\.dat$/i.test(f.name));
  if (!files.length) return null;
  const savedAt = new Date(Math.max(...files.map((f) => f.mtime))).toISOString();
  if (savedAt === since) return null;
  const r = { savedAt, percent: null, playSeconds: null, done: [], started: [], complete: false };
  const find = (re) => files.find((f) => re.test(f.name))?.path;
  const routes = Object.entries(rule.routes ?? {});

  const ksd = find(/su\.ksd$/i), artemis = find(/^saveg\.dat$/i), reallive = find(/^read\.sav$/i);
  if (ksd) {
    const flags = ksdPairs(decodeKsd(await readFile(ksd)));
    for (const [name, c] of routes) if (c.done && truthy(flags.get(c.done))) r.done.push(name);
    r.complete = Boolean(rule.complete) && truthy(flags.get(rule.complete));
    if (rule.scripts) {
      const p = pagesProgress(flags, await xp3List(join(dir, 'data.xp3')).catch(() => []), rule.scripts);
      r.percent = p.percent;
      for (const [name, c] of routes) if (c.script) { const n = p.script(c.script); if (n > 0.9) r.done.push(name); else if (n > 0) r.started.push(name); }
    }
  } else if (artemis) {
    const t = decodeArtemis(await readFile(artemis));
    if (t) {
      const read = t.get('aread') instanceof Map ? [...t.get('aread').keys()].map(String) : [];
      for (const [name, c] of routes) {
        if (c.done && truthy(t.get('vari').get(c.done))) r.done.push(name);
        if (c.started && read.some((k) => k.startsWith(c.started))) r.started.push(name);
      }
      const ms = t.get('playtime');
      if (typeof ms === 'number' && ms > 0 && ms < 3.6e10) r.playSeconds = Math.round(ms / 1000);
    }
  } else if (reallive) r.percent = await readRealLive(dir, reallive).catch(() => null);
  return r;
}
