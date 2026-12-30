// ゲームのセーブデータから進み具合を読む（読むだけで、書き込みは一切しない）
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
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
  const b = await readFile(savFile), base = b.readUInt32LE(0);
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

/* SiglusEngine の read.sav：場面ごとの文章数と既読数 */
const SIGLUS_KEY = Buffer.from('8be55dc3a1e030440085c074095f5e33c05b8be55dc38b450c85c075148b55ec83c220526a00e8f528010083c40889450c8b45e46a006a005053ff1534b143008b451085c074058b4dec89088a45f084c07578a1e03044008b7de88b750c85c075448b1dd0b0430085ff763781ff000004006a0076438b45f88d55fc5268000004005650ff152cb143006a05ffd3a1e030440081ef0000040081c60000040085c074c58b5df853e8f4fbffff8b450c83c4045f5e5b8be55dc38b55f88d4dfc51575652ff152cb14300ebd88b45e883c020506a00e8472801008b7de88945f48bf0a1e030440083c40885c075568b1dd0b0430085ff764981ff000004006a0076', 'hex');
export function decodeSiglus(b) {
  const count = b.readUInt32LE(12), d = Buffer.from(b.subarray(16));
  for (let i = 0; i < d.length; i++) d[i] ^= SIGLUS_KEY[i & 255];
  const size = d.readUInt32LE(4), out = Buffer.alloc(size);
  if (d.readUInt32LE(0) !== d.length) return null; // 知らない形式
  for (let p = 8, o = 0; o < size;) {
    const flags = d[p++];
    for (let k = 0; k < 8 && o < size; k++) {
      if ((flags >> k) & 1) { out[o++] = d[p++]; continue; }
      const v = d.readUInt16LE(p), back = v >> 4; p += 2;
      if (!back || back > o) return null;
      for (let n = (v & 15) + 2; n > 0 && o < size; n--, o++) out[o] = out[o - back];
    }
  }
  const scenes = [];
  for (let i = 0, p = 0; i < count; i++) {
    const n = out.readUInt32LE(p), name = out.toString('utf16le', p + 4, p + 4 + 2 * n), at = p + 8 + 2 * n, total = out.readUInt32LE(at - 4);
    let read = 0; for (let k = 0; k < total; k++) if (out[at + k]) read++;
    scenes.push({ name, read, total }); p = at + total;
  }
  return scenes;
}
export function siglusProgress(all, routes) {
  const scenes = all.filter((s) => s.total && !/^_|^99|テスト|デバッグ|サンプル|予備|macro/i.test(s.name));
  const rate = (list) => { const t = list.reduce((n, s) => n + s.total, 0); return t ? (list.reduce((n, s) => n + s.read, 0) / t) * 100 : null; };
  const r = { percent: rate(scenes), routes: {}, done: [], started: [] };
  for (const [name, c] of routes) {
    if (!c.scenes) continue;
    const list = scenes.filter((s) => new RegExp(c.scenes).test(s.name)), pct = rate(list);
    if (pct === null) continue;
    r.routes[name] = pct;
    // 選択肢で読めない文章が残るので、9割か、エンディングを読んだらクリアとみなす
    if (pct >= 90 || list.some((s) => /エンディング|エピローグ/.test(s.name) && s.read / s.total > 0.5)) r.done.push(name);
    else if (pct > 1) r.started.push(name);
  }
  return r;
}

/* NeXAS：Save/Script.dat の台本ごとの既読印と、Script.pac の一覧（名前と大きさだけ） */
export function nexasRead(b) {
  const out = new Map();
  for (let p = 4; p + 72 <= b.length;) {
    const total = b.readUInt32LE(p + 64), end = p + 72 + 4 * total;
    if (end > b.length) return null; // 知らない形式
    let read = 0; for (let i = 0; i < total; i++) if (b.readUInt32LE(p + 68 + 4 * i)) read++;
    out.set(sjis(b.subarray(p, p + 64)), total ? read / total : 0);
    p = end;
  }
  return out;
}
const sjis = (b) => { const n = b.indexOf(0); return new TextDecoder('shift_jis').decode(n < 0 ? b : b.subarray(0, n)).replace(/\.bin$/i, ''); };
export async function nexasList(file) {
  const f = await open(file);
  const at = async (pos, n) => { const b = Buffer.alloc(n); await f.read(b, 0, n, pos); return b; };
  try {
    const { size } = await f.stat(), count = (await at(4, 4)).readUInt32LE(0), n = (await at(size - 4, 4)).readUInt32LE(0);
    if ((await at(0, 3)).toString('latin1') !== 'PAC' || count > 20000 || n > 5e6 || n + 16 > size) return new Map();
    const d = await at(size - 4 - n, n); let p = 0;
    const bit = () => { if (p >= n * 8) throw new Error('unsupported'); const v = ((d[p >> 3] ^ 255) >> (7 - (p & 7))) & 1; p++; return v; };
    const tree = (deep = 0) => { if (deep > 64) throw new Error('unsupported'); if (bit()) return [tree(deep + 1), tree(deep + 1)]; let v = 0; for (let i = 0; i < 8; i++) v = v * 2 + bit(); return v; };
    const root = tree(), raw = Buffer.alloc(count * 76);
    for (let i = 0; i < raw.length; i++) { let x = root; while (Array.isArray(x)) x = x[bit()]; raw[i] = x; }
    return new Map(Array.from({ length: count }, (_, i) => [sjis(raw.subarray(i * 76, i * 76 + 64)), raw.readUInt32LE(i * 76 + 68)]));
  } finally { await f.close(); }
}
export function nexasProgress(read, sizes, routes) {
  const story = [...sizes].filter(([n]) => !/^(System|Effect|EventMode|ReplayMode|Staffroll|Update)$/i.test(n));
  const rate = (list) => { const t = list.reduce((a, [, s]) => a + s, 0); return t ? (list.reduce((a, [n, s]) => a + s * (read.get(n) ?? 0), 0) / t) * 100 : null; };
  const r = { percent: rate(story), routes: {}, done: [], started: [] };
  for (const [name, c] of routes) {
    if (!c.last) continue;
    const pct = rate(story.filter(([n]) => new RegExp(c.scripts).test(n)));
    if (pct !== null) r.routes[name] = pct;
    if ((read.get(c.last) ?? 0) >= 0.9) r.done.push(name); // 最後の台本を読み終えたらクリア
    else if (pct > 0) r.started.push(name);
  }
  return r;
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

const text = async (f) => { const b = await readFile(f).catch(() => null); if (!b) return ''; try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return new TextDecoder('shift_jis').decode(b); } };
const documents = () => { const h = homedir(); return [join(h, 'Documents'), join(h, 'OneDrive', 'ドキュメント'), join(h, 'OneDrive', 'Documents')]; };
const expand = (p) => {
  const rest = p.replace(/^%\w+%[\\/]*/, '').split(/[\\/]+/);
  return /^%APPDATA%/i.test(p) ? [join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), ...rest)] : documents().map((d) => join(d, ...rest));
};
// ゲームのフォルダにセーブが無いときは、ゲーム自身の設定に書かれた保存先を見る
export async function saveDirs(dir, rule = {}) {
  const dirs = ['savedata', 'SAVEDATA', 'save'].map((s) => join(dir, s));
  const reg = (await text(join(dir, 'reg.ini'))).match(/#REGNAME\s*=\s*"([^"]+)"/)?.[1];
  if (reg) dirs.push(...expand(`%DOCUMENTS%/${reg}/savedata`));
  const bat = (await text(join(dir, 'セーブデータフォルダを開く.bat'))).match(/"(%APPDATA%[^"]+)"/i)?.[1];
  if (bat) dirs.push(...expand(bat));
  for (const d of rule.dirs ?? []) dirs.push(...expand(d));
  return dirs;
}

async function saveFiles(dir, rule) {
  for (const d of await saveDirs(dir, rule)) {
    let names; try { names = await readdir(d); } catch { continue; }
    const files = [];
    for (const n of names) { const s = await stat(join(d, n)).catch(() => null); if (s?.isFile()) files.push({ name: n, path: join(d, n), mtime: s.mtimeMs }); }
    if (files.length) return files;
  }
  return [];
}

// 返り値: { savedAt, percent, playSeconds, done: [ルート名の一部], started: [...], complete }
export async function readProgress(dir, rule = {}, since = null) {
  const files = (await saveFiles(dir, rule)).filter((f) => /\.(ksd|kdt|dat|sav|sd|svd|npf)$/i.test(f.name) && !/^crc\.dat$/i.test(f.name));
  if (!files.length) return null;
  const savedAt = new Date(Math.max(...files.map((f) => f.mtime))).toISOString();
  if (savedAt === since) return null;
  const r = { savedAt, percent: null, playSeconds: null, routes: {}, stage: null, done: [], started: [], complete: false };
  const find = (re) => files.find((f) => re.test(f.name))?.path;
  const routes = Object.entries(rule.routes ?? {});
  const stage = (names) => { if (rule.common && names.length && names.every((n) => new RegExp(rule.common).test(n))) r.stage = '共通ルート'; };

  const ksd = find(/su\.ksd$/i), artemis = find(/^saveg\.dat$/i), reallive = find(/^read\.sav$/i), nexas = find(/^script\.dat$/i);
  if (ksd) {
    const flags = ksdPairs(decodeKsd(await readFile(ksd)));
    for (const [name, c] of routes) {
      if (c.done && truthy(flags.get(c.done))) r.done.push(name);
      else if (c.started && truthy(flags.get(c.started))) r.started.push(name);
    }
    stage([...new Set([...flags.keys()].map((k) => k.match(/^(\w+)\.(?:txt|ks)\*/)?.[1]).filter(Boolean))]);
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
      stage(read);
      for (const [name, c] of routes) {
        if (c.done && truthy(t.get('vari').get(c.done))) r.done.push(name);
        if (c.started && read.some((k) => k.startsWith(c.started))) r.started.push(name);
      }
      const ms = t.get('playtime');
      if (typeof ms === 'number' && ms > 0 && ms < 3.6e10) r.playSeconds = Math.round(ms / 1000);
    }
  } else if (reallive) {
    const siglus = !(await stat(join(dir, 'SEEN.TXT')).catch(() => null));
    if (!siglus) r.percent = await readRealLive(dir, reallive).catch(() => null);
    else { let scenes = null; try { scenes = decodeSiglus(await readFile(reallive)); } catch { /* 知らない形式 */ } if (scenes) Object.assign(r, siglusProgress(scenes, routes)); }
  } else if (nexas) {
    const read = nexasRead(await readFile(nexas)), sizes = await nexasList(join(dir, 'Script.pac')).catch(() => new Map());
    if (read && sizes.size) Object.assign(r, nexasProgress(read, sizes, routes));
  }
  return r;
}
