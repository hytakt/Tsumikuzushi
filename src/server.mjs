import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError, openStore } from './db.mjs';
import { yearStats } from './stats.mjs';
import { createVndb } from './vndb.mjs';
import { createScanner } from './scanner.mjs';
import { createResearch } from './research.mjs';
import { createWatcher } from './watcher.mjs';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const CSP = "default-src 'self'; img-src 'self' https://*.vndb.org data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";
const SETTINGS = { spoiler_guard: true, blur_nsfw: true, auto_scan: true, read_saves: true };

// 画面は起動時に読み込む。更新しても、動いている本体と画面の版がずれないようにするため
const assets = () => new Map(readdirSync(PUBLIC).map((f) => [f, readFileSync(join(PUBLIC, f))]));
function buildId() {
  const h = createHash('sha256');
  for (const d of [PUBLIC, fileURLToPath(new URL('./', import.meta.url)), fileURLToPath(new URL('../scripts/', import.meta.url)), fileURLToPath(new URL('../presets/', import.meta.url))])
    for (const f of readdirSync(d).sort()) h.update(f).update(readFileSync(join(d, f)));
  return h.digest('hex').slice(0, 12);
}

const isLoopback = (addr) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr);
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

async function readJson(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 50e6) throw new InputError('データが大きすぎます'); chunks.push(c); }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new InputError('JSONを読み取れません'); }
}

// 表紙が取れなくても登録は成功させる
export const coverSaver = (store, vndb, dataDir) => async (id, vn) => {
  if (!vn.image) return;
  try { const file = await vndb.saveCover(vn.vndb_id, vn.image, join(dataDir, 'covers')); if (file) store.setCover(id, file); } catch { /* 表紙なし */ }
};

export function createApp({ store, watcher, scanner, vndb, dataDir, research = createResearch({ store }), lan = false, port = 0, build = '', dev = false }) {
  const files = assets();
  const covers = join(dataDir, 'covers');
  let key = store.setting('lan_key');
  if (!key) store.setSetting('lan_key', key = randomBytes(12).toString('base64url'));

  const lanUrls = () => !lan ? [] : Object.values(networkInterfaces()).flat()
    .filter((n) => n.family === 'IPv4' && !n.internal).map((n) => `http://${n.address}:${port}/?key=${key}`);
  const settings = () => Object.fromEntries(Object.entries(SETTINGS).map(([k, d]) => [k, store.setting(k, d)]));

  const routes = [
    ['GET', '/api/state', ({ local }) => ({ build, lan_mode: lan, games: store.games(), running: store.running(), settings: settings(), watcher: watcher.state(), scan: scanner.status(), queue: store.plans().filter((p) => p.kind === 'queue').map(({ id, title }) => ({ id, title })), lan: local ? lanUrls() : [], now: new Date().toISOString() })],
    ['PATCH', '/api/settings', ({ body }) => { for (const k of Object.keys(SETTINGS)) if (k in body) store.setSetting(k, Boolean(body[k])); }],
    ['POST', '/api/games', ({ body }) => ({ id: store.createGame(body) })],
    ['POST', '/api/games/:id/link', ({ id, body }) => scanner.link(id, body.vndb_id)],
    ['GET', '/api/games/:id/research', ({ id }) => research.state(id)],
    ['POST', '/api/games/:id/research', ({ id, body }) => { research.start(id, body.edition); }],
    ['PUT', '/api/games/:id/routes', ({ id, body }) => { scanner.useRoutes(id, body); research.clear(id); }],
    ['POST', '/api/played', ({ body }) => scanner.addPlayed(body.ids ?? [], body.status)],
    ['GET', '/api/brands', () => scanner.brands()],
    ['GET', '/api/vndb/browse', ({ query }) => scanner.browse({ dev: query.get('dev') || undefined, page: Number(query.get('page')) || 1 })],
    ['POST', '/api/games/bulk', ({ body }) => store.bulkStatus(body.ids ?? [], body.status)],
    ['POST', '/api/games/confirm-routes', ({ body }) => store.confirmRoutes(body.ids ?? [])],
    ['GET', '/api/next', () => scanner.recommendations()],
    ['POST', '/api/next/refresh', () => { scanner.refreshRecommend(true); }],
    ['PUT', '/api/plans', ({ body }) => store.setPlan(body)],
    ['PUT', '/api/plans/order', ({ body }) => store.orderPlans(body.keys ?? [])],
    ['GET', '/api/found', () => scanner.list()],
    ['POST', '/api/scan', () => { scanner.run(); }],
    ['POST', '/api/found/:id/accept', ({ id, body }) => (body.vndb_id ? scanner.accept(id, body.vndb_id, body.status) : scanner.acceptAsIs(id))],
    ['POST', '/api/found/:id/lookup', ({ id }) => scanner.lookup(id)],
    ['POST', '/api/found/:id/ignore', ({ id }) => scanner.ignore(id)],
    ['PATCH', '/api/games/:id', ({ id, body }) => store.updateGame(id, body)],
    ['DELETE', '/api/games/:id', ({ id }) => store.deleteGame(id)],
    ['POST', '/api/games/:id/routes', ({ id, body }) => ({ id: store.createRoute(id, body) })],
    ['PUT', '/api/games/:id/route-order', ({ id, body }) => store.orderRoutes(id, body.ids ?? [])],
    ['PATCH', '/api/routes/:id', ({ id, body }) => store.updateRoute(id, body)],
    ['DELETE', '/api/routes/:id', ({ id }) => store.deleteRoute(id)],
    ['GET', '/api/games/:id/writing', ({ id }) => store.writing(id)],
    ['POST', '/api/games/:id/memos', ({ id, body }) => ({ id: store.addMemo(id, body) })],
    ['PATCH', '/api/memos/:id', ({ id, body }) => store.updateMemo(id, body)],
    ['DELETE', '/api/memos/:id', ({ id }) => store.deleteMemo(id)],
    ['PUT', '/api/games/:id/article', ({ id, body }) => store.saveArticle(id, body)],
    ['GET', '/api/games/:id/sessions', ({ id }) => store.sessions(id)],
    ['POST', '/api/games/:id/sessions', ({ id, body }) => ({ id: store.addSession(id, body) })],
    ['POST', '/api/games/:id/timer', ({ id, body }) => ({ id: store.startSession(id, 'timer', body.route_id) })],
    ['POST', '/api/sessions/:id/stop', ({ id }) => ({ saved: store.stopSession(id) })],
    ['PATCH', '/api/sessions/:id', ({ id, body }) => store.updateSession(id, body)],
    ['DELETE', '/api/sessions/:id', ({ id }) => store.deleteSession(id)],
    ['GET', '/api/stats', ({ query }) => yearStats(store, Number(query.get('year')) || new Date().getFullYear())],
    ['GET', '/api/processes', () => ({ state: watcher.state(), items: watcher.candidates() })],
    ['GET', '/api/vndb/search', ({ query }) => { const q = query.get('q')?.trim(); if (!q) throw new InputError('作品名を入力してください'); return vndb.search(q); }],
    ['GET', '/api/vndb/characters', ({ query }) => vndb.characters(query.get('id') ?? '')],
    ['POST', '/api/vndb/import', async ({ body }) => {
      const dup = store.get('SELECT id FROM games WHERE vndb_id = ?', body.vndb_id ?? '');
      if (dup) throw new InputError('この作品はすでに登録されています');
      const vn = await vndb.vn(body.vndb_id ?? '');
      const id = store.createGame({ ...body, title: vn.title, brand: vn.brand, released: vn.released, length_minutes: vn.length_minutes }, { vndb_id: vn.vndb_id, cover_nsfw: vn.nsfw ? 1 : 0 });
      await coverSaver(store, vndb, dataDir)(id, vn);
      return { id };
    }],
    ['GET', '/api/export', () => store.exportAll()],
    ['POST', '/api/import', ({ body }) => store.importAll(body, join(dataDir, `before-import-${Date.now()}.sqlite`))],
  ].map(([method, path, fn]) => ({ method, fn, re: new RegExp(`^${path.replace(':id', '(\\d+)')}$`) }));

  const send = (res, status, body, type = 'application/json; charset=utf-8', extra = {}) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': CSP, ...extra });
    res.end(body);
  };
  const json = (res, status, data) => send(res, status, JSON.stringify(data ?? { ok: true }));

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const local = isLoopback(req.socket.remoteAddress);
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    // 他サイトからこのPCのアプリを操作されないよう、Host名を限定する
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host) && !(lan && /^\d+\.\d+\.\d+\.\d+$/.test(host))) return send(res, 403, 'forbidden', 'text/plain');
    if (!local) {
      const given = url.searchParams.get('key');
      if (given && same(given, key)) return send(res, 302, '', 'text/plain', { Location: '/', 'Set-Cookie': `key=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
      const cookie = req.headers.cookie?.match(/(?:^|;\s*)key=([^;]+)/)?.[1] ?? '';
      if (!same(cookie, key)) return send(res, 403, 'PCの設定画面に出ているスマホ用URLから開いてください', 'text/plain; charset=utf-8');
    }

    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.headers['x-app'] !== 'tsumikuzushi') return json(res, 403, { error: 'forbidden' });
      for (const r of routes) {
        const m = r.method === req.method && url.pathname.match(r.re);
        if (!m) continue;
        const body = req.method === 'GET' ? {} : await readJson(req);
        return json(res, 200, await r.fn({ id: Number(m[1]), body, query: url.searchParams, local }));
      }
      return json(res, 404, { error: 'not found' });
    }
    if (req.method !== 'GET') return send(res, 405, '', 'text/plain');
    const cover = url.pathname.startsWith('/covers/');
    const file = url.pathname === '/' ? 'index.html' : basename(url.pathname);
    try { return send(res, 200, cover || dev ? await readFile(join(cover ? covers : PUBLIC, file)) : files.get(file) ?? await Promise.reject(new Error('not found')), TYPES[extname(file)] ?? 'application/octet-stream'); }
    catch { return send(res, 404, 'not found', 'text/plain'); }
  }

  return createServer((req, res) => handle(req, res).catch((e) => {
    if (!(e instanceof InputError)) console.error(e);
    json(res, e.status ?? (e instanceof InputError ? 400 : 500), { error: e instanceof InputError ? e.message : 'サーバーでエラーが起きました' });
  }));
}

// すでに動いているのがこのアプリの別の版なら終了させる。true なら起動し直してよい
async function replaceOld(port, build, lan) {
  let s;
  try { s = await (await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(5000) })).json(); } catch { return false; }
  if (!Array.isArray(s?.games) || !('spoiler_guard' in (s.settings ?? {}))) return false;
  if (s.build === build && (s.lan_mode || !lan)) return false;
  if (process.platform !== 'win32') return false;
  const script = fileURLToPath(new URL('../scripts/stop-old.ps1', import.meta.url));
  await new Promise((r) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Port', String(port)], { windowsHide: true }, r));
  return true;
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
}

export async function main(args) {
  const lan = args.includes('--lan'), open = args.includes('--open');
  const port = Number(process.env.PORT) || 4649;
  const url = `http://localhost:${port}`;
  const dataDir = process.env.DATA_DIR ?? fileURLToPath(new URL('../data/', import.meta.url));

  const build = buildId();
  const store = openStore(join(dataDir, 'tsumikuzushi.sqlite'));
  const vndb = createVndb();
  const scanner = createScanner({ store, vndb, saveCover: coverSaver(store, vndb, dataDir), inbox: join(dataDir, 'inbox.json') });
  const watcher = createWatcher(store, { onProcess: (p) => (store.setting('auto_scan', true) ? scanner.consider(p) : null) });
  const server = createApp({ store, watcher, scanner, vndb, dataDir, lan, port, build, dev: args.includes('--dev') });
  let retried = false;
  server.on('error', async (e) => {
    if (e.code !== 'EADDRINUSE') throw e;
    if (!retried) {
      retried = true;
      if (await replaceOld(port, build, lan)) { console.log('動いていた前の版を終了し、新しい版に入れ替えます'); setTimeout(listen, 1500); return; }
    }
    console.log(`ポート ${port} は使用中です。すでに起動しているようなので、画面だけ開きます: ${url}`);
    if (open) openBrowser(url);
    store.close(); // ここではまだ計測を始めていない
  });
  const listen = () => server.listen(port, lan ? '0.0.0.0' : '127.0.0.1');
  server.on('listening', () => {
    watcher.start();
    scanner.start();
    console.log(`積みくずし: ${url}${lan ? '（スマホ用URLは設定画面にあります）' : ''}\n終了するには Ctrl+C`);
    if (open) openBrowser(url);
  });
  listen();
  const quit = () => { scanner.stop(); watcher.stop(); store.close(); process.exit(0); };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, quit);
}
