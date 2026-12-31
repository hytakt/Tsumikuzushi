import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const GAME_STATUS = ['backlog', 'playing', 'paused', 'complete'];
export const ROUTE_STATUS = ['todo', 'doing', 'done'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS games (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'backlog' CHECK (status IN ('backlog','playing','paused','complete')),
  purchased_on TEXT,
  store TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL DEFAULT '' CHECK (format IN ('','dl','package')),
  released TEXT,
  length_minutes INTEGER,
  score INTEGER CHECK (score BETWEEN 0 AND 100),
  review TEXT NOT NULL DEFAULT '',
  resume_note TEXT NOT NULL DEFAULT '',
  order_note TEXT NOT NULL DEFAULT '',
  exe_paths TEXT NOT NULL DEFAULT '',
  vndb_id TEXT,
  cover TEXT,
  cover_nsfw INTEGER NOT NULL DEFAULT 0,
  completed_on TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS routes (
  id INTEGER PRIMARY KEY,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','doing','done')),
  spoiler INTEGER NOT NULL DEFAULT 0,
  score INTEGER CHECK (score BETWEEN 0 AND 100),
  review TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  cleared_on TEXT
);
CREATE INDEX IF NOT EXISTS routes_game ON routes(game_id);
CREATE TABLE IF NOT EXISTS route_dependencies (
  route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  requires_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  PRIMARY KEY (route_id, requires_id),
  CHECK (route_id <> requires_id)
);
CREATE TABLE IF NOT EXISTS play_sessions (
  id INTEGER PRIMARY KEY,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  route_id INTEGER REFERENCES routes(id) ON DELETE SET NULL,
  started_at TEXT NOT NULL,
  seconds INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL CHECK (source IN ('auto','timer','manual')),
  running INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sessions_game ON play_sessions(game_id);
-- しゃべったり書いたりした感想の素材と、それをまとめた記事（作品ごとに1本）
CREATE TABLE IF NOT EXISTS memos (
  id INTEGER PRIMARY KEY,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  route_id INTEGER REFERENCES routes(id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memos_game ON memos(game_id);
CREATE TABLE IF NOT EXISTS articles (
  game_id INTEGER PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS found_games (
  dir TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  names TEXT NOT NULL,
  exes TEXT NOT NULL,
  engine TEXT NOT NULL,
  past TEXT NOT NULL,
  suggestions TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL,
  game_id INTEGER REFERENCES games(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS vn_meta (vndb_id TEXT PRIMARY KEY, data TEXT NOT NULL, fetched_at TEXT NOT NULL);
-- key は g:作品のID または v:VNDBのID。queue=次にやる / wish=気になる / hidden=今は勧めない
CREATE TABLE IF NOT EXISTS plans (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('queue','wish','hidden')),
  position INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export class InputError extends Error {}

export const localDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const text = (max) => (v) => {
  const s = String(v ?? '');
  if (s.length > max) throw new InputError(`${max}文字以内で入力してください`);
  return s;
};
const required = (label) => (v) => {
  const s = text(300)(v).trim();
  if (!s) throw new InputError(`${label}を入力してください`);
  return s;
};
const oneOf = (list) => (v) => {
  if (!list.includes(v)) throw new InputError(`不正な値です: ${v}`);
  return v;
};
const date = (v) => {
  if (v === null || v === '' || v === undefined) return null;
  const d = new Date(`${v}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(+d) || d.toISOString().slice(0, 10) !== v)
    throw new InputError('日付が正しくありません');
  return v;
};
const int = (min, max, label) => (v) => {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new InputError(`${label}は${min}〜${max}の整数で入力してください`);
  return n;
};
const flag = (v) => (v ? 1 : 0);

const GAME_FIELDS = {
  title: required('タイトル'), brand: text(300), status: oneOf(GAME_STATUS), purchased_on: date,
  store: text(300), format: oneOf(['', 'dl', 'package']), released: (v) => (v ? text(20)(v) : null),
  length_minutes: int(0, 100000, '想定プレイ時間'), score: int(0, 100, '点数'), comment: text(200), review: text(50000),
  resume_note: text(5000), order_note: text(5000), exe_paths: text(5000), completed_on: date,
};
const ROUTE_FIELDS = {
  name: required('ルート名'), status: oneOf(ROUTE_STATUS), spoiler: flag, score: int(0, 100, '点数'),
  review: text(50000), note: text(5000), cleared_on: date,
};

const memoText = (v) => { const s = text(50000)(v).trim(); if (!s) throw new InputError('感想が空です'); return s; };
const ARTICLE_FIELDS = { title: text(300), body: text(100000), url: (v) => { const s = text(500)(v).trim(); if (s && !/^https:\/\//.test(s)) throw new InputError('記事のURLは https:// から始めてください'); return s; } };
const clean = (input, fields) =>
  Object.fromEntries(Object.entries(input).filter(([k]) => k in fields).map(([k, v]) => [k, fields[k](v)]));

const TABLES = ['games', 'routes', 'route_dependencies', 'play_sessions'];
const LATER = ['plans', 'memos', 'articles']; // あとから増えた表。古いバックアップには無い

export function openStore(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // 1.0 からの移行：このアプリを使う前のプレイ時間
  if (!db.prepare('PRAGMA table_info(games)').all().some((c) => c.name === 'past_seconds'))
    db.exec('ALTER TABLE games ADD COLUMN past_seconds INTEGER NOT NULL DEFAULT 0; ALTER TABLE games ADD COLUMN past_last TEXT;');
  // routes_state: auto=VNDBのキャラから作った仮 / preset=調べた案 / searched=調べて作った / edited=手を入れた仮 / ok=確定
  if (!db.prepare('PRAGMA table_info(games)').all().some((c) => c.name === 'routes_state'))
    db.exec("ALTER TABLE games ADD COLUMN routes_state TEXT NOT NULL DEFAULT 'ok'; ALTER TABLE games ADD COLUMN routes_source TEXT; UPDATE games SET routes_state = 'auto' WHERE vndb_id IS NOT NULL AND id IN (SELECT game_id FROM found_games WHERE state = 'added');");

  if (!db.prepare('PRAGMA table_info(games)').all().some((c) => c.name === 'progress')) db.exec('ALTER TABLE games ADD COLUMN progress TEXT;');
  if (!db.prepare('PRAGMA table_info(games)').all().some((c) => c.name === 'comment')) db.exec("ALTER TABLE games ADD COLUMN comment TEXT NOT NULL DEFAULT '';");

  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const get = (sql, ...p) => db.prepare(sql).get(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  const tx = (fn) => {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const insert = (table, row) => {
    const k = Object.keys(row);
    return Number(run(`INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`, ...Object.values(row)).lastInsertRowid);
  };
  const update = (table, id, row) => {
    const k = Object.keys(row);
    if (k.length) run(`UPDATE ${table} SET ${k.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...Object.values(row), id);
  };
  const need = (table, id, label) => {
    const row = get(`SELECT * FROM ${table} WHERE id = ?`, id);
    if (!row) throw Object.assign(new InputError(`${label}が見つかりません`), { status: 404 });
    return row;
  };

  // ルートの進み具合に合わせて作品の状態を進める
  function syncGameStatus(gameId) {
    const game = need('games', gameId, '作品');
    const routes = all('SELECT status FROM routes WHERE game_id = ?', gameId);
    if (!routes.length) return;
    // 仮のルートが全部終わっても、まだコンプとは決めない
    const allDone = game.routes_state === 'ok' && routes.every((r) => r.status === 'done');
    if (game.routes_state !== 'ok' && game.status === 'complete') return;
    if (allDone && game.status !== 'complete') update('games', gameId, { status: 'complete', completed_on: localDate() });
    else if (!allDone && game.status === 'complete') update('games', gameId, { status: 'playing', completed_on: null });
    else if (!allDone && game.status !== 'playing' && routes.some((r) => r.status === 'doing')) update('games', gameId, { status: 'playing' });
  }

  function setRequires(route, ids) {
    const requires = [...new Set(ids.map(Number))];
    const siblings = new Set(all('SELECT id FROM routes WHERE game_id = ?', route.game_id).map((r) => r.id));
    if (requires.some((id) => !siblings.has(id) || id === route.id)) throw new InputError('解放条件に指定できないルートが含まれています');
    run('DELETE FROM route_dependencies WHERE route_id = ?', route.id);
    for (const id of requires) insert('route_dependencies', { route_id: route.id, requires_id: id });
    const loop = get(`WITH RECURSIVE up(id) AS (
      SELECT requires_id FROM route_dependencies WHERE route_id = ?
      UNION SELECT d.requires_id FROM route_dependencies d JOIN up ON d.route_id = up.id
    ) SELECT 1 AS hit FROM up WHERE id = ?`, route.id, route.id);
    if (loop) throw new InputError('解放条件が循環しています（お互いをクリアしないと進めません）');
  }

  const markEdited = (gameId) => run("UPDATE games SET routes_state = 'edited' WHERE id = ? AND routes_state IN ('auto', 'preset', 'searched')", gameId);

  const store = {
    // 仮のルートを差し替える。同じ名前のルートの進捗と、手を入れたルートは残す
    replaceRoutes(gameId, list, { state, note = '', source = null }) {
      tx(() => {
        const complete = store.game(gameId).status === 'complete'; // コンプ済みの作品は、増えたルートもクリア扱い
        const old = all('SELECT * FROM routes WHERE game_id = ? ORDER BY position, id', gameId);
        const used = new Set();
        const find = (name) => {
          // 案が名だけのときは、姓名のそろった元の名前を生かす
          const parts = old.filter((o) => !used.has(o.id) && o.name.split(/[\s・＝]+/).includes(name));
          const hit = old.find((o) => !used.has(o.id) && o.name === name) ?? (parts.length === 1 ? parts[0] : undefined);
          if (hit) used.add(hit.id);
          return hit;
        };
        const ids = list.map((r, i) => {
          const hit = find(r.name);
          if (!hit) return insert('routes', { game_id: gameId, name: r.name, spoiler: r.spoiler ? 1 : 0, position: i, status: complete ? 'done' : 'todo' });
          update('routes', hit.id, { spoiler: r.spoiler ? 1 : 0, position: i });
          return hit.id;
        });
        old.filter((o) => !ids.includes(o.id)).forEach((o, i) => {
          if ((complete || o.status === 'todo') && !o.note && !o.review && o.score === null) run('DELETE FROM routes WHERE id = ?', o.id);
          else update('routes', o.id, { position: list.length + i });
        });
        for (const id of ids) run('DELETE FROM route_dependencies WHERE route_id = ?', id);
        list.forEach((r, i) => { for (const d of r.requires ?? []) insert('route_dependencies', { route_id: ids[i], requires_id: ids[d] }); });
        update('games', gameId, { routes_state: state, routes_source: source });
        if (note) run("UPDATE games SET order_note = ? WHERE id = ? AND order_note = ''", note, gameId);
      });
    },
    // セーブデータで分かった分だけ進める。戻すことはなく、同じ印は一度しか使わないので手で直した内容を上書きしない
    applyProgress(gameId, p) {
      tx(() => {
        const game = need('games', gameId, '作品'), old = game.progress ? JSON.parse(game.progress) : null;
        const applied = new Set(old?.applied ?? []);
        const on = old && old.savedAt !== p.savedAt ? localDate(new Date(p.savedAt)) : null; // 初回や、同じセーブの読み直しでは、いつクリアしたか分からない
        const once = (key, fn) => { if (!applied.has(key)) { applied.add(key); fn(); } };
        const match = (name) => all('SELECT * FROM routes WHERE game_id = ?', gameId).filter((r) => r.name.includes(name));
        // セーブがあるなら積みではない
        if (game.status === 'backlog') once('opened', () => update('games', gameId, { status: Date.now() - new Date(p.savedAt) < 30 * 86400000 ? 'playing' : 'paused' }));
        for (const n of p.started) for (const r of match(n)) once(`s:${n}`, () => { if (r.status === 'todo') update('routes', r.id, { status: 'doing' }); });
        for (const n of p.done) { const hit = match(n); if (hit.length === 1) once(`d:${n}`, () => { if (hit[0].status !== 'done') update('routes', hit[0].id, { status: 'done', cleared_on: on }); }); }
        if (p.complete) once('complete', () => {
          run("UPDATE routes SET status = 'done', cleared_on = COALESCE(cleared_on, ?) WHERE game_id = ? AND status <> 'done'", on, gameId);
          update('games', gameId, { routes_state: 'ok' });
          if (game.status !== 'complete') update('games', gameId, { status: 'complete', completed_on: on });
        });
        const played = get('SELECT COALESCE(SUM(seconds), 0) AS n, MAX(started_at) AS last FROM play_sessions WHERE game_id = ?', gameId);
        const row = { progress: JSON.stringify({ savedAt: p.savedAt, percent: p.percent, stage: p.stage ?? null, routes: p.routes ?? {}, applied: [...applied] }) };
        if (p.playSeconds) row.past_seconds = Math.max(0, p.playSeconds - played.n, played.n ? 0 : game.past_seconds);
        if (!game.past_last || game.past_last < p.savedAt) row.past_last = p.savedAt;
        update('games', gameId, row);
        if (p.done.length && all('SELECT status FROM routes WHERE game_id = ?', gameId).every((r) => r.status === 'done')) syncGameStatus(gameId);
      });
    },
    metas: () => all('SELECT * FROM vn_meta').map((m) => ({ ...JSON.parse(m.data), id: m.vndb_id, fetched_at: m.fetched_at })),
    saveMeta(id, data) { run('INSERT INTO vn_meta VALUES (?, ?, ?) ON CONFLICT(vndb_id) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at', id, JSON.stringify(data), new Date().toISOString()); },
    // コンプした作品や消した作品は、予定から自然に外れる
    plans() {
      const open = new Map(all('SELECT id, title, status FROM games').map((g) => [`g:${g.id}`, g]));
      return all('SELECT * FROM plans ORDER BY position, created_at').filter((p) => !p.key.startsWith('g:') || (open.has(p.key) && open.get(p.key).status !== 'complete'))
        .map((p) => ({ key: p.key, kind: p.kind, created_at: p.created_at, ...JSON.parse(p.data), ...(p.key.startsWith('g:') ? { id: open.get(p.key).id, title: open.get(p.key).title } : {}) }));
    },
    setPlan({ key, kind, data = {} }) {
      if (!/^(g:\d+|v:v\d+)$/.test(key ?? '')) throw new InputError('対象の作品が正しくありません');
      if (kind === null) { run('DELETE FROM plans WHERE key = ?', key); return; }
      oneOf(['queue', 'wish', 'hidden'])(kind);
      if (key.startsWith('g:')) need('games', Number(key.slice(2)), '作品');
      if ((kind === 'queue') !== key.startsWith('g:') && kind !== 'hidden') throw new InputError('この作品はその一覧に入れられません');
      const card = Object.fromEntries(['title', 'brand', 'image', 'nsfw', 'length', 'released', 'note'].filter((k) => k in data).map((k) => [k, typeof data[k] === 'string' ? text(500)(data[k]) : data[k]]));
      const { n } = get('SELECT COALESCE(MAX(position), 0) + 1 AS n FROM plans WHERE kind = ?', kind);
      run('INSERT INTO plans VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, position = excluded.position, data = excluded.data', key, kind, n, JSON.stringify(card), new Date().toISOString());
    },
    orderPlans(keys) { tx(() => keys.forEach((k, i) => run('UPDATE plans SET position = ? WHERE key = ?', i, String(k)))); },
    setRoutesSource(gameId, url) { run('UPDATE games SET routes_source = ? WHERE id = ?', url, gameId); },
    confirmRoutes(ids) { tx(() => { for (const id of ids.map(Number)) { need('games', id, '作品'); run("UPDATE games SET routes_state = 'ok' WHERE id = ?", id); if (store.game(id).status !== 'complete') syncGameStatus(id); } }); },

    db, all, get,
    close: () => db.close(),

    games() {
      const deps = Map.groupBy(all('SELECT * FROM route_dependencies'), (d) => d.route_id);
      const routes = Map.groupBy(
        all('SELECT * FROM routes ORDER BY position, id').map((r) => ({ ...r, requires: (deps.get(r.id) ?? []).map((d) => d.requires_id) })),
        (r) => r.game_id);
      const memos = new Map(all('SELECT game_id, COUNT(*) AS n FROM memos GROUP BY game_id').map((m) => [m.game_id, m.n]));
      const articles = new Map(all("SELECT game_id, title, url FROM articles WHERE title <> '' OR body <> ''").map((a) => [a.game_id, { title: a.title, url: a.url }]));
      return all(`SELECT g.*, COALESCE(s.total, 0) + g.past_seconds AS total_seconds, MAX(COALESCE(s.last, ''), COALESCE(g.past_last, '')) AS last_played
        FROM games g LEFT JOIN (SELECT game_id, SUM(seconds) AS total, MAX(started_at) AS last FROM play_sessions GROUP BY game_id) s
        ON s.game_id = g.id ORDER BY g.id DESC`).map((g) => ({ ...g, last_played: g.last_played || null, progress: g.progress ? JSON.parse(g.progress) : null, memo_count: memos.get(g.id) ?? 0, article: articles.get(g.id) ?? null, routes: routes.get(g.id) ?? [] }));
    },
    game: (id) => need('games', id, '作品'),

    createGame(input, extra = {}) {
      const row = clean({ title: '', ...input }, GAME_FIELDS);
      if (row.status === 'complete' && !('completed_on' in row)) row.completed_on = localDate();
      return tx(() => {
        const id = insert('games', { ...row, ...extra, created_at: new Date().toISOString() });
        (input.routes ?? []).forEach((r, i) => insert('routes', { ...clean(r, ROUTE_FIELDS), game_id: id, position: i }));
        return id;
      });
    },
    updateGame(id, input) {
      const before = need('games', id, '作品');
      const row = clean(input, GAME_FIELDS);
      if (row.status && row.status !== before.status && !('completed_on' in row))
        row.completed_on = row.status === 'complete' ? localDate() : null;
      update('games', id, row);
    },
    linkGame(id, vn) {
      need('games', id, '作品');
      run("UPDATE games SET vndb_id = ?, brand = CASE WHEN brand = '' THEN ? ELSE brand END, released = COALESCE(released, ?), length_minutes = COALESCE(length_minutes, ?), cover_nsfw = ? WHERE id = ?", vn.vndb_id, vn.brand ?? '', vn.released ?? null, vn.length_minutes ?? null, vn.nsfw ? 1 : 0, id);
    },
    // 同じ作品の別の版（リメイクと原作など）に付け替える。点数・感想・プレイ記録はそのまま残る
    relinkGame(id, vn) {
      need('games', id, '作品');
      update('games', id, { vndb_id: vn.vndb_id, title: vn.title, brand: vn.brand ?? '', released: vn.released ?? null, length_minutes: vn.length_minutes ?? null, cover: null, cover_nsfw: vn.nsfw ? 1 : 0, routes_source: null });
    },
    clearOrderNote(id) { run("UPDATE games SET order_note = '' WHERE id = ?", id); },
    // 二重に登録された作品を1つにする。from の記録を to に移してから from を消す
    mergeGame(from, to) {
      const a = need('games', from, '作品'), b = need('games', to, '作品');
      if (get('SELECT 1 AS hit FROM play_sessions WHERE game_id = ? AND running = 1', from)) throw new InputError('計測中の作品はまとめられません');
      const join = (k) => [b[k], a[k]].filter((t) => t.trim()).join('\n');
      tx(() => {
        update('games', to, {
          exe_paths: join('exe_paths'), review: join('review'), resume_note: join('resume_note'), order_note: join('order_note'),
          score: b.score ?? a.score, comment: b.comment || a.comment, purchased_on: b.purchased_on ?? a.purchased_on, store: b.store || a.store, format: b.format || a.format, completed_on: b.completed_on ?? a.completed_on,
          past_seconds: Math.max(a.past_seconds, b.past_seconds), past_last: [a.past_last, b.past_last].filter(Boolean).sort().pop() ?? null,
        });
        run('UPDATE play_sessions SET game_id = ?, route_id = NULL WHERE game_id = ?', to, from);
        run('UPDATE found_games SET game_id = ? WHERE game_id = ?', to, from);
        run('UPDATE memos SET game_id = ?, route_id = NULL WHERE game_id = ?', to, from);
        // 記事が両方にあるときは、消さずにもう片方の感想として残す
        const art = get('SELECT * FROM articles WHERE game_id = ?', from);
        if (art && !run('UPDATE OR IGNORE articles SET game_id = ? WHERE game_id = ?', to, from).changes) insert('memos', { game_id: to, body: `${art.title}\n${art.body}`.trim(), created_at: art.updated_at });
        run('UPDATE OR IGNORE plans SET key = ? WHERE key = ?', `g:${to}`, `g:${from}`);
        run('DELETE FROM plans WHERE key = ?', `g:${from}`);
        run('DELETE FROM games WHERE id = ?', from);
      });
    },
    setCover: (id, cover) => update('games', id, { cover }),
    // Windowsの起動履歴にあった時間。二重に数えないよう、計測を始める前の作品にだけ入れる
    setPast(id, past) {
      if (past?.last && !get('SELECT 1 AS hit FROM play_sessions WHERE game_id = ?', id)) run('UPDATE games SET past_seconds = MAX(past_seconds, ?), past_last = ? WHERE id = ?', past.seconds, past.last, id);
    },
    saveFound({ dir, path, names, exes, engine, past, suggestions, state, game_id }) {
      run(`INSERT INTO found_games (dir, path, names, exes, engine, past, suggestions, state, game_id) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(dir) DO UPDATE SET names = excluded.names, exes = excluded.exes, engine = excluded.engine, past = excluded.past, suggestions = excluded.suggestions, state = excluded.state, game_id = excluded.game_id`, dir, path, names, exes, engine, past, suggestions, state, game_id ?? null);
    },
    forgetPending(keep) { for (const f of all("SELECT dir FROM found_games WHERE state IN ('pending', 'maybe', 'trial')")) if (!keep.has(f.dir)) run('DELETE FROM found_games WHERE dir = ?', f.dir); },
    markFound(dir, state, gameId) { run('UPDATE found_games SET state = ?, game_id = ? WHERE dir = ?', state, gameId, dir); },
    // まとめて変更。過去にコンプした作品は日付が分からないので空のままにし、年間集計に混ぜない
    bulkStatus(ids, status) {
      oneOf(GAME_STATUS)(status);
      tx(() => { for (const id of ids.map(Number)) {
        need('games', id, '作品');
        update('games', id, { status, completed_on: null });
        if (status === 'complete') run("UPDATE routes SET status = 'done' WHERE game_id = ?", id);
      } });
    },
    deleteGame(id) { need('games', id, '作品'); run('DELETE FROM games WHERE id = ?', id); },

    createRoute(gameId, input) {
      need('games', gameId, '作品');
      return tx(() => {
        const { n } = get('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM routes WHERE game_id = ?', gameId);
        const row = clean({ name: '', ...input }, ROUTE_FIELDS);
        if (row.status === 'done' && !row.cleared_on) row.cleared_on = localDate();
        const id = insert('routes', { ...row, game_id: gameId, position: n });
        if (input.requires) setRequires(need('routes', id, 'ルート'), input.requires);
        markEdited(gameId);
        syncGameStatus(gameId);
        return id;
      });
    },
    updateRoute(id, input) {
      const before = need('routes', id, 'ルート');
      const row = clean(input, ROUTE_FIELDS);
      if (row.status && row.status !== before.status && !row.cleared_on)
        row.cleared_on = row.status === 'done' ? localDate() : null;
      tx(() => {
        update('routes', id, row);
        if (input.requires) setRequires(before, input.requires);
        if (input.requires || (row.name && row.name !== before.name)) markEdited(before.game_id);
        if (row.status && row.status !== before.status) syncGameStatus(before.game_id);
      });
    },
    deleteRoute(id) { markEdited(need('routes', id, 'ルート').game_id); run('DELETE FROM routes WHERE id = ?', id); },
    orderRoutes(gameId, ids) {
      tx(() => ids.forEach((id, i) => run('UPDATE routes SET position = ? WHERE id = ? AND game_id = ?', i, id, gameId)));
    },

    writing: (gameId) => { need('games', gameId, '作品'); return { memos: all('SELECT * FROM memos WHERE game_id = ? ORDER BY id', gameId), article: get('SELECT * FROM articles WHERE game_id = ?', gameId) ?? { title: '', body: '', url: '' } }; },
    addMemo(gameId, { body, route_id }) {
      need('games', gameId, '作品');
      return insert('memos', { game_id: gameId, route_id: store.routeOf(gameId, route_id), body: memoText(body), created_at: new Date().toISOString() });
    },
    updateMemo(id, input) {
      const m = need('memos', id, '感想'), row = {};
      if ('body' in input) row.body = memoText(input.body);
      if ('route_id' in input) row.route_id = store.routeOf(m.game_id, input.route_id);
      update('memos', id, row);
    },
    deleteMemo(id) { need('memos', id, '感想'); run('DELETE FROM memos WHERE id = ?', id); },
    saveArticle(gameId, input) {
      need('games', gameId, '作品');
      const row = clean(input, ARTICLE_FIELDS), old = get('SELECT * FROM articles WHERE game_id = ?', gameId);
      const a = { title: '', body: '', url: '', ...old, ...row };
      run('INSERT INTO articles (game_id, title, body, url, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(game_id) DO UPDATE SET title = excluded.title, body = excluded.body, url = excluded.url, updated_at = excluded.updated_at', gameId, a.title, a.body, a.url, new Date().toISOString());
    },

    sessions: (gameId) => all('SELECT * FROM play_sessions WHERE game_id = ? ORDER BY started_at DESC LIMIT 300', gameId),
    running: () => all('SELECT * FROM play_sessions WHERE running = 1'),
    addSession(gameId, { started_at, minutes, route_id }) {
      need('games', gameId, '作品');
      const start = new Date(started_at);
      if (Number.isNaN(+start)) throw new InputError('日時が正しくありません');
      const m = int(1, 6000, 'プレイ時間（分）')(minutes);
      if (m === null) throw new InputError('プレイ時間を入力してください');
      return insert('play_sessions', { game_id: gameId, route_id: store.routeOf(gameId, route_id), started_at: start.toISOString(), seconds: m * 60, source: 'manual' });
    },
    routeOf(gameId, routeId) {
      if (!routeId) return null;
      if (need('routes', Number(routeId), 'ルート').game_id !== gameId) throw new InputError('別の作品のルートです');
      return Number(routeId);
    },
    updateSession(id, input) {
      const s = need('play_sessions', id, 'プレイ記録');
      const row = {};
      if ('minutes' in input) {
        if (s.running) throw new InputError('計測中の記録は編集できません');
        const m = int(1, 6000, 'プレイ時間（分）')(input.minutes);
        if (m === null) throw new InputError('プレイ時間を入力してください');
        row.seconds = m * 60;
      }
      if ('route_id' in input) row.route_id = store.routeOf(s.game_id, input.route_id);
      update('play_sessions', id, row);
    },
    deleteSession(id) {
      if (need('play_sessions', id, 'プレイ記録').running) throw new InputError('計測中の記録は削除できません');
      run('DELETE FROM play_sessions WHERE id = ?', id);
    },

    // 計測の開始。プレイし始めた作品は自動で「プレイ中」にする
    startSession(gameId, source, routeId = null, now = new Date()) {
      const game = need('games', gameId, '作品');
      if (get('SELECT 1 AS hit FROM play_sessions WHERE game_id = ? AND running = 1', gameId)) throw new InputError('この作品はすでに計測中です');
      if (game.status === 'backlog' || game.status === 'paused') update('games', gameId, { status: 'playing' });
      const route = store.routeOf(gameId, routeId) ?? get("SELECT id FROM routes WHERE game_id = ? AND status = 'doing' ORDER BY position LIMIT 1", gameId)?.id ?? null;
      return insert('play_sessions', { game_id: gameId, route_id: route, started_at: now.toISOString(), source, running: 1 });
    },
    touchSession: (id, seconds) => update('play_sessions', id, { seconds: Math.max(0, Math.round(seconds)) }),
    stopSession(id, now = new Date()) {
      const s = need('play_sessions', id, 'プレイ記録');
      if (!s.running) return;
      const seconds = s.source === 'timer' ? Math.round((now - new Date(s.started_at)) / 1000) : s.seconds;
      // 起動確認だけのような1分未満の記録は残さない
      if (seconds < 60) run('DELETE FROM play_sessions WHERE id = ?', id);
      else update('play_sessions', id, { seconds, running: 0 });
      return seconds >= 60;
    },
    // 前回の終了時に閉じられなかった自動計測を、最後に確認できた時点で閉じる
    closeStaleAuto() { for (const s of all("SELECT id FROM play_sessions WHERE running = 1 AND source = 'auto'")) store.stopSession(s.id); },

    setting: (key, fallback = null) => { const r = get('SELECT value FROM settings WHERE key = ?', key); return r ? JSON.parse(r.value) : fallback; },
    setSetting: (key, value) => { run('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value)); },

    exportAll: () => ({ app: 'tsumikuzushi', version: 1, exported_at: new Date().toISOString(), ...Object.fromEntries([...TABLES, ...LATER].map((t) => [t, all(`SELECT * FROM ${t}`)])) }),
    importAll(data, backupFile) {
      if (data?.app !== 'tsumikuzushi' || data.version !== 1 || TABLES.some((t) => !Array.isArray(data[t]))) throw new InputError('このアプリのバックアップファイルではありません');
      if (backupFile) run('VACUUM INTO ?', backupFile);
      const tables = [...TABLES, ...LATER.filter((t) => Array.isArray(data[t]))];
      const columns = Object.fromEntries(tables.map((t) => [t, new Set(all(`PRAGMA table_info(${t})`).map((c) => c.name))]));
      try {
        tx(() => {
          run('DELETE FROM games');
          if (tables.includes('plans')) run('DELETE FROM plans');
          for (const t of tables) for (const row of data[t]) {
            const r = Object.fromEntries(Object.entries(row).filter(([k]) => columns[t].has(k)));
            if ('running' in r) r.running = 0;
            // 表紙はファイル名だけを許可する
            if (r.cover && !/^v\d+\.(jpg|png|webp)$/.test(r.cover)) r.cover = null;
            insert(t, r);
          }
        });
      } catch (e) { throw new InputError(`バックアップを読み込めませんでした。元のデータはそのままです（${e.message}）`); }
    },
  };
  return store;
}
