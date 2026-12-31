import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from './db.mjs';
import { detect, findGames, normalize, usefulNames } from './detect.mjs';
import { checkRoutes } from '../public/research.js';
import { routeCandidates } from './vndb.mjs';
import { recommend, seedQueries, slimMeta } from './recommend.mjs';
import { findPast, steamPlayed } from './past.mjs';
import { readProgress, saveDirs } from './saves.mjs';
import { parseExePaths } from './watcher.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/scan.ps1', import.meta.url));
const DAY = 86400000;
const RULE = 6; // 探し方を変えたら増やす。次の起動で探し直す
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
const baseTitle = (t) => t.split(/\s*[〜～－−–—―]|\s+-/)[0];
export const isSame = (name, vn) => { const n = normalize(name); return vn.names.some((t) => normalize(t) === n || normalize(baseTitle(t)) === n); };
// 候補から1つに決める。同じ題名が複数あるときは、圧倒的によく知られているものだけを選ぶ
export function pick(name, hits) {
  const full = hits.filter((h) => h.names.some((t) => normalize(t) === normalize(name))), list = full.length ? full : hits.filter((h) => isSame(name, h));
  if (list.length < 2) return list[0] ?? null;
  const [a, b] = [...list].sort((x, y) => (y.votes ?? 0) - (x.votes ?? 0));
  return (a.votes ?? 0) >= 3 * Math.max(1, b.votes ?? 0) ? a : null;
}

export function createScanner({ store, vndb, saveCover, probe = windowsProbe, inbox = null, platform = process.platform, wait = 1500 }) {
  const status = { phase: platform === 'win32' ? 'idle' : 'unsupported', done: 0, total: 0, added: 0, error: null };
  const sleep = () => new Promise((r) => setTimeout(r, wait));
  const checked = new Set();
  let queue = Promise.resolve(), scanning = false;

  const knownExes = () => new Map(store.all("SELECT id, exe_paths FROM games WHERE exe_paths <> ''").flatMap((g) => parseExePaths(g.exe_paths).map((p) => [p, g.id])));
  const norm = (p) => parseExePaths(p)[0];

  function record(item) {
    const old = store.get('SELECT * FROM found_games WHERE dir = ?', item.dir.toLowerCase());
    const again = old?.state === 'maybe' && (item.strong || (item.likely && store.setting('match_rule') !== RULE));
    if (old && old.state !== 'pending' && !again) return null;
    const linked = item.exes.map((p) => knownExes().get(norm(p))).find(Boolean);
    const state = linked ? 'added' : item.trial ? 'trial' : item.strong ? 'pending' : 'maybe';
    const look = state === 'pending' || (state === 'maybe' && item.likely);
    store.saveFound({ dir: item.dir.toLowerCase(), path: item.dir, names: JSON.stringify(item.names), exes: JSON.stringify(item.exes), engine: item.engine ?? '', past: JSON.stringify(item.past), state, game_id: linked ?? null, suggestions: old?.suggestions ?? '[]' });
    if (linked) store.setPast(linked, item.past);
    return look ? item.dir.toLowerCase() : null;
  }

  async function register(row, vn) {
    const exes = JSON.parse(row.exes), past = JSON.parse(row.past);
    let id = store.get('SELECT id FROM games WHERE vndb_id = ?', vn.vndb_id)?.id;
    if (id) {
      const have = store.game(id).exe_paths, known = new Set(parseExePaths(have));
      store.updateGame(id, { exe_paths: [have.trim(), ...exes.filter((p) => !known.has(norm(p)))].filter(Boolean).join('\n') });
    } else {
      const routes = routeCandidates(await vndb.characters(vn.vndb_id));
      id = store.createGame({ title: vn.title, brand: vn.brand, released: vn.released, length_minutes: vn.length_minutes, status: guessStatus(past), exe_paths: exes.join('\n'), routes }, { vndb_id: vn.vndb_id, cover_nsfw: vn.nsfw ? 1 : 0, routes_state: 'auto' });
      applyPresets();
      await saveCover(id, vn);
      status.added++;
    }
    store.setPast(id, past);
    store.markFound(row.dir, 'added', id);
    return id;
  }

  const byTitle = new Map(Object.values(PRESETS).map((p) => [normalize(p.title), p]));
  const presetFor = (g) => PRESETS[g.vndb_id] ?? byTitle.get(normalize(g.title));
  // アプリが入れた攻略順メモだけを新しいものに替える。自分で書いたメモは残す
  const presetNotes = new Set(Object.values(PRESETS).map((p) => p.note).filter(Boolean));
  function setRoutes(id, routes, o) {
    const auto = store.setting('auto_notes', {}), now = store.game(id).order_note;
    if (now && (presetNotes.has(now) || auto[id] === now)) store.clearOrderNote(id);
    store.replaceRoutes(id, routes, o);
    if (o.note) { auto[id] = o.note; store.setSetting('auto_notes', auto); }
  }
  // 調べて作ったルートを入れる
  function useRoutes(id, body) {
    let r; try { r = checkRoutes(body); } catch (e) { throw new InputError(e.message); }
    store.game(id); setRoutes(id, r.routes, { state: 'searched', note: r.note, source: r.source });
  }
  // 仮のルートにだけ案を当てる。確定したものと手を入れたものは、攻略ページへのリンクだけ付ける
  function applyPresets() {
    const applied = store.setting('preset_applied', {});
    for (const g of store.all('SELECT id, vndb_id, title, routes_state, routes_source FROM games')) {
      const p = presetFor(g); if (!p) continue;
      const sig = JSON.stringify(p.routes ?? null);
      if (p.routes && ['auto', 'preset'].includes(g.routes_state) && (g.routes_state === 'auto' || applied[g.id] !== sig)) {
        setRoutes(g.id, p.routes, { state: 'preset', note: p.note, source: p.source }); applied[g.id] = sig;
      } else if (g.routes_source !== p.source && g.routes_state !== 'searched' && !(g.routes_state === 'ok' && g.routes_source)) store.setRoutesSource(g.id, p.source);
    }
    store.setSetting('preset_applied', applied);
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

  // 題名のまま登録された作品を、あとからVNDBと結びつける
  async function link(id, vn, force = false) {
    const other = store.get('SELECT id, title FROM games WHERE vndb_id = ? AND id <> ?', vn.vndb_id, id);
    const g = store.game(id), had = store.get('SELECT 1 AS hit FROM routes WHERE game_id = ?', id);
    if (other) {
      // 同じ作品が二重に登録されている。ルートを持たない方の記録を、もう片方へ移して1つにする
      if (g.vndb_id || had) throw new InputError(`その作品は『${other.title}』として登録済みです`);
      store.mergeGame(id, other.id);
      return { id: other.id };
    }
    if (g.vndb_id && g.vndb_id !== vn.vndb_id) {
      const p = presetFor(vn), swap = force || ['auto', 'preset'].includes(g.routes_state), list = p?.routes || !swap ? null : routeCandidates(await vndb.characters(vn.vndb_id));
      store.relinkGame(id, vn);
      // 名前が同じルートは進み具合ごと残る
      if (swap) setRoutes(id, p?.routes ?? list, p?.routes ? { state: 'preset', note: p.note, source: p.source } : { state: 'auto' });
      applyPresets(); await saveCover(id, vn);
      return { id };
    }
    store.linkGame(id, vn);
    if (!had) store.replaceRoutes(id, routeCandidates(await vndb.characters(vn.vndb_id)), { state: 'auto' });
    applyPresets();
    if (!g.cover) await saveCover(id, vn);
    return { id };
  }
  // 起動時に一度だけ行う付け替え。data/inbox.json に [{"game":35,"from":"v1","to":"v2"}] の形で置く
  async function readInbox() {
    let list; try { list = JSON.parse(await readFile(inbox, 'utf8')); } catch { return; }
    for (const x of list) if (store.get('SELECT 1 AS hit FROM games WHERE id = ? AND vndb_id = ?', x.game, x.from)) { await link(x.game, await vndb.vn(x.to), true); await sleep(); }
    await rename(inbox, `${inbox}.done`);
  }
  async function linkUnknown() {
    if (store.setting('link_rule') === RULE) return;
    for (const g of store.all("SELECT id, title FROM games WHERE vndb_id IS NULL AND exe_paths <> ''")) {
      const hit = pick(g.title, await vndb.search(g.title)); await sleep();
      if (hit) { await link(g.id, hit).catch((e) => console.error('VNDBとの結びつけ:', e.message)); await sleep(); }
    }
    store.setSetting('link_rule', RULE);
  }

  // もう入っていないゲームの形跡。勝手に登録はせず、候補として見せる
  async function searchPast(raw) {
    const known = [];
    for (const g of store.all("SELECT vndb_id, exe_paths FROM games WHERE exe_paths <> ''")) for (const d of await saveDirs(dirname(g.exe_paths.split(/\r?\n/)[0].trim().replace(/^"|"$/g, '')), RULES[g.vndb_id])) known.push(d.toLowerCase());
    const save = (dir, path, names, past, hits) => {
      const mine = hits.length === 1 && store.get('SELECT id FROM games WHERE vndb_id = ?', hits[0].vndb_id);
      if (mine) store.setPast(mine.id, past);
      store.saveFound({ dir, path, names: JSON.stringify(names), exes: '[]', engine: '', past: JSON.stringify(past), suggestions: JSON.stringify(hits), state: mine ? 'added' : hits.length ? 'past' : 'nohit', game_id: mine?.id ?? null });
    };
    const seen = (dir) => store.get('SELECT 1 AS hit FROM found_games WHERE dir = ?', dir);
    for (const p of await findPast(raw, known)) {
      const dir = `past:${p.dir.toLowerCase()}`;
      if (seen(dir) || seen(p.dir.toLowerCase())) continue;
      await enqueue(async () => {
        const all = new Map(); let sure = null;
        for (const name of p.names.slice(0, 2)) { const hits = await vndb.search(name); await sleep(); sure = pick(name, hits); if (sure) break; for (const h of hits.slice(0, 3)) all.set(h.vndb_id, h); }
        save(dir, `${p.how}：${p.dir}`, p.names, p.past, sure ? [sure] : [...all.values()].slice(0, 4));
      });
    }
    const steam = [...await steamPlayed(raw.drives ?? [])].filter(([id]) => !seen(`steam:${id}`));
    for (let i = 0; i < steam.length; i += 40) await enqueue(async () => {
      const part = steam.slice(i, i + 40), map = await vndb.bySteam(part.map(([id]) => id)); await sleep();
      const cards = map.size ? new Map((await vndb.cards([...new Set(map.values())])).map((c) => [c.vndb_id, c])) : new Map();
      for (const [id, past] of part) { const c = cards.get(map.get(id)); save(`steam:${id}`, `Steamの履歴：約${Math.max(1, Math.round(past.seconds / 3600))}時間`, [c?.title ?? id], past, c ? [c] : []); }
      await sleep();
    });
  }

  // 「遊んだことがある」と選んだ作品をまとめて登録する
  const adding = { done: 0, total: 0 };
  function addPlayed(ids, how) {
    if (!['complete', 'paused', 'backlog'].includes(how)) throw new InputError('状態が正しくありません');
    const list = [...new Set(ids)].filter((id) => /^v\d+$/.test(id) && !store.get('SELECT 1 AS hit FROM games WHERE vndb_id = ?', id)).slice(0, 200);
    if (adding.done === adding.total) Object.assign(adding, { done: 0, total: 0 });
    adding.total += list.length; status.error = null;
    for (const id of list) enqueue(async () => {
      try {
        const vn = await vndb.vn(id); await sleep();
        const game = await register({ dir: `picked:${id}`, exes: '[]', past: '{}' }, vn); await sleep();
        store.bulkStatus([game], how);
      } finally { adding.done++; if (adding.done === adding.total) refreshRecommend(); }
    }).catch((e) => { status.error = e.message; });
    return { count: list.length };
  }
  async function acceptPast(id, vndbId, how) {
    const row = need(id), vn = JSON.parse(row.suggestions).find((x) => x.vndb_id === vndbId) ?? await vndb.vn(vndbId ?? '');
    const game = await register(row, vn);
    if (['complete', 'paused', 'backlog'].includes(how)) store.bulkStatus([game], how);
    return { id: game };
  }

  async function identify(dir, manual = false) {
    const row = store.get("SELECT * FROM found_games WHERE dir = ? AND state IN ('pending', 'maybe', 'trial')", dir);
    if (!row) return;
    const suggestions = new Map();
    for (const name of JSON.parse(row.names).slice(0, 4)) {
      const hits = await vndb.search(name);
      await sleep();
      const hit = pick(name, hits);
      if (hit) { await register(row, hit); await sleep(); return; }
      for (const h of hits.slice(0, 5)) if (suggestions.size < 5) suggestions.set(h.vndb_id, h);
    }
    // エンジンが分からず候補も無いものは、ゲームではないかもしれないので確認欄に出さない
    store.saveFound({ ...row, state: row.state === 'maybe' && !manual && !suggestions.size ? 'maybe' : 'pending', suggestions: JSON.stringify([...suggestions.values()]) });
  }

  // おすすめに使う作品情報。手持ちは30日、手持ち以外の候補は7日ごとに取り直す
  let recoState = 'idle', recoError = null;
  async function refreshRecommend(force = false) {
    if (recoState === 'busy') return;
    recoState = 'busy'; recoError = null;
    try {
      const games = store.games(), have = new Map(store.metas().map((m) => [m.id, m]));
      const old = (iso, days) => !iso || Date.now() - new Date(iso) > days * DAY;
      const need = games.map((g) => g.vndb_id).filter((id) => id && (!have.has(id) || old(have.get(id).fetched_at, 30)));
      for (let i = 0; i < need.length; i += 50) await enqueue(async () => { for (const v of await vndb.details(need.slice(i, i + 50))) store.saveMeta(v.id, slimMeta(v)); await sleep(); });
      const seed = seedQueries(games, store.metas()), sig = JSON.stringify(seed);
      if (seed.tags.length && (force || need.length || old(store.setting('reco_at'), 7) || store.setting('reco_sig') !== sig)) {
        const found = new Map();
        for (const q of vndb.discoverQueries(seed)) await enqueue(async () => { for (const v of await vndb.discover(q)) found.set(v.id, { ...slimMeta(v), ...v.card }); await sleep(); });
        store.setSetting('reco_pool', [...found.values()]); store.setSetting('reco_at', new Date().toISOString()); store.setSetting('reco_sig', sig);
      }
    } catch (e) { recoError = e.message; if (!(e instanceof InputError)) console.error('おすすめの更新エラー:', e); }
    finally { recoState = 'idle'; }
  }
  function recommendations() {
    const plans = store.plans(), games = store.games();
    const r = recommend({ games, metas: store.metas(), candidates: store.setting('reco_pool', []), hidden: new Set(plans.map((p) => p.key)) });
    const owned = new Map(games.filter((g) => g.vndb_id).map((g) => [g.vndb_id, g.id]));
    return { ...r, state: recoState, error: recoError, updated: store.setting('reco_at'),
      queue: plans.filter((p) => p.kind === 'queue'), hidden: plans.filter((p) => p.kind === 'hidden'),
      wish: plans.filter((p) => p.kind === 'wish').map((p) => ({ ...p, owned_id: owned.get(p.key.slice(2)) ?? null })) };
  }

  let syncing = false;
  async function syncProgress() {
    if (syncing || !store.setting('read_saves', true)) return;
    syncing = true;
    const rules = JSON.stringify(RULES), renew = store.setting('progress_rules') !== rules; // 読み取り方が増えたら、同じセーブも読み直す
    try {
      for (const g of store.all("SELECT id, vndb_id, exe_paths, progress FROM games WHERE exe_paths <> ''")) {
        const was = g.progress ? JSON.parse(g.progress) : null;
        const since = was?.routes && !renew ? was.savedAt : null; // 古い版の記録は読み直す
        const dirs = new Set(g.exe_paths.split(/\r?\n/).map((p) => p.trim().replace(/^"|"$/g, '')).filter(Boolean).map((p) => dirname(p)));
        for (const dir of dirs) {
          try { const p = await readProgress(dir, RULES[g.vndb_id], since); if (p) { store.applyProgress(g.id, p); break; } }
          catch (e) { console.error(`セーブデータを読めませんでした（${dir}）:`, e.message); }
        }
      }
      if (renew) store.setSetting('progress_rules', rules);
    } finally { syncing = false; }
  }

  // VNDBへの問い合わせは必ず1件ずつ行う
  const enqueue = (fn) => { const r = queue.then(fn); queue = r.catch(() => {}); return r; };

  async function run() {
    if (scanning || status.phase === 'unsupported') return;
    scanning = true;
    Object.assign(status, { phase: 'searching', done: 0, total: 0, added: 0, error: null });
    try {
      const raw = await probe.collect(), items = await findGames(raw);
      const names = await Promise.resolve(probe.versions(items.map((i) => i.exes[0]))).catch(() => []);
      const byPath = new Map(names.map((v) => [v.path.toLowerCase(), v]));
      for (const i of items) { const v = byPath.get(i.exes[0].toLowerCase()); i.names = usefulNames([...i.names, v?.product, v?.description, i.folder]); }
      store.forgetPending(new Set(items.map((i) => i.dir.toLowerCase())));
      const dirs = items.map(record).filter(Boolean);
      Object.assign(status, { phase: 'matching', total: dirs.length });
      for (const d of dirs) { await enqueue(() => identify(d)); status.done++; }
      await linkUnknownSafely();
      await searchPast(raw).catch((e) => { console.error('以前のゲーム探しエラー:', e.message); });
      store.setSetting('last_scan', new Date().toISOString());
      store.setSetting('match_rule', RULE);
    } catch (e) {
      if (!(e instanceof InputError)) console.error('ゲームの検索エラー:', e);
      status.error = e.message;
    } finally { scanning = false; status.phase = 'idle'; await syncProgress(); refreshRecommend(); }
  }

  const linkUnknownSafely = () => enqueue(linkUnknown).catch((e) => console.error('VNDBとの結びつけエラー:', e.message));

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
    status: () => ({ ...status, adding: { ...adding }, past: store.get("SELECT COUNT(*) AS n FROM found_games WHERE state = 'past'").n, last: store.setting('last_scan'), waiting: store.get("SELECT COUNT(*) AS n FROM found_games WHERE state = 'pending'").n }),
    run, consider, syncProgress, refreshRecommend, recommendations,
    list: () => store.all("SELECT rowid AS id, * FROM found_games WHERE state IN ('pending', 'maybe', 'trial', 'past') ORDER BY state DESC, path").map((r) => ({ id: r.id, path: r.path, engine: r.engine, state: r.state, names: JSON.parse(r.names), suggestions: JSON.parse(r.suggestions) })),
    accept: (id, vndbId, how) => enqueue(() => acceptPast(id, vndbId, how)),
    addPlayed, browse: (q) => enqueue(() => vndb.browse(q)),
    useRoutes,
    link: (id, vndbId) => enqueue(async () => link(id, await vndb.vn(vndbId ?? ''))),
    brands: () => { const m = new Map(); for (const x of store.metas()) for (const d of x.devs) { const o = m.get(d.id) ?? { ...d, n: 0 }; o.n++; m.set(d.id, o); } return [...m.values()].sort((a, b) => b.n - a.n); },
    // VNDBに無い作品は、見つけた名前のまま登録する
    acceptAsIs(id) {
      const r = need(id), past = JSON.parse(r.past);
      const game = store.createGame({ title: JSON.parse(r.names)[0] ?? r.path.split(/[\\/]/).pop(), status: guessStatus(past), exe_paths: JSON.parse(r.exes).join('\n') });
      store.setPast(game, past); store.markFound(r.dir, 'added', game);
      return { id: game };
    },
    lookup: (id) => enqueue(async () => { const r = need(id); await identify(r.dir, true); return { added: store.get('SELECT state FROM found_games WHERE rowid = ?', id).state === 'added' }; }),
    ignore: (id) => store.markFound(need(id).dir, 'ignored', null),
    start() {
      applyPresets();
      syncProgress(); saveTimer = setInterval(syncProgress, 60000); saveTimer.unref();
      if (inbox) enqueue(readInbox).catch((e) => console.error('付け替えのエラー:', e.message));
      if (status.phase === 'unsupported') return;
      enqueue(refreshAuto).catch((e) => console.error('ルートの更新エラー:', e.message));
      const due = () => { const last = store.setting('last_scan'); if (store.setting('auto_scan', true) && (!last || Date.now() - new Date(last) > DAY || store.setting('match_rule') !== RULE)) run(); };
      due(); timer = setInterval(due, 3600000); timer.unref();
    },
    stop: () => { clearInterval(timer); clearInterval(saveTimer); },
  };
}
