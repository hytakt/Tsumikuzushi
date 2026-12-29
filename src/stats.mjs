import { localDate } from './db.mjs';

const month = (y, m) => `${y}-${String(m).padStart(2, '0')}`;

export function yearStats(store, year) {
  const { all, get } = store;
  const y = String(year);
  const months = Array.from({ length: 12 }, (_, i) => month(year, i + 1));
  const byMonth = (rows) => { const m = new Map(rows.map((r) => [r.m, r.n])); return months.map((k) => m.get(k) ?? 0); };

  const seconds = byMonth(all(`SELECT strftime('%Y-%m', started_at, 'localtime') AS m, SUM(seconds) AS n FROM play_sessions
    WHERE strftime('%Y', started_at, 'localtime') = ? GROUP BY m`, y));
  const purchased = byMonth(all('SELECT substr(purchased_on, 1, 7) AS m, COUNT(*) AS n FROM games WHERE substr(purchased_on, 1, 4) = ? GROUP BY m', y));
  const completed = byMonth(all("SELECT substr(completed_on, 1, 7) AS m, COUNT(*) AS n FROM games WHERE status = 'complete' AND substr(completed_on, 1, 4) = ? GROUP BY m", y));
  const sum = (a) => a.reduce((x, n) => x + n, 0);

  const top = all(`SELECT g.id, g.title, SUM(s.seconds) AS seconds FROM play_sessions s JOIN games g ON g.id = s.game_id
    WHERE strftime('%Y', s.started_at, 'localtime') = ? GROUP BY g.id ORDER BY seconds DESC LIMIT 5`, y);
  const finished = all("SELECT id, title, brand, score, completed_on FROM games WHERE status = 'complete' AND substr(completed_on, 1, 4) = ? ORDER BY completed_on", y);
  const best = [...finished].filter((g) => g.score !== null).sort((a, b) => b.score - a.score).slice(0, 5);
  const routes = get("SELECT COUNT(*) AS n FROM routes WHERE status = 'done' AND substr(cleared_on, 1, 4) = ?", y).n;
  const days = get("SELECT COUNT(DISTINCT date(started_at, 'localtime')) AS n FROM play_sessions WHERE strftime('%Y', started_at, 'localtime') = ?", y).n;
  const years = all(`SELECT DISTINCT y FROM (
    SELECT strftime('%Y', started_at, 'localtime') AS y FROM play_sessions
    UNION SELECT substr(purchased_on, 1, 4) FROM games UNION SELECT substr(completed_on, 1, 4) FROM games
    UNION SELECT substr(cleared_on, 1, 4) FROM routes) WHERE y IS NOT NULL ORDER BY y DESC`).map((r) => Number(r.y));

  return {
    year, years: [...new Set([new Date().getFullYear(), ...years])].sort((a, b) => b - a),
    seconds, purchased, completed, top, finished, best,
    totals: { seconds: sum(seconds), purchased: sum(purchased), completed: sum(completed), routes, days },
    pace: pace(store),
  };
}

// 直近180日の購入・コンプ数から積みが無くなる時期を見積もる
export function pace(store, now = new Date()) {
  const { get } = store;
  const from = new Date(now); from.setDate(from.getDate() - 180);
  const since = localDate(from);
  const backlog = get("SELECT COUNT(*) AS n FROM games WHERE status = 'backlog'").n;
  const open = get("SELECT COUNT(*) AS n FROM games WHERE status <> 'complete'").n;
  const done = get("SELECT COUNT(*) AS n FROM games WHERE status = 'complete' AND completed_on > ?", since).n;
  const bought = get('SELECT COUNT(*) AS n FROM games WHERE purchased_on > ?', since).n;
  const net = (done - bought) / 6;
  return { backlog, open, done_per_month: done / 6, bought_per_month: bought / 6, months_left: open === 0 ? 0 : net > 0 ? Math.ceil(open / net) : null };
}
