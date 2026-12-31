// PCに Claude Code（コマンド版）があれば、Web検索だけを許して攻略ルートを調べてもらう
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { buildResearch, parseRoutes } from '../public/research.js';
import { InputError } from './db.mjs';

const LIMIT = 8 * 60000;
// ファイル操作やコマンド実行は渡さない。依頼文は引数ではなく標準入力で渡す
const COMMAND = 'claude -p --output-format json --tools "WebSearch,WebFetch" --allowedTools "WebSearch,WebFetch" --strict-mcp-config --no-session-persistence';

// 入れた直後や、PATHに入らない入れ方でも見つけられるように、よくある置き場所も足す
const PLACES = [join(homedir(), '.local', 'bin'), process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'), process.env.APPDATA && join(process.env.APPDATA, 'npm')].filter(Boolean);
export function withPlaces(env = process.env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...env, [key]: [env[key], ...PLACES].filter(Boolean).join(delimiter) };
}
// ログインしていないときは、何をすればいいかを添える
const explain = (m) => (/log ?in|logged|authenticat|api key|401/i.test(m) ? 'Claude Codeにログインしていません。アプリのフォルダにある claude-setup.bat をダブルクリックして、ログインしてください' : m);

function run(command, input, limit) {
  return new Promise((resolve, reject) => {
    const p = spawn(command, { shell: true, windowsHide: true, env: withPlaces(), cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const kill = () => { if (process.platform === 'win32') spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}); else p.kill(); };
    const timer = setTimeout(() => { kill(); reject(new Error('時間がかかりすぎたので止めました')); }, limit);
    p.stdout.setEncoding('utf8').on('data', (d) => { if (out.length < 5e6) out += d; });
    p.stderr.setEncoding('utf8').on('data', (d) => { if (err.length < 1e4) err += d; });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve(out); else reject(Object.assign(new Error(`Claude Codeが途中で止まりました（${(err || out).trim().slice(0, 200) || `終了コード ${code}`}）`), { code })); });
    p.stdin.on('error', () => {}); p.stdin.end(input);
  });
}

export function createResearch({ store, command = COMMAND, check = 'claude --version', limit = LIMIT }) {
  let found = null; const jobs = new Map();
  const available = () => (found ??= run(check, '', 15000).then(() => true, () => { found = null; return false; }));
  return {
    async state(id) { store.game(id); return { cli: await available(), job: jobs.get(id) ?? null }; },
    start(id, edition = '') {
      const g = store.games().find((x) => x.id === id); if (!g) throw new InputError('この作品は見つかりません');
      if ([...jobs.values()].some((j) => j.phase === 'busy')) throw new InputError('ほかの作品を調べています。終わってから押してください');
      const job = { phase: 'busy', since: new Date().toISOString() }; jobs.set(id, job);
      run(command, buildResearch(g, String(edition).slice(0, 100)), limit).then((out) => {
        const r = JSON.parse(out); if (r.is_error || typeof r.result !== 'string') throw new Error(String(r.result ?? '答えが返ってきませんでした').slice(0, 300));
        Object.assign(job, { phase: 'done', result: parseRoutes(r.result) });
      }).catch((e) => Object.assign(job, { phase: 'error', error: e instanceof SyntaxError ? '答えを読み取れませんでした' : explain(e.message) }));
    },
    clear: (id) => { if (jobs.get(id)?.phase !== 'busy') jobs.delete(id); },
  };
}
