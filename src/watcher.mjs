import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/watch.ps1', import.meta.url));
const INTERVAL = 15;
const GAP_LIMIT = INTERVAL * 4 * 1000; // これ以上間が空いたらスリープとみなす

export const parseExePaths = (s) =>
  s.split(/\r?\n/).map((l) => l.trim().replace(/^"(.*)"$/, '$1').replaceAll('/', '\\').toLowerCase()).filter(Boolean);

export function findRunningGames(games, processes) {
  const paths = new Set(processes.filter((p) => p.path).map((p) => p.path.toLowerCase()));
  // 管理者権限で動くゲームはパスを取得できないので、名前で判定する
  const hidden = new Set(processes.filter((p) => !p.path).map((p) => `${p.name}.exe`.toLowerCase()));
  return games.filter((g) => parseExePaths(g.exe_paths).some((p) => paths.has(p) || hidden.has(p.split('\\').pop()))).map((g) => g.id);
}

export function createWatcher(store, { platform = process.platform, onProcess = () => {} } = {}) {
  const active = new Map(); // gameId -> { id, last, seconds }
  let processes = [], state = platform === 'win32' ? 'starting' : 'unsupported', child, stopped = false;

  function tick(list, now = new Date()) {
    processes = list; state = 'ok';
    const found = new Set(findRunningGames(store.all("SELECT id, exe_paths FROM games WHERE exe_paths <> ''"), list));
    for (const [gameId, s] of active) {
      const gone = !store.get('SELECT 1 AS hit FROM play_sessions WHERE id = ? AND running = 1', s.id);
      const slept = now - s.last > GAP_LIMIT;
      if (gone) { active.delete(gameId); continue; }
      if (!slept) { s.seconds += (now - s.last) / 1000; store.touchSession(s.id, s.seconds); }
      s.last = now;
      if (slept || !found.has(gameId)) { store.stopSession(s.id); active.delete(gameId); }
    }
    for (const gameId of found) {
      if (active.has(gameId) || store.running().some((s) => s.game_id === gameId)) continue; // 手動タイマー優先
      active.set(gameId, { id: store.startSession(gameId, 'auto', null, now), last: now, seconds: 0 });
    }
  }

  function look(list) { for (const p of list) if (p.title && p.path) Promise.resolve(onProcess(p)).catch((e) => console.error('未登録ゲームの確認エラー:', e.message)); }

  function launch() {
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-ParentId', String(process.pid), '-Interval', String(INTERVAL)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    child.on('error', () => { state = 'error'; });
    createInterface({ input: child.stdout }).on('line', (line) => {
      try { const list = JSON.parse(line); tick(list); look(list); } catch (e) { state = 'error'; console.error('プロセス検知エラー:', e.message); }
    });
    child.on('close', () => { if (!stopped) { state = 'error'; setTimeout(() => stopped || launch(), 30000).unref(); } });
  }

  return {
    tick,
    start() { store.closeStaleAuto(); if (platform === 'win32') launch(); },
    stop() { stopped = true; child?.kill(); for (const s of active.values()) store.stopSession(s.id); active.clear(); },
    state: () => state,
    // 登録候補としてウィンドウを持つものだけ見せる
    candidates: () => processes.filter((p) => p.title && p.path).map(({ name, path, title }) => ({ name, path, title })),
  };
}
