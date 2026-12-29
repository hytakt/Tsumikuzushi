import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/db.mjs';
import { pace, yearStats } from '../src/stats.mjs';
import { createVndb } from '../src/vndb.mjs';
import { createWatcher, findRunningGames } from '../src/watcher.mjs';
import { createApp } from '../src/server.mjs';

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
  const server = createApp({ store, watcher: createWatcher(store, { platform: 'test' }), vndb: createVndb({ fetch: fake }), dataDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); });
  const { port } = server.address();
  const api = async (method, path, body) => {
    const r = await fetch(`http://localhost:${port}${path}`.replace('localhost', '127.0.0.1'), { method, headers: { 'x-app': 'tsumikuzushi' }, body: body && JSON.stringify(body) });
    return [r.status, await r.json()];
  };

  const [, chars] = await api('GET', '/api/vndb/characters?id=v1');
  assert.deepEqual(chars[0], { name: 'ヒロイン', role: 'primary', spoiler: true });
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
