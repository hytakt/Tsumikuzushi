// もう入っていないゲームを、残った形跡（起動記録・セーブデータ・Steamの履歴）から探す
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { JAPANESE, NOT_GAME, SOFTWARE, historyByPath, steamRoots, usefulNames } from './detect.mjs';

const exists = async (p) => Boolean(await stat(p).catch(() => null));
const ENGINE_EXE = /^(siglusengine|reallive|bgi|cs2|krkr|tvpwin32|ethornell|advhd|majiro|yuris)/i;
const winBase = (p) => p.split(/[\\/]/).pop();
const winDir = (p) => p.split(/[\\/]/).slice(0, -1).join('\\');
const COMMON = /^(microsoft|windows|adobe|google|zoom|slack|discord|visual studio|python|unreal|cakewalk|muse|audacity|wondershare|rizap|office|onenote|my |custom|hisuite|iisexpress|bamboo|サウンド|claude|code|dell|docker|nvidia|obs|jetbrains|mozilla|npm|nox|line|dmm|dlsite|steam)/i;

async function hasSave(dir) {
  for (const d of [dir, ...['savedata', 'SaveData', 'save'].map((s) => join(dir, s))])
    for (const n of await readdir(d).catch(() => [])) if (/\.(sav|ksd|kdt|svd|sd|npf)$/i.test(n) || /^save.*\.(dat|bin)$/i.test(n)) return (await stat(join(d, n)).catch(() => null))?.mtime.toISOString() ?? null;
  return null;
}

export async function steamPlayed(drives) {
  const out = new Map();
  for (const root of steamRoots(drives)) for (const user of await readdir(join(root, 'userdata')).catch(() => [])) {
    const t = await readFile(join(root, 'userdata', user, 'config', 'localconfig.vdf'), 'utf8').catch(() => '');
    for (const m of t.matchAll(/"(\d{3,8})"\s*\{\s*((?:"[^"]+"\s+"[^"]*"\s*)+)/g)) {
      const minutes = Number(m[2].match(/"Playtime"\s+"(\d+)"/i)?.[1] ?? 0), last = Number(m[2].match(/"LastPlayed"\s+"(\d+)"/i)?.[1] ?? 0);
      if (minutes >= 10) out.set(m[1], { seconds: minutes * 60, last: last ? new Date(last * 1000).toISOString() : null, runs: 1 });
    }
  }
  return out;
}

// known: 登録済みの作品のセーブ場所（小文字）
export async function findPast(raw, known = []) {
  const found = new Map(), history = historyByPath(raw), friendly = new Map((raw.mui ?? []).map((m) => [m.path.toLowerCase(), m]));
  const paths = new Map([...(raw.mui ?? []).map((m) => m.path), ...(raw.compat ?? []), ...(raw.history ?? []).map((h) => h.path)].filter((p) => /^[a-z]:\\.*\.exe$/i.test(p)).map((p) => [p.toLowerCase(), p]));
  for (const [key, path] of paths) {
    const exe = winBase(path), name = friendly.get(key)?.name ?? '';
    if (NOT_GAME.test(exe) || /\\(temp|appdata|windows|programdata|\$recycle\.bin)\\/i.test(path) || /セットアップ|インストーラ|setup|install|解凍|自己展開/i.test(`${name}${exe}`) || SOFTWARE.test(`${name}\n${path}`)) continue;
    const dir = winDir(path), names = usefulNames([name, JAPANESE.test(exe) ? exe.replace(/\.exe$/i, '') : null, winBase(dir)]);
    if (!names.length || !(ENGINE_EXE.test(exe) || names.some((n) => JAPANESE.test(n))) || found.has(dir.toLowerCase()) || (await exists(path))) continue;
    found.set(dir.toLowerCase(), { dir, names, how: '起動した記録', past: history.get(key) ?? { runs: 1, seconds: 0, last: null } });
  }
  for (const base of raw.saveBases ?? []) for (const x of await readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (!x.isDirectory() || COMMON.test(x.name)) continue;
    const top = join(base, x.name), dirs = [top];
    for (const y of (await readdir(top, { withFileTypes: true }).catch(() => [])).slice(0, 60)) if (y.isDirectory() && !/^(savedata|save|gamedata|config|cache|log)/i.test(y.name)) dirs.push(join(top, y.name));
    for (const d of dirs) {
      const k = d.toLowerCase();
      if (known.some((s) => s === k || s.startsWith(k + (d.includes('\\') ? '\\' : '/')))) continue;
      const names = usefulNames([basename(d)]);
      if (!names.length || (!JAPANESE.test(names[0]) && names[0].length < 5)) continue;
      const last = await hasSave(d);
      if (last) found.set(k, { dir: d, names, how: 'セーブデータ', past: { runs: 1, seconds: 0, last } });
    }
  }
  return [...found.values()].slice(0, 150);
}
