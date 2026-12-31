import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/db.mjs';
import { pace, yearStats } from '../src/stats.mjs';
import { createVndb } from '../src/vndb.mjs';
import { createWatcher, findRunningGames } from '../src/watcher.mjs';
import { createApp } from '../src/server.mjs';
import { createScanner } from '../src/scanner.mjs';
import { cleanTitle, findGames, usefulNames } from '../src/detect.mjs';

const at = (sec) => new Date(Date.UTC(2026, 5, 15, 3, 0, sec));
const one = (store, id) => store.games().find((g) => g.id === id);

test('ルートの進み具合で作品の状態が変わる', () => {
  const s = openStore(':memory:');
  const g = s.createGame({ title: 'A', routes: [{ name: 'x' }, { name: 'y' }] });
  const [x, y] = one(s, g).routes;
  s.updateRoute(x.id, { status: 'doing' });
  assert.equal(one(s, g).status, 'playing');
  s.updateRoute(x.id, { status: 'done' }); s.updateRoute(y.id, { status: 'done' });
  assert.equal(one(s, g).status, 'complete');
  assert.ok(one(s, g).completed_on && one(s, g).routes[0].cleared_on);
  s.updateRoute(y.id, { status: 'todo' });
  assert.equal(one(s, g).status, 'playing');
  assert.equal(one(s, g).completed_on, null);
});

test('解放条件の循環と、別作品のルートを拒否し、失敗時は元のまま', () => {
  const s = openStore(':memory:');
  const g = s.createGame({ title: 'A', routes: [{ name: 'x' }, { name: 'y' }, { name: 'z' }] });
  const other = s.createGame({ title: 'B', routes: [{ name: 'o' }] });
  const [x, y, z] = one(s, g).routes;
  s.updateRoute(y.id, { requires: [x.id] }); s.updateRoute(z.id, { requires: [y.id] });
  assert.throws(() => s.updateRoute(x.id, { name: '変更', requires: [z.id] }), /循環/);
  assert.throws(() => s.updateRoute(x.id, { requires: [one(s, other).routes[0].id] }));
  assert.equal(one(s, g).routes[0].name, 'x');
  assert.deepEqual(one(s, g).routes[0].requires, []);
});

test('入力チェック', () => {
  const s = openStore(':memory:');
  assert.throws(() => s.createGame({ title: '  ' }), /タイトル/);
  assert.throws(() => s.createGame({ title: 'A', score: 101 }), /点数/);
  assert.throws(() => s.createGame({ title: 'A', purchased_on: '2026-02-30' }), /日付/);
});

test('exeの一致判定（日本語パス・引用符・大文字小文字・管理者権限）', () => {
  const games = [{ id: 1, exe_paths: '"D:\\ゲーム\\作品\\Game.exe"\nD:\\x\\boot.exe' }, { id: 2, exe_paths: 'E:\\other\\game.exe' }];
  assert.deepEqual(findRunningGames(games, [{ name: 'GAME', path: 'd:\\ゲーム\\作品\\GAME.EXE' }]), [1]);
  assert.deepEqual(findRunningGames(games, [{ name: 'boot', path: null, title: 't' }]), [1]);
  assert.deepEqual(findRunningGames(games, [{ name: 'game', path: 'C:\\unrelated\\game.exe' }]), []);
});

test('自動計測：プレイ時間を積み、スリープ中は数えず、短すぎる起動は残さない', () => {
  const s = openStore(':memory:');
  const g = s.createGame({ title: 'A', exe_paths: 'C:\\g.exe' });
  const w = createWatcher(s, { platform: 'test' });
  const on = [{ name: 'g', path: 'C:\\g.exe' }];
  for (let t = 0; t <= 120; t += 15) w.tick(on, at(t));
  assert.equal(one(s, g).status, 'playing');
  assert.equal(one(s, g).total_seconds, 120);
  w.tick(on, at(7200)); // スリープ明け
  assert.equal(one(s, g).total_seconds, 120);
  assert.equal(s.running().length, 1);
  w.tick([], at(7215)); // 15秒で終了
  assert.equal(s.running().length, 0);
  assert.equal(s.sessions(g).length, 1);
});

test('手動タイマー中は自動計測を重ねない', () => {
  const s = openStore(':memory:');
  const g = s.createGame({ title: 'A', exe_paths: 'C:\\g.exe' });
  const id = s.startSession(g, 'timer', null, at(0));
  createWatcher(s, { platform: 'test' }).tick([{ name: 'g', path: 'C:\\g.exe' }], at(10));
  assert.equal(s.running().length, 1);
  s.stopSession(id, at(600));
  assert.equal(one(s, g).total_seconds, 600);
});

test('年間集計とペース', () => {
  const s = openStore(':memory:');
  const g = s.createGame({ title: 'A', status: 'complete', completed_on: '2026-06-01', purchased_on: '2026-05-01', score: 90 });
  s.createGame({ title: 'B', status: 'complete', completed_on: '2026-06-02' });
  s.createGame({ title: 'C' });
  s.addSession(g, { started_at: '2026-06-10T12:00:00Z', minutes: 90 });
  const r = yearStats(s, 2026);
  assert.equal(r.seconds[5], 5400);
  assert.deepEqual([r.totals.completed, r.totals.purchased, r.best[0].title, r.top[0].title], [2, 1, 'A', 'A']);
  assert.equal(pace(s, new Date(2026, 6, 1)).months_left, 6); // (2-1)/6本ずつで残り1本
});

test('HTTP：取り込み・書き出し・読み込み・外部からの操作の拒否', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tsumi-'));
  const store = openStore(join(dataDir, 'db.sqlite'));
  const fake = async (url) => {
    const u = String(url);
    if (u.endsWith('/vn')) return Response.json({ results: [{ id: 'v1', title: 'Test', titles: [{ lang: 'ja', title: 'テスト', main: true }], image: { url: 'https://t.vndb.org/cv/1.jpg', sexual: 1.2 }, developers: [{ name: 'B', original: 'ブランド' }], released: '2020-01-01', length_minutes: 600 }] });
    if (u.endsWith('/character')) return Response.json({ results: [{ name: 'S', vns: [{ id: 'v1', role: 'side', spoiler: 0 }] }, { name: 'H', original: 'ヒロイン', vns: [{ id: 'v1', role: 'primary', spoiler: 1 }] }] });
    return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } });
  };
  const vndb = createVndb({ fetch: fake });
  const server = createApp({ store, watcher: createWatcher(store, { platform: 'test' }), scanner: createScanner({ store, vndb, platform: 'test' }), vndb, dataDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); });
  const { port } = server.address();
  const api = async (method, path, body) => {
    const r = await fetch(`http://localhost:${port}${path}`.replace('localhost', '127.0.0.1'), { method, headers: { 'x-app': 'tsumikuzushi' }, body: body && JSON.stringify(body) });
    return [r.status, await r.json()];
  };

  const [, chars] = await api('GET', '/api/vndb/characters?id=v1');
  assert.deepEqual(chars[0], { name: 'ヒロイン', role: 'primary', sex: null, spoiler: true });
  const [st, { id }] = await api('POST', '/api/vndb/import', { vndb_id: 'v1', routes: [{ name: 'ヒロイン', spoiler: true }] });
  assert.equal(st, 200);
  const g = one(store, id);
  assert.deepEqual([g.title, g.brand, g.cover, g.cover_nsfw, g.routes[0].spoiler], ['テスト', 'ブランド', 'v1.jpg', 1, 1]);
  assert.equal((await api('POST', '/api/vndb/import', { vndb_id: 'v1' }))[0], 400);

  const [, dump] = await api('GET', '/api/export');
  await api('DELETE', `/api/games/${id}`);
  assert.equal(store.games().length, 0);
  assert.equal((await api('POST', '/api/import', dump))[0], 200);
  assert.equal(one(store, id).routes.length, 1);
  assert.ok(readdirSync(dataDir).some((f) => f.startsWith('before-import-')));
  assert.equal((await api('POST', '/api/import', { ...dump, games: [{ bad: 1 }] }))[0], 400);
  assert.equal(store.games().length, 1, '壊れたファイルでは既存データを消さない');

  const noHeader = await fetch(`http://127.0.0.1:${port}/api/games`, { method: 'POST', body: '{"title":"x"}' });
  assert.equal(noHeader.status, 403);
  const rebind = await new Promise((r) => request({ port, host: '127.0.0.1', path: '/api/state', headers: { host: 'evil.example' } }, (x) => { x.resume(); r(x.statusCode); }).end());
  assert.equal(rebind, 403);
  const escape = await new Promise((r) => request({ port, host: '127.0.0.1', path: '/covers/..%2fdb.sqlite' }, (x) => { x.resume(); r(x.statusCode); }).end());
  assert.equal(escape, 404);
});

test('WindowsのPowerShellで実際にプロセス一覧が取れる', { skip: process.platform !== 'win32' }, () => {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/watch.ps1', '-ParentId', String(process.pid), '-Once'], { encoding: 'utf8' });
  const list = JSON.parse(out.trim());
  assert.ok(list.some((p) => p.path?.toLowerCase() === process.execPath.toLowerCase()));
});

test('作品名の整理', () => {
  assert.equal(cleanTitle('星降る丘 DL版'), '星降る丘');
  assert.equal(cleanTitle('星降る丘を起動'), '星降る丘');
  assert.equal(cleanTitle('星降る丘【通常版】'), '星降る丘');
  assert.deepEqual(usefulNames(['TVP(KIRIKIRI) 2 core', 'brand_0012', '星降る丘', '星降る丘 DL版', 'game']), ['星降る丘']);
});

function fakePc() {
  const home = mkdtempSync(join(tmpdir(), 'pc-'));
  const put = (dir, files) => { mkdirSync(join(home, dir), { recursive: true }); files.forEach((f) => writeFileSync(join(home, dir, f), 'x')); return join(home, dir); };
  const a = put('Games/hoshi', ['hoshi.exe', 'data.xp3', 'unins000.exe']);
  const b = put('Games/ame', ['ame.exe', 'scene.pck']);
  const c = put('dmm/brand_0001', ['start.exe', 'a.bin']);
  const d = put('Apps/editor', ['editor.exe']);
  put('Games/hoshi_trial', ['t.exe', 'data.xp3']);
  put('node_modules/x', ['x.exe', 'y.xp3']);
  const raw = {
    home, drives: [], windows: 'C:\\Windows', known: {},
    shortcuts: [{ name: '星降る丘 DL版', lnk: join(home, 'h.lnk'), target: join(a, 'hoshi.exe') }, { name: 'エディタ', lnk: join(home, 'e.lnk'), target: join(d, 'editor.exe') }],
    uninstall: [], dmm: JSON.stringify({ contents: [{ productId: 'brand_0001', detail: { path: c } }] }),
    history: [{ path: join(a, 'hoshi.exe'), runs: 3, seconds: 7200, last: new Date().toISOString() }],
  };
  return { raw, a, b, c, d };
}

test('PCの中のゲームを見つける', async () => {
  const { raw, a, b, c, d } = fakePc();
  const found = new Map((await findGames(raw)).map((g) => [g.dir, g]));
  assert.equal(found.size, 5);
  assert.deepEqual([found.get(a).engine, found.get(a).exes.length, found.get(a).past.seconds], ['吉里吉里', 1, 7200]);
  assert.equal(found.get(b).strong, true);
  assert.equal(found.get(c).strong, true);
  assert.equal(found.get(d).strong, false);
  assert.equal([...found.values()].filter((g) => g.trial).length, 1);
});

test('自動登録：完全一致だけ登録し、消した作品は再登録せず、不明なソフト名は送らない', async () => {
  const { raw, a, c } = fakePc();
  const s = openStore(':memory:'), asked = [];
  const vn = { vndb_id: 'v1', title: '星降る丘', names: ['星降る丘', 'Hoshi'], brand: 'B', released: '2020-01-01', length_minutes: 60, image: null, nsfw: false };
  const vndb = {
    search: async (q) => { asked.push(q); return q === '星降る丘' ? [vn, { ...vn, vndb_id: 'v2', title: '星降る丘2', names: ['星降る丘2'] }] : [{ ...vn, vndb_id: 'v3', title: '雨', names: ['雨'] }]; },
    characters: async () => [{ name: 'ヒロイン', role: 'primary', spoiler: false }, { name: '友人', role: 'side', spoiler: false }],
    vn: async () => ({ ...vn, vndb_id: 'v3', title: '雨', names: ['雨'] }),
  };
  const probe = { collect: async () => raw, versions: async () => [{ path: join(c, 'start.exe'), product: '謎の作品', description: '' }] };
  const sc = createScanner({ store: s, vndb, saveCover: async () => {}, probe, platform: 'win32', wait: 0 });
  await sc.run();
  assert.equal(sc.status().error, null);
  assert.equal(s.games().length, 1);
  const g = s.games()[0];
  assert.deepEqual([g.title, g.status, g.total_seconds, g.routes.length, g.exe_paths], ['星降る丘', 'playing', 7200, 1, join(a, 'hoshi.exe')]);
  assert.ok(!asked.includes('エディタ'));
  assert.deepEqual(sc.list().map((f) => f.state).sort(), ['maybe', 'pending', 'pending', 'trial']);
  s.deleteGame(g.id);
  await sc.run();
  assert.equal(s.games().length, 0);
  const ame = sc.list().find((f) => f.names[0] === 'ame');
  await sc.accept(ame.id, 'v3');
  assert.equal(s.games()[0].status, 'backlog');
  s.bulkStatus([s.games()[0].id], 'complete');
  assert.deepEqual([s.games()[0].routes[0].status, s.games()[0].completed_on], ['done', null]);
});

test('起動した未登録ゲームをその場で登録する', async () => {
  const { a } = fakePc();
  const s = openStore(':memory:');
  const vn = { vndb_id: 'v1', title: '星降る丘', names: ['星降る丘'], brand: '', released: null, length_minutes: null };
  const sc = createScanner({ store: s, vndb: { search: async () => [vn], characters: async () => [] }, saveCover: async () => {}, probe: { versions: async () => [] }, platform: 'win32', wait: 0 });
  await sc.consider({ path: join(a, 'hoshi.exe'), title: '星降る丘 Ver1.02' });
  assert.deepEqual(s.games().map((g) => [g.title, g.status]), [['星降る丘', 'playing']]);
});

test('Windowsで実際にPCの情報を集められる', { skip: process.platform !== 'win32' }, async () => {
  const { windowsProbe } = await import('../src/scanner.mjs');
  const raw = await windowsProbe.collect();
  assert.ok(raw.shortcuts.length > 0 && raw.uninstall.length > 0 && raw.drives.length > 0);
  await findGames(raw, { limit: 3000 });
  const [v] = await windowsProbe.versions([process.execPath]);
  assert.match(v.product, /Node/);
});

test('仮のルート：男性を外し、進捗を残して差し替え、確定するまでコンプにしない', async () => {
  const { routeCandidates } = await import('../src/vndb.mjs');
  const c = (name, sex, role = 'primary') => ({ name, sex, role, spoiler: false });
  assert.deepEqual(routeCandidates([c('a', 'f'), c('b', 'm'), c('c', null), c('d', 'f', 'side')]).map((r) => r.name), ['a', 'c']);
  assert.deepEqual(routeCandidates([c('b', 'm')]).map((r) => r.name), ['b']);
  const s = openStore(':memory:');
  const g = s.createGame({ title: 'A', routes: [{ name: '残す' }, { name: '消す' }, { name: '触った' }] }, { routes_state: 'auto' });
  const [keep, , touched] = one(s, g).routes;
  s.updateRoute(keep.id, { status: 'done' }); s.updateRoute(touched.id, { note: 'メモ' });
  s.replaceRoutes(g, [{ name: '新規' }, { name: '残す' }, { name: 'TRUE', spoiler: true, requires: [0, 1] }], { state: 'preset', note: '順番' });
  const r = one(s, g).routes;
  assert.deepEqual(r.map((x) => [x.name, x.status]), [['新規', 'todo'], ['残す', 'done'], ['TRUE', 'todo'], ['触った', 'todo']]);
  assert.equal(r[2].requires.length, 2);
  for (const x of r) s.updateRoute(x.id, { status: 'done' });
  assert.notEqual(one(s, g).status, 'complete');
  s.confirmRoutes([g]);
  assert.equal(one(s, g).status, 'complete');
});

test('コンプ済みの作品は、ルートを差し替えてもコンプのまま', () => {
  const s = openStore(':memory:');
  const g = s.createGame({ title: 'A', routes: [{ name: 'x' }, { name: '余分' }] }, { routes_state: 'auto' });
  s.bulkStatus([g], 'complete');
  s.replaceRoutes(g, [{ name: 'x' }, { name: 'TRUE' }], { state: 'preset' });
  s.confirmRoutes([g]);
  assert.deepEqual([one(s, g).status, one(s, g).routes.map((r) => r.name + r.status)], ['complete', ['xdone', 'TRUEdone']]);
});

test('ルート案のデータが壊れていない', async () => {
  const { readFileSync } = await import('node:fs');
  for (const [id, p] of Object.entries(JSON.parse(readFileSync(new URL('../presets/routes.json', import.meta.url), 'utf8')))) {
    assert.match(id, /^(v\d+|t:\w+)$/);
    assert.match(p.source, /^https:/);
    (p.routes ?? []).forEach((r, i) => (r.requires ?? []).forEach((d) => assert.ok(d < i, `${p.title}: ${r.name}`)));
  }
});

test('版表記や副題の違いを同じ作品とみなし、続編は区別する', async () => {
  const { isSame } = await import('../src/scanner.mjs');
  assert.equal(cleanTitle('星降る丘Remaster 3.0.0'), '星降る丘');
  assert.equal(cleanTitle('星降る丘 10対応DL版'), '星降る丘');
  assert.ok(isSame('星降る丘', { names: ['星降る丘 -What is star-'] }));
  assert.ok(!isSame('星降る丘', { names: ['星降る丘2 -Next-'] }));
});

const ksd = async (text) => { const { deflateSync } = await import('node:zlib'); const z = deflateSync(Buffer.from(text, 'utf16le')); return Buffer.concat([Buffer.from([0xfe, 0xfe, 2, 0xff, 0xfe]), Buffer.alloc(16), z]); };

test('吉里吉里のセーブ：クリアを一度だけ反映し、手で戻した内容を上書きしない', async () => {
  const { readProgress } = await import('../src/saves.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'krkr-')); mkdirSync(join(dir, 'savedata'));
  writeFileSync(join(dir, 'savedata', 'datasu.ksd'), await ksd('(const) %[\n "cf_a" => 1,\n "cf_b" => void,\n "allclear" => 0\n]'));
  const rule = { complete: 'allclear', routes: { あかり: { done: 'cf_a' }, しおり: { done: 'cf_b' } } };
  const p = await readProgress(dir, rule);
  assert.deepEqual([p.done, p.complete], [['あかり'], false]);
  assert.equal(await readProgress(dir, rule, p.savedAt), null);
  const s = openStore(':memory:');
  const g = s.createGame({ title: 'A', routes: [{ name: '星野 あかり' }, { name: '月島 しおり' }] }, { routes_state: 'preset' });
  s.applyProgress(g, p);
  const r = one(s, g).routes;
  assert.deepEqual(r.map((x) => [x.status, x.cleared_on]), [['done', null], ['todo', null]]);
  s.updateRoute(r[0].id, { status: 'todo' });
  s.applyProgress(g, p);
  assert.equal(one(s, g).routes[0].status, 'todo');
  s.applyProgress(g, { ...p, complete: true });
  assert.deepEqual([one(s, g).status, one(s, g).routes_state], ['complete', 'ok']);
});

test('RealLiveのセーブ：既読率を計算し、形式が違えば数字を出さない', async () => {
  const { readProgress } = await import('../src/saves.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'rl-')); mkdirSync(join(dir, 'savedata'));
  const seen = Buffer.alloc(80016); seen.writeUInt32LE(80000, 8); seen.writeUInt32LE(16, 12); seen.writeUInt32LE(10, 80012);
  writeFileSync(join(dir, 'SEEN.TXT'), seen);
  const sav = Buffer.alloc(152 + 40000 + 2); sav.writeUInt32LE(152, 0); sav.writeUInt32LE(2, 152 + 4); sav[40152] = 0b11111; sav[40153] = 0xfc;
  writeFileSync(join(dir, 'savedata', 'read.sav'), sav);
  assert.equal((await readProgress(dir)).percent, 50);
  seen.writeUInt32LE(99, 80012); writeFileSync(join(dir, 'SEEN.TXT'), seen);
  assert.equal((await readProgress(dir)).percent, null);
});

test('CLANNADのように題名が設定ファイルにあるゲームを見つける', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cap-')), d = join(home, 'KEY', 'X_FV'); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'REALLIVE.EXE'), ''); writeFileSync(join(d, 'SEEN.TXT'), ''); writeFileSync(join(d, 'GAMEEXE.INI'), '#CAPTION="HOSHI [Full Voice]"\r\n');
  const [g] = await findGames({ home });
  assert.equal(usefulNames(g.names)[0], 'HOSHI');
});

test('Siglus：場面の既読からルートの進みを出す', async () => {
  const { siglusProgress, decodeSiglus } = await import('../src/saves.mjs');
  const sc = (name, read, total) => ({ name, read, total });
  const p = siglusProgress([sc('_sys', 0, 500), sc('a共通', 50, 100), sc('c01碧_1', 95, 100), sc('d01雪乃_1', 10, 100), sc('d02雪乃_エンディング', 0, 50), sc('e01叶_1', 40, 100), sc('e02叶_エンディング', 9, 10)],
    [['碧', { scenes: '^c' }], ['雪乃', { scenes: '^d' }], ['叶', { scenes: '^e' }], ['無い', { scenes: '^z' }]]);
  assert.deepEqual([p.done, p.started, Math.round(p.percent)], [['碧', '叶'], ['雪乃'], 44]);
  assert.equal(decodeSiglus(Buffer.alloc(40)), null);
});

test('保存先をゲームの設定から見つける', async () => {
  const { saveDirs } = await import('../src/saves.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'reg-'));
  writeFileSync(join(dir, 'reg.ini'), '#REGNAME = "key\\\\作品"');
  assert.ok((await saveDirs(dir)).some((d) => d.endsWith(join('OneDrive', 'ドキュメント', 'key', '作品', 'savedata'))));
});

test('セーブがある作品は一度だけ積みから外す', () => {
  const s = openStore(':memory:'), g = s.createGame({ title: 'A' });
  const p = { savedAt: '2020-01-01T00:00:00.000Z', percent: 3, done: [], started: [], complete: false };
  s.applyProgress(g, p);
  assert.equal(one(s, g).status, 'paused');
  s.updateGame(g, { status: 'backlog' });
  s.applyProgress(g, p);
  assert.equal(one(s, g).status, 'backlog');
});

test('エンジン不明でも大きさと名前からゲームを見つけ、ソフトは避ける。深い場所も調べる', async (t) => {
  // Windowsの一時フォルダは検索から除外している AppData の中なので、ここに作る
  const home = mkdtempSync(join(process.cwd(), 'tmp-deep-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const put = (dir, exe, big) => { mkdirSync(join(home, dir), { recursive: true }); writeFileSync(join(home, dir, exe), ''); writeFileSync(join(home, dir, 'd.dat'), Buffer.alloc(big ? 6e7 : 10)); };
  put('OneDrive/デスクトップ/ゲーム/メーカー/冬の約束', 'fuyu.exe', true);
  put('OneDrive/デスクトップ/ゲーム/koi', '恋の選挙.exe', true);
  put('Documents/エクセル統計', 'x.exe', true);
  put('Documents/小さな道具', 'y.exe', false);
  const found = await findGames({ home });
  assert.deepEqual(found.map((g) => usefulNames([...g.names, g.folder])[0]).sort(), ['冬の約束', '恋の選挙'].sort());
  assert.ok(found.every((g) => g.likely && !g.strong));
});

test('おすすめ：続編・傾向・途中の作品を理由つきで出し、前作が未クリアなら後回しにする', async () => {
  const { recommend, seedQueries, slimMeta } = await import('../src/recommend.mjs');
  const tag = (id, name) => ({ id, name, rating: 2.5, spoiler: 0, category: 'cont' });
  const M = (id, tags, extra = {}) => slimMeta({ id, rating: 80, votecount: 500, length_minutes: 1200, developers: [{ id: `p${id}`, name: id }], tags, relations: [], ...extra });
  const mystery = [tag('g1', 'Mystery'), tag('g2', 'Time Loop')], comedy = [tag('g3', 'Comedy'), tag('g4', 'High School')];
  const rel = (id, relation) => ({ id, relation, relation_official: true });
  const metas = [M('v1', mystery), M('v2', mystery, { relations: [rel('v1', 'preq')] }), M('v3', comedy), M('v4', comedy, { relations: [rel('v3', 'preq')] })];
  const G = (id, title, status, score = null) => ({ id, vndb_id: `v${id}`, title, status, score, total_seconds: 0, routes: [], progress: null });
  const games = [G(1, '一', 'complete', 95), G(2, '二', 'backlog'), G(3, '三', 'paused'), G(4, '四', 'backlog')];
  const card = (id, title, tags, extra) => ({ ...M(id, tags, extra), title, brand: 'B' });
  const candidates = [card('v8', '八', mystery), card('v9', '九', comedy), card('v1', '一', mystery), card('v7', '七', [...mystery, tag('g9', 'Loli Heroine')])];
  const r = recommend({ games, metas, candidates, hidden: new Set(['v:v9']) });
  assert.deepEqual(r.owned.map((x) => x.title), ['二', '三', '四']);
  assert.match(r.owned[0].reasons[0], /『一』の続編/);
  assert.match(r.owned[2].reasons[0], /先に『三』/);
  assert.deepEqual(r.fresh.map((x) => x.title), ['八']);
  assert.match(r.fresh[0].reasons.join(), /『一』と傾向が近い（.*ミステリー/);
  assert.deepEqual(seedQueries(games, metas).tags.slice(0, 2).sort(), ['g1', 'g2']);
});

test('予定：並べ替え、コンプで自動的に外れる、バックアップに含まれる', () => {
  const s = openStore(':memory:'), a = s.createGame({ title: 'A' }), b = s.createGame({ title: 'B' });
  s.setPlan({ key: `g:${a}`, kind: 'queue' }); s.setPlan({ key: `g:${b}`, kind: 'queue' }); s.setPlan({ key: 'v:v5', kind: 'wish', data: { title: 'W', evil: 1 } });
  s.orderPlans([`g:${b}`, `g:${a}`]);
  assert.deepEqual(s.plans().filter((p) => p.kind === 'queue').map((p) => p.title), ['B', 'A']);
  assert.equal(s.plans().find((p) => p.kind === 'wish').evil, undefined);
  assert.throws(() => s.setPlan({ key: 'v:v5', kind: 'queue' }));
  const t = openStore(':memory:'); t.importAll(JSON.parse(JSON.stringify(s.exportAll())));
  assert.equal(t.plans().length, 3);
  s.updateGame(b, { status: 'complete' });
  assert.deepEqual(s.plans().filter((p) => p.kind === 'queue').map((p) => p.title), ['A']);
});

test('案の名だけのルートは、元の姓名と進捗を引き継ぐ', () => {
  const s = openStore(':memory:');
  const g = s.createGame({ title: 'A', routes: [{ name: '藤林 杏' }, { name: '藤林 椋' }, { name: '岡崎 汐' }] }, { routes_state: 'auto' });
  s.updateRoute(one(s, g).routes[1].id, { status: 'done' });
  s.replaceRoutes(g, [{ name: '椋' }, { name: '杏' }, { name: 'AFTER', requires: [0, 1] }], { state: 'preset' });
  assert.deepEqual(one(s, g).routes.map((r) => [r.name, r.status]), [['藤林 椋', 'done'], ['藤林 杏', 'todo'], ['AFTER', 'todo']]);
});

test('入っていないゲームの形跡を、起動記録とセーブデータから探す', async () => {
  const { findPast, steamPlayed } = await import('../src/past.mjs');
  const root = mkdtempSync(join(tmpdir(), 'past-')), docs = join(root, 'docs');
  mkdirSync(join(docs, 'feng', '冬の聖域', 'savedata'), { recursive: true }); writeFileSync(join(docs, 'feng', '冬の聖域', 'savedata', 'a.ksd'), '');
  mkdirSync(join(docs, 'Key', '登録済み', 'savedata'), { recursive: true }); writeFileSync(join(docs, 'Key', '登録済み', 'savedata', 'read.sav'), '');
  mkdirSync(join(docs, '授業メモ')); writeFileSync(join(docs, '授業メモ', 'a.txt'), '');
  const known = [join(docs, 'Key', '登録済み', 'savedata').toLowerCase()];
  const past = await findPast({
    saveBases: [docs], history: [],
    mui: [{ path: 'C:\\Program Files (x86)\\KEY\\SummerPockets\\SiglusEngine.exe', name: 'SiglusEngine' }, { path: 'C:\\x\\夏空.exe', name: '夏空カナタ' }, { path: 'C:\\x\\y\\setup.exe', name: '夏空 セットアップ' }, { path: 'C:\\t\\tool.exe', name: 'My Tool' }],
    compat: ['C:\\Program Files\\エクセル統計\\a.exe'],
  }, known);
  assert.deepEqual(past.map((p) => p.names[0]).sort(), ['SummerPockets', '冬の聖域', '夏空カナタ'].sort());
  const cfg = join(root, 'Program Files (x86)', 'Steam', 'userdata', '1', 'config'); mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, 'localconfig.vdf'), '"apps"\n{\n "897220"\n {\n "LastPlayed" "1600000000"\n "Playtime" "600"\n "cloud"\n {\n }\n }\n "5"\n {\n }\n "111111"\n {\n "Playtime" "1"\n }\n}');
  assert.deepEqual([...await steamPlayed([root])].map(([id, p]) => [id, p.seconds]), [['897220', 36000]]);
});

test('同名の作品は圧倒的に有名な方だけを選び、迷うときは選ばない', async () => {
  const { pick } = await import('../src/scanner.mjs');
  const v = (id, votes, ...names) => ({ vndb_id: id, votes, names });
  assert.equal(pick('桜の詩', [v('a', 900, '桜の詩 −森の上−'), v('b', 20, '桜の詩 -春-')]).vndb_id, 'a');
  assert.equal(pick('桜の詩', [v('a', 90, '桜の詩 -森-'), v('b', 60, '桜の詩 -春-')]), null);
  assert.equal(pick('桜の詩', [v('d', 900, '桜の詩－森の上を舞う－'), v('e', 60, '桜の詩 追加ディスク')]).vndb_id, 'd');
  assert.equal(pick('十字〜路', [v('c', 9, '十字〜路')]).vndb_id, 'c');
});

test('選んだ作品をまとめてコンプ登録し、形跡から登録し、あとからVNDBと結びつける', async () => {
  const s = openStore(':memory:'), card = (id, t) => ({ vndb_id: id, title: t, names: [t], brand: 'K', released: null, length_minutes: 60, votes: 9 });
  const db = { v1: card('v1', '夏'), v2: card('v2', '秋'), v3: card('v3', '冬') };
  const vndb = { vn: async (id) => db[id], search: async () => [db.v3], characters: async () => [{ name: 'H', role: 'primary', sex: 'f', spoiler: false }], details: async () => [], discoverQueries: () => [] };
  const sc = createScanner({ store: s, vndb, saveCover: async () => {}, probe: {}, platform: 'test', wait: 0 });
  assert.equal(sc.addPlayed(['v1', 'v1', 'bad'], 'complete').count, 1);
  while (sc.status().adding.done < 1) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual([s.games()[0].title, s.games()[0].status, s.games()[0].completed_on, s.games()[0].routes[0].status], ['夏', 'complete', null, 'done']);
  s.saveFound({ dir: 'past:x', path: 'x', names: '["秋"]', exes: '[]', engine: '', past: '{"runs":1,"seconds":3600,"last":"2020-01-01T00:00:00.000Z"}', suggestions: JSON.stringify([db.v2]), state: 'past', game_id: null });
  const { id } = await sc.accept(sc.list()[0].id, 'v2', 'complete');
  assert.deepEqual([one(s, id).status, one(s, id).total_seconds], ['complete', 3600]);
  const g = s.createGame({ title: '冬' });
  await sc.link(g, 'v3');
  assert.deepEqual([one(s, g).vndb_id, one(s, g).brand, one(s, g).routes.length], ['v3', 'K', 1]);
  await assert.rejects(sc.link(id, 'v3'), /登録済み/);
  // 二重に登録されていたら、記録を移して1つにする
  const dup = s.createGame({ title: '冬', exe_paths: 'C:\\w\\a.exe', review: 'よい' });
  s.addSession(dup, { started_at: '2026-01-01T00:00:00Z', minutes: 30 });
  assert.equal((await sc.link(dup, 'v3')).id, g);
  assert.deepEqual([s.games().some((x) => x.id === dup), one(s, g).exe_paths, one(s, g).review, one(s, g).total_seconds], [false, 'C:\\w\\a.exe', 'よい', 1800]);
});

test('感想メモと記事を保存し、バックアップと統合で失わない', () => {
  const s = openStore(':memory:');
  const a = s.createGame({ title: '夏', routes: [{ name: '真相', spoiler: true }] }), b = s.createGame({ title: '夏2' });
  const m = s.addMemo(b, { body: ' よかった ' }); s.updateMemo(m, { body: 'とてもよかった' });
  s.saveArticle(b, { title: '題', body: '本文' }); s.saveArticle(b, { url: 'https://note.com/x' });
  assert.throws(() => s.saveArticle(b, { url: 'javascript:alert(1)' }), /https/);
  assert.throws(() => s.addMemo(a, { body: '  ' }), /空/);
  assert.deepEqual([one(s, b).memo_count, one(s, b).article], [1, { title: '題', url: 'https://note.com/x' }]);
  const t = openStore(':memory:'); t.importAll(JSON.parse(JSON.stringify(s.exportAll())));
  assert.equal(t.writing(b).article.body, '本文'); assert.equal(t.writing(b).memos[0].body, 'とてもよかった');
  s.saveArticle(a, { title: '先', body: '先の本文' }); s.mergeGame(b, a);
  assert.deepEqual([s.writing(a).article.title, s.writing(a).memos.map((x) => x.body)], ['先', ['とてもよかった', '題\n本文']]);
  const old = s.exportAll(); delete old.memos; delete old.articles; t.importAll(old); assert.equal(t.games().length, 1);
});

test('依頼文はネタバレを伏せ、返事を題名と本文に分け、noteで使える書式にする', async () => {
  const { buildPrompt, parseArticle, toHtml } = await import('../public/article.js');
  const g = { title: '夏', brand: 'K', released: null, score: 90, total_seconds: 7200, status: 'complete', review: '', routes: [{ id: 1, name: 'アキ', spoiler: 0 }, { id: 2, name: '黒幕', spoiler: 1 }] };
  const memos = [{ route_id: 2, body: '最後やばい' }];
  assert.ok(!buildPrompt(g, memos).includes('黒幕') && buildPrompt(g, memos).includes('最後やばい') && buildPrompt(g, memos).includes('アキ'));
  assert.ok(buildPrompt(g, memos, { spoiler: true }).includes('黒幕'));
  assert.deepEqual(parseArticle('```markdown\n# 題名\n\n## 見出し\n本文\n\n---確認---\n- 名前\n```'), { title: '題名', body: '## 見出し\n本文', check: '- 名前' });
  assert.equal(parseArticle('本文だけ\n\n---\n\n続き').body, '本文だけ\n\n---\n\n続き');
  assert.equal(toHtml('## 見**「出」**し\n一行\n二行\n\n- a\n- b\n\n**太字**で始まる <script>\n---\n> 引用'), '<h2>見<strong>「出」</strong>し</h2>\n<p>一行<br>二行</p>\n<ul><li>a</li><li>b</li></ul>\n<p><strong>太字</strong>で始まる &lt;script&gt;</p>\n<hr>\n<blockquote><p>引用</p></blockquote>');
});

test('9-nine-ゆきいろ：読んだ場面から前半のクリアを判定し、読み取り方が増えたら同じセーブも読み直す', async () => {
  const { readProgress } = await import('../src/saves.mjs');
  const dir = mkdtempSync(join(process.cwd(), 'tmp-')); mkdirSync(join(dir, 'savedata'));
  try {
    const rule = JSON.parse(readFileSync(new URL('../presets/progress.json', import.meta.url), 'utf8')).v26523;
    const save = async (t) => writeFileSync(join(dir, 'savedata', 'datasu.ksd'), await ksd(`(const) %[\n ${t}\n]`));
    await save('"fake_ed" => 1,\n "clear" => void,\n "d14.txt*start" => 1');
    assert.deepEqual((({ done, started }) => [done, started])(await readProgress(dir, rule)), [[], []]);
    await save('"fake_ed" => 1,\n "clear" => void,\n "d14.txt*start" => 1,\n "d15.txt*start" => 1');
    const s = openStore(':memory:');
    const g = s.createGame({ title: 'ゆき', exe_paths: join(dir, 'a.exe'), status: 'playing', routes: [{ name: '前半' }, { name: 'TRUE END' }] }, { vndb_id: 'v26523', routes_state: 'preset' });
    // 前の版で読んだことのあるセーブ
    s.applyProgress(g, { ...(await readProgress(dir, {})), done: [], started: [] });
    const sc = createScanner({ store: s, vndb: {}, saveCover: async () => {}, probe: {}, platform: 'test', wait: 0 });
    await sc.syncProgress();
    assert.deepEqual(one(s, g).routes.map((r) => r.status), ['done', 'doing']);
    await save('"clear" => 1,\n "allclear" => 1,\n "d15.txt*start" => 1');
    await sc.syncProgress();
    assert.deepEqual([one(s, g).routes.map((r) => r.status), one(s, g).status], [['done', 'done'], 'complete']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ATRI：バッドは読了、本筋は途中と判定し、読み直しではクリア日を付けない', async () => {
  const { readProgress } = await import('../src/saves.mjs');
  const dir = mkdtempSync(join(process.cwd(), 'tmp-')); mkdirSync(join(dir, 'savedata'));
  try {
    writeFileSync(join(dir, 'savedata', 'datasu.ksd'), await ksd('(const) %[\n "ac_b601クリア" => 1,\n "b403.ks*start" => 265\n]'));
    const rule = JSON.parse(readFileSync(new URL('../presets/progress.json', import.meta.url), 'utf8')).v27448, p = await readProgress(dir, rule);
    const s = openStore(':memory:'), g = s.createGame({ title: 'A', routes: ['HAPPY END', 'BAD END', 'TRUE END'].map((name) => ({ name })) });
    s.applyProgress(g, { ...p, done: [], started: [] }); s.applyProgress(g, p);
    assert.deepEqual(one(s, g).routes.map((r) => [r.status, r.cleared_on]), [['doing', null], ['done', null], ['todo', null]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('NeXAS：台本ごとの既読から、ルートのクリアと途中を判定する', async () => {
  const { readProgress, nexasRead } = await import('../src/saves.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'nx-')); mkdirSync(join(dir, 'save'));
  const rec = (n, read, total) => { const b = Buffer.alloc(72 + 4 * total); b.write(`${n}.bin`, 'latin1'); b.writeUInt32LE(total, 64); for (let i = 0; i < read; i++) b.writeUInt32LE(1, 68 + 4 * i); return b; };
  writeFileSync(join(dir, 'save', 'Script.dat'), Buffer.concat([Buffer.from([100, 0, 0, 0]), rec('System', 5, 9), rec('a01', 10, 10), rec('a02', 10, 10), rec('b01', 5, 10)]));
  // 一覧はハフマン符号。ここでは全バイトを8ビットのまま並べる木を使う
  const list = [['System', 999], ['a01', 100], ['a02', 100], ['b01', 100], ['b02', 100]], raw = Buffer.alloc(list.length * 76);
  list.forEach(([n, size], i) => { raw.write(`${n}.bin`, i * 76, 'latin1'); raw.writeUInt32LE(size, i * 76 + 68); });
  const bits = (v) => v.toString(2).padStart(8, '0'), tree = (lo, hi) => (hi - lo === 1 ? `0${bits(lo)}` : `1${tree(lo, (lo + hi) / 2)}${tree((lo + hi) / 2, hi)}`);
  let s = tree(0, 256) + [...raw].map(bits).join(''); s = s.padEnd(Math.ceil(s.length / 8) * 8, '0');
  const idx = Buffer.from(s.match(/.{8}/g).map((x) => parseInt(x, 2) ^ 255)), n = Buffer.alloc(4), head = Buffer.alloc(12); n.writeUInt32LE(idx.length); head.write('PAC'); head.writeUInt32LE(list.length, 4);
  writeFileSync(join(dir, 'Script.pac'), Buffer.concat([head, Buffer.alloc(40), idx, n]));
  const p = await readProgress(dir, { routes: { A: { scripts: '^a', last: 'a02' }, B: { scripts: '^b', last: 'b02' } } });
  assert.deepEqual([p.done, p.started, p.routes, p.percent], [['A'], ['B'], { A: 100, B: 25 }, 62.5]);
  assert.equal(nexasRead(Buffer.alloc(200, 255)), null);
});

test('点数：同点の順位、ブランドの中央値、分布、前後の作品', async () => {
  const { byBrand, histogram, mean, median, place, rank } = await import('../public/rank.js');
  const g = (id, title, brand, score) => ({ id, title, brand, score }), games = [g(1, 'い', 'K', 90), g(2, 'あ', 'K', 90), g(3, 'う', 'L', 80), g(4, 'え', 'K', 50), g(5, 'お', 'M', null), g(6, 'か', '', 100)];
  assert.deepEqual(rank(games).map((x) => [x.rank, x.title]), [[1, 'か'], [2, 'あ'], [2, 'い'], [4, 'う'], [5, 'え']]);
  assert.deepEqual(byBrand(games).map((b) => [b.rank, b.name, b.median, b.count]), [[1, 'K', 90, 3], [2, 'L', 80, 1]]);
  assert.deepEqual([median([]), median([1, 4]), mean([1, 2])], [null, 2.5, 1.5]);
  assert.deepEqual(histogram([0, 9, 10, 100, 99]), [2, 1, 0, 0, 0, 0, 0, 0, 0, 2]);
  const p = place(games, 5, 85); assert.deepEqual([p.rank, p.total, p.above.title, p.below.title, p.same.length], [4, 6, 'い', 'う', 0]);
  assert.equal(place(games, 1, 90).rank, 2); // 自分自身とは比べない
});

test('点数と一言を保存し、消せる。範囲外は受け付けない', () => {
  const s = openStore(':memory:'), a = s.createGame({ title: '夏' });
  s.updateGame(a, { score: '88', comment: '泣いた' });
  assert.deepEqual([one(s, a).score, one(s, a).comment], [88, '泣いた']);
  assert.throws(() => s.updateGame(a, { score: 101 }));
  const t = openStore(':memory:'); t.importAll(JSON.parse(JSON.stringify(s.exportAll()))); assert.equal(one(t, a).comment, '泣いた');
  const old = s.exportAll(); old.games.forEach((g) => delete g.comment); t.importAll(old); assert.equal(one(t, a).comment, '');
  s.updateGame(a, { score: null }); assert.equal(one(s, a).score, null);
});

test('調べた答えを確かめてから取り込み、おかしな答えは断る', async () => {
  const { buildResearch, parseRoutes, checkRoutes } = await import('../public/research.js');
  assert.ok(buildResearch({ title: '夏', brand: 'K', vndb_id: 'v1' }, 'PSP版').includes('PSP版'));
  const r = parseRoutes('調べました。\n```json\n{"routes":[{"name":"A"},{"name":"真","requires":["A"],"spoiler":true}],"note":"A→真","source":"https://example.com/a","unsure":["B"]}\n```\n以上です');
  assert.deepEqual([r.routes, r.source, r.unsure], [[{ name: 'A', requires: [], spoiler: false }, { name: '真', requires: [0], spoiler: true }], 'https://example.com/a', ['B']]);
  assert.deepEqual(checkRoutes(r).routes, r.routes); // 二度通しても変わらない
  assert.equal(parseRoutes('{"routes":[{"name":"A"}],"source":"javascript:alert(1)"}').source, null);
  assert.throws(() => parseRoutes('分かりませんでした'), /読み取れません/);
  assert.throws(() => checkRoutes({ routes: [{ name: 'A', requires: ['B'] }] }), /一覧にない/);
  assert.throws(() => checkRoutes({ routes: [{ name: 'A', requires: ['B'] }, { name: 'B', requires: ['A'] }] }), /ぐるぐる/);
  assert.throws(() => checkRoutes({ routes: [{ name: 'A' }, { name: 'A' }] }), /同じ名前/);
});

test('Claude Codeがあれば自動で調べ、なければ無いと答える', async () => {
  const { createResearch, withPlaces } = await import('../src/research.mjs');
  assert.match(withPlaces({ Path: 'X' }).Path, /^X.+local.bin/); assert.equal(withPlaces({ Path: 'X' }).PATH, undefined);
  const dir = mkdtempSync(join(tmpdir(), 'cl-')), fake = join(dir, 'fake.mjs'), node = `"${process.execPath}" "${fake}"`;
  writeFileSync(fake, `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{if(process.argv[2]==='bad'){console.error('not logged in');process.exit(1)}console.log(JSON.stringify({result:'\`\`\`json\\n'+JSON.stringify({routes:[{name:s.includes('夏の話')&&s.includes('PSP')?'届いた':'届かない'}]})+'\\n\`\`\`'}))})`);
  const s = openStore(':memory:'), g = s.createGame({ title: '夏の話' });
  const until = async (r) => { for (;;) { const { job } = await r.state(g); if (job.phase !== 'busy') return job; await new Promise((f) => setTimeout(f, 20)); } };
  const ok = createResearch({ store: s, command: node, check: `"${process.execPath}" --version` });
  assert.equal((await ok.state(g)).cli, true);
  ok.start(g, 'PSP版'); assert.throws(() => ok.start(g), /調べています/);
  assert.equal((await until(ok)).result.routes[0].name, '届いた');
  const ng = createResearch({ store: s, command: `${node} bad`, check: 'tsumi-no-such-command' });
  assert.equal((await ng.state(g)).cli, false);
  ng.start(g); assert.match((await until(ng)).error, /claude-setup\.bat/);
});

test('別の版に付け替えると、点数や同じ名前のルートの進み具合は残る。起動時の付け替えは一度だけ', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-')), inbox = join(dir, 'inbox.json'), s = openStore(':memory:');
  const g = s.createGame({ title: 'Ever17', status: 'complete', score: 95 }, { vndb_id: 'v19373', routes_state: 'auto' });
  const vndb = { vn: async (id) => ({ vndb_id: id, title: 'Ever17 -the out of infinity-', brand: 'KID', released: '2002-08-29' }), characters: async () => { throw new Error('使わない'); } };
  const make = () => createScanner({ store: s, vndb, saveCover: async () => {}, probe: {}, platform: 'test', wait: 0, inbox });
  const a = make(); a.start(); a.stop();
  assert.equal(one(s, g).routes.length, 9);
  s.updateRoute(one(s, g).routes.find((r) => r.name === '優編 BAD END').id, { status: 'todo' });
  writeFileSync(inbox, JSON.stringify([{ game: g, from: 'v19373', to: 'v17' }]));
  const b = make(); b.start(); b.stop();
  while (readdirSync(dir).includes('inbox.json')) await new Promise((r) => setTimeout(r, 10));
  const x = one(s, g);
  assert.deepEqual([x.vndb_id, x.brand, x.score, x.status, x.routes.length], ['v17', 'KID', 95, 'complete', 11]);
  assert.deepEqual(x.routes.filter((r) => r.status !== 'done').map((r) => r.name), ['優編 BAD END']);
  assert.match(x.order_note, /BAD ENDは条件に入りません/); assert.ok(!x.order_note.includes('EXTRA'));
  b.useRoutes(g, { routes: [{ name: 'つぐみ編' }, { name: 'ココ編', requires: ['つぐみ編'] }], note: '自分の版' });
  const c = make(); c.start(); c.stop(); // 調べて作ったルートは、次の起動でも用意した案に戻さない
  assert.deepEqual([one(s, g).routes_state, one(s, g).order_note, one(s, g).routes.slice(0, 2).map((r) => r.name)], ['searched', '自分の版', ['つぐみ編', 'ココ編']]);
});
