import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from './db.mjs';
import { detect, findGames, normalize, usefulNames } from './detect.mjs';
import { routeCandidates } from './vndb.mjs';
import { readProgress } from './saves.mjs';
import { parseExePaths } from './watcher.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/scan.ps1', import.meta.url));
const DAY = 86400000;
const PRESETS = JSON.parse(readFileSync(new URL('../presets/routes.json', import.meta.url), 'utf8'));
const RULES = JSON.parse(readFileSync(new URL('../presets/progress.json', import.meta.url), 'utf8'));

function powershell(args, input = '') {
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    p.stdout.on('data', (c) => chunks.push(c));
    p.on('error', reject);
    p.on('close', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('PCの情報を読み取れませんでした')); } });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}
export const windowsProbe = {
  collect: () => powershell([]),
  versions: (paths) => (paths.length ? powershell(['-VersionInfo'], `${paths.join('\n')}\n`) : []),
};

// 起動履歴から状態を推定する。クリア済みかどうかは分からない
export const guessStatus = (past, now = Date.now()) => (!past?.runs && !past?.last ? 'backlog' : past.last && now - new Date(past.last) < 30 * DAY ? 'playing' : 'paused');

// 「題名 -副題-」は題名だけでも同じ作品とみなす
export const isSame = (name, vn) => { const n = normalize(name); return vn.names.some((t) => normalize(t) === n || normalize(t.split(/\s+[-－—~～〜]/)[0]) === n); };

export function createScanner({ store, vndb, saveCover, probe = windowsProbe, platform = process.platform, wait = 1500 }) {
  const status = { phase: platform === 'win32' ? 'idle' : 'unsupported', done: 0, total: 0, added: 0, error: null };
  const sleep = () => new Promise((r) => setTimeout(r, wait));
  const checked = new Set();
  let queue = Promise.resolve(), scanning = false;

  const knownExes = () => new Map(store.all("SELECT id, exe_paths FROM games WHERE exe_paths <> ''").flatMap((g) => parseExePaths(g.exe_paths).map((p) => [p, g.id])));
  const norm = (p) => parseExePaths(p)[0];

  function record(item) {
    const old = store.get('SELECT * FROM found_games WHERE dir = ?', item.dir.toLowerCase());
    if (old && old.state !== 'pending' && !(old.state === 'maybe' && item.strong)) return null;
    const linked = item.exes.map((p) => knownExes().get(norm(p))).find(Boolean);
    const state = linked ? 'added' : item.trial ? 'trial' : item.strong ? 'pending' : 'maybe';
    store.saveFound({ dir: item.dir.toLowerCase(), path: item.dir, names: JSON.stringify(item.names), exes: JSON.stringify(item.exes), engine: item.engine ?? '', past: JSON.stringify(item.past), state, game_id: linked ?? null, suggestions: old?.suggestions ?? '[]' });
    if (linked) store.setPast(linked, item.past);
    return state === 'pending' ? item.dir.toLowerCase() : null;
  }

  async function register(row, vn) {
    const exes = JSON.parse(row.exes), past = JSON.parse(row.past);
    let id = store.get('SELECT id FROM games WHERE vndb_id = ?', vn.vndb_id)?.id;
    if (id) {
      const have = store.game(id).exe_paths, known = new Set(parseExePaths(have));
      store.updateGame(id, { exe_paths: [have.trim(), ...exes.filter((p) => !known.has(norm(p)))].filter(Boolean).join('\n') });
    } else {
      const routes = PRESETS[vn.vndb_id] ? [] : routeCandidates(await vndb.characters(vn.vndb_id));
      id = store.createGame({ title: vn.title, brand: vn.brand, released: vn.released, length_minutes: vn.length_minutes, status: guessStatus(past), exe_paths: exes.join('\n'), routes }, { vndb_id: vn.vndb_id, cover_nsfw: vn.nsfw ? 1 : 0, routes_state: 'auto' });
      applyPresets();
      await saveCover(id, vn);
      status.added++;
    }
    store.setPast(id, past);
    store.markFound(row.dir, 'added', id);
    return id;
  }

  function applyPresets() {
    for (const g of store.all("SELECT id, vndb_id FROM games WHERE routes_state = 'auto'")) {
      const p = PRESETS[g.vndb_id];
      if (p) store.replaceRoutes(g.id, p.routes, { state: 'preset', note: p.note, source: p.source });
    }
  }
  // 以前の版で入れた仮のルートを、今の選び方で作り直す
  async function refreshAuto() {
    if (store.setting('routes_rule') === 2) return;
    for (const g of store.all("SELECT id, vndb_id FROM games WHERE routes_state = 'auto' AND vndb_id IS NOT NULL")) {
      const list = routeCandidates(await vndb.characters(g.vndb_id));
      if (list.length && store.game(g.id).routes_state === 'auto') store.replaceRoutes(g.id, list, { state: 'auto' });
      await sleep();
    }
    store.setSetting('routes_rule', 2);
  }

  async function identify(dir) {
    const row = store.get("SELECT * FROM found_games WHERE dir = ? AND state IN ('pending', 'maybe', 'trial')", dir);
    if (!row) return;
    const suggestions = new Map();
    for (const name of JSON.parse(row.names).slice(0, 4)) {
      const hits = await vndb.search(name);
      await sleep();
      const full = hits.filter((h) => h.names.some((t) => normalize(t) === normalize(name)));
      const exact = full.length === 1 ? full : hits.filter((h) => isSame(name, h));
      if (exact.length === 1) { await register(row, exact[0]); await sleep(); return; }
      for (const h of [...exact, ...hits.slice(0, 4)]) if (suggestions.size < 5) suggestions.set(h.vndb_id, h);
    }
    store.saveFound({ ...row, state: 'pending', suggestions: JSON.stringify([...suggestions.values()]) });
  }

  let syncing = false;
  async function syncProgress() {
    if (syncing || !store.setting('read_saves', true)) return;
    syncing = true;
    try {
      for (const g of store.all("SELECT id, vndb_id, exe_paths, progress FROM games WHERE exe_paths <> ''")) {
        const was = g.progress ? JSON.parse(g.progress) : null;
        const since = was?.routes ? was.savedAt : null; // 古い版の記録は読み直す
        const dirs = new Set(g.exe_paths.split(/\r?\n/).map((p) => p.trim().replace(/^"|"$/g, '')).filter(Boolean).map((p) => dirname(p)));
        for (const dir of dirs) {
          try { const p = await readProgress(dir, RULES[g.vndb_id], since); if (p) { store.applyProgress(g.id, p); break; } }
          catch (e) { console.error(`セーブデータを読めませんでした（${dir}）:`, e.message); }
        }
      }
    } finally { syncing = false; }
  }

  // VNDBへの問い合わせは必ず1件ずつ行う
  const enqueue = (fn) => { const r = queue.then(fn); queue = r.catch(() => {}); return r; };

  async function run() {
    if (scanning || status.phase === 'unsupported') return;
    scanning = true;
    Object.assign(status, { phase: 'searching', done: 0, total: 0, added: 0, error: null });
    try {
      const items = await findGames(await probe.collect());
      const names = await Promise.resolve(probe.versions(items.map((i) => i.exes[0]))).catch(() => []);
      const byPath = new Map(names.map((v) => [v.path.toLowerCase(), v]));
      for (const i of items) { const v = byPath.get(i.exes[0].toLowerCase()); i.names = usefulNames([...i.names, v?.product, v?.description, i.folder]); }
      store.forgetPending(new Set(items.map((i) => i.dir.toLowerCase())));
      const dirs = items.map(record).filter(Boolean);
      Object.assign(status, { phase: 'matching', total: dirs.length });
      for (const d of dirs) { await enqueue(() => identify(d)); status.done++; }
      store.setSetting('last_scan', new Date().toISOString());
      store.setSetting('match_rule', 3);
    } catch (e) {
      if (!(e instanceof InputError)) console.error('ゲームの検索エラー:', e);
      status.error = e.message;
    } finally { scanning = false; status.phase = 'idle'; await syncProgress(); }
  }

  // 起動中の未登録プログラムがノベルゲームなら、その場で登録する
  async function consider(p) {
    if (!p.path || checked.has(p.path.toLowerCase())) return;
    checked.add(p.path.toLowerCase());
    if (knownExes().has(norm(p.path))) return;
    const d = await detect(dirname(p.path));
    if (!d?.engine || !d.exes.some((e) => e.toLowerCase() === p.path.toLowerCase())) return;
    const exes = [p.path, ...d.exes.filter((e) => e.toLowerCase() !== p.path.toLowerCase())].slice(0, 5);
    const [v] = await Promise.resolve(probe.versions([p.path])).catch(() => []);
    const names = usefulNames([p.title, v?.product, v?.description, d.dir.split(/[\\/]/).pop()]);
    const dir = record({ dir: d.dir, exes, engine: d.engine, names, strong: true, trial: /体験版|trial/i.test(`${p.title}${d.dir}`), past: { runs: 1, seconds: 0, last: new Date().toISOString() } });
    if (dir) await enqueue(() => identify(dir)).catch(() => {});
  }

  const need = (id) => { const r = store.get('SELECT rowid AS id, * FROM found_games WHERE rowid = ?', id); if (!r) throw Object.assign(new InputError('候補が見つかりません'), { status: 404 }); return r; };
  let timer, saveTimer;
  return {
    status: () => ({ ...status, last: store.setting('last_scan'), waiting: store.get("SELECT COUNT(*) AS n FROM found_games WHERE state = 'pending'").n }),
    run, consider, syncProgress,
    list: () => store.all("SELECT rowid AS id, * FROM found_games WHERE state IN ('pending', 'maybe', 'trial') ORDER BY state DESC, path").map((r) => ({ id: r.id, path: r.path, engine: r.engine, state: r.state, names: JSON.parse(r.names), suggestions: JSON.parse(r.suggestions) })),
    accept: (id, vndbId) => enqueue(async () => ({ id: await register(need(id), await vndb.vn(vndbId ?? '')) })),
    // VNDBに無い作品は、見つけた名前のまま登録する
    acceptAsIs(id) {
      const r = need(id), past = JSON.parse(r.past);
      const game = store.createGame({ title: JSON.parse(r.names)[0] ?? r.path.split(/[\\/]/).pop(), status: guessStatus(past), exe_paths: JSON.parse(r.exes).join('\n') });
      store.setPast(game, past); store.markFound(r.dir, 'added', game);
      return { id: game };
    },
    lookup: (id) => enqueue(async () => { const r = need(id); await identify(r.dir); return { added: store.get('SELECT state FROM found_games WHERE rowid = ?', id).state === 'added' }; }),
    ignore: (id) => store.markFound(need(id).dir, 'ignored', null),
    start() {
      applyPresets();
      syncProgress(); saveTimer = setInterval(syncProgress, 60000); saveTimer.unref();
      if (status.phase === 'unsupported') return;
      enqueue(refreshAuto).catch((e) => console.error('ルートの更新エラー:', e.message));
      const due = () => { const last = store.setting('last_scan'); if (store.setting('auto_scan', true) && (!last || Date.now() - new Date(last) > DAY || store.setting('match_rule') !== 3)) run(); };
      due(); timer = setInterval(due, 3600000); timer.unref();
    },
    stop: () => { clearInterval(timer); clearInterval(saveTimer); },
  };
}
