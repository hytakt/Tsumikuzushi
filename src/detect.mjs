// PC上のフォルダから、ノベルゲームらしいものを見分ける（ネットワークは使わない）
import { readFileSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const ALIASES = Object.entries(JSON.parse(readFileSync(new URL('../presets/aliases.json', import.meta.url), 'utf8'))).map(([k, title]) => [k.split('|'), title]);
const ENGINES = [
  ['吉里吉里', /\.xp3$/], ['BGI/Ethornell', /^(bgi\.exe|bgi\.gdb|sysgrp\.arc)$/], ['SiglusEngine', /^(siglusengine.*\.exe|scene\.pck|gameexe\.dat)$/],
  ['RealLive', /^(seen\.txt|gameexe\.ini|reallive.*\.exe)$/], ['YU-RIS', /\.ypf$|^ysbin/], ['CatSystem2', /^(cs2.*\.exe|scene\.int|config\.int)$/],
  ['NScripter', /^(nscript\.dat|arc\d*\.nsa|onscript.*)$/], ['Artemis', /\.pfs(\.\d+)?$/], ['AliceSoft System', /\.(ald|afa|ain)$|^system4\d\.ini$/],
  ['Majiro', /^(scenario\.arc|majiro.*)$/], ["Ren'Py", /^renpy$/], ['Nitroplus', /\.(npa|npk)$/], ['WillPlus', /^rio\.arc$|\.ws2$/],
  ['ShiinaRio', /\.warc?$/], ['CMVS', /\.cpz$/], ['minori', /\.paz$/], ['Marble', /\.mbl$/], ['Yuka', /\.ykc$/], ['SAS5', /\.(iar|sec5)$/],
  ['Lucifen', /\.lpk$/], ['EntisGLS', /\.noa$|^entisgls\.dll$/], ['FlyingShine', /\.pd$/], ['AVG Engine V2', /\.gxp$/], ['QLIE', /^gamedata$|^data\d\.pack$/],
];
export const NOT_GAME = /^(unins|uninst|setup|install|update|patch|config|setting|bootstrap|supporttools|sigchk|delfile|curl|bhvc|dxweb|dxsetup|vcredist|vc_redist|crash|unitycrash|notification_helper|autorun|.*(設定|アンインスト|修復|認証|サポート|チェックツール|フォルダを開く|パッチ|part\d+\.exe|checker|config|setting|updater|uninstall))/i;
const SKIP_DIR = /^(\$.*|windows|windows kits|programdata|appdata|node_modules|system volume information|recovery|perflogs|\..*|windowsapps|microsoft.*|anaconda3|sdkcache|virtualbox vms)$/i;

export async function detect(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return null; }
  const names = entries.map((e) => e.name.toLowerCase());
  const exes = entries.filter((e) => !e.isDirectory() && /\.exe$/i.test(e.name) && !NOT_GAME.test(e.name)).map((e) => join(dir, e.name));
  const engine = ENGINES.find(([, re]) => names.some((n) => re.test(n)))?.[0] ?? (names.includes('pac') && (await hasYpf(join(dir, 'pac'))) ? 'YU-RIS' : null);
  const alias = ALIASES.find(([files]) => files.every((f) => names.includes(f)))?.[1] ?? null;
  return { dir, exes, engine, alias, dirs: entries.filter((e) => e.isDirectory()).map((e) => join(dir, e.name)) };
}
const hasYpf = async (d) => { try { return (await readdir(d)).some((n) => /\.ypf$/i.test(n)); } catch { return false; } };

// RealLive は設定ファイルに作品名が書いてある
async function caption(dir) {
  try { return new TextDecoder('shift_jis').decode(await readFile(join(dir, 'GAMEEXE.INI')).catch(() => readFile(join(dir, 'Gameexe.ini')))).match(/^#CAPTION\s*=\s*"([^"]+)"/m)?.[1] ?? null; } catch { return null; }
}

// 中身の大きさ（直下と1つ下まで）。ゲーム本体かどうかの目安
async function heavy(d) {
  let sum = 0;
  const add = async (dir) => { for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isFile()) { sum += (await stat(join(dir, e.name)).catch(() => null))?.size ?? 0; if (sum > 5e7) return; } };
  await add(d.dir);
  for (const s of d.dirs.slice(0, 20)) { if (sum > 5e7) break; await add(s); }
  return sum > 5e7;
}
export const JAPANESE = /[\u3040-\u30ff\u4e00-\u9fff]/;
export const SOFTWARE = /エクセル|統計|セキュリティ|クライアント|ランチャー$|アップデート|ドライバ|電池|DLL|ウィジェット|e start|java|microsoft|office|chrome|アプリ$|会計|年賀|筆|プリンタ|辞書|ブラウザ|について$/i;
// エンジンが分からなくても、名前と大きさからゲームらしいもの
const looksLikeGame = (dir, names) => /[\\/]steamapps[\\/]common[\\/]/i.test(dir) || (names.some((n) => JAPANESE.test(n)) && !SOFTWARE.test(names.join('\n')) && !/^[a-z]:[\\/](program files[^\\/]*[\\/](microsoft|windows|norton|google|java|common files)|programdata|windows)/i.test(dir));

export const steamRoots = (drives) => drives.map((d) => join(d, 'Program Files (x86)', 'Steam'));
async function steamGames(drives) {
  const libs = new Set(), out = [];
  for (const root of [...steamRoots(drives), ...drives.map((d) => join(d, 'SteamLibrary'))]) {
    libs.add(root);
    for (const m of (await readFile(join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8').catch(() => '')).matchAll(/"path"\s+"([^"]+)"/g)) libs.add(m[1].replaceAll('\\\\', '\\'));
  }
  for (const lib of libs) for (const f of await readdir(join(lib, 'steamapps')).catch(() => [])) {
    if (!/^appmanifest_\d+\.acf$/.test(f)) continue;
    const t = await readFile(join(lib, 'steamapps', f), 'utf8').catch(() => ''), pick = (k) => t.match(new RegExp(`"${k}"\\s+"([^"]*)"`))?.[1];
    if (pick('installdir') && !/redistributable|proton|steamworks/i.test(pick('name') ?? '')) out.push({ dir: join(lib, 'steamapps', 'common', pick('installdir')), name: pick('name') });
  }
  return out;
}

async function bySize(exes) {
  const sized = await Promise.all(exes.map(async (p) => [p, (await stat(p).catch(() => null))?.size ?? 0]));
  return sized.sort((a, b) => b[1] - a[1]).map(([p]) => p);
}

const TRIAL = /体験版|trial|お試し/i;
const EDITION = /(ダウンロード|DL|パッケージ|通常|初回限定|初回|限定|豪華限定|豪華|特装|完全生産限定|廉価|普及|DVD|CD|Windows\s*\d*\s*(対応)?|Win\d+(対応)?)\s*版|full\s*voice(d)?\s*(edition|版)?|フルボイス版|\bremaster(ed)?(\s*\d[\d.]*)?|リマスター版?|(windows\s*)?\d+\s*対応|\b(ver|version)\.?\s*\d[\d.]*|(を|の)?(起動|プレイ|アンインストール)(する)?$|ショートカット|for windows/gi;
export const cleanTitle = (s) => String(s ?? '').normalize('NFKC').replace(EDITION, ' ').replace(/[\[(【<][\s・\-]*[\])】>]/g, ' ').replace(/\s*-\s*$/, '').replace(/\s+/g, ' ').trim();
export const normalize = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
const MEANINGLESS = /kirikiri|吉里吉里|reallive|siglus|scripting platform|engine|ethornell|application|アプリケーション|^(game|start|main|launcher|bgi|cs2|data|bin|www|play|win|nw|boot|project\d*|readme|マニュアル|マニュアルを読む|games?|download(s)?|desktop)$|^[a-z]+_\d+\w*$/i;
export const usefulNames = (names) => {
  const seen = new Set();
  return names.map(cleanTitle).filter((n) => { const k = normalize(n); if (k.length < 2 || MEANINGLESS.test(n) || seen.has(k)) return false; seen.add(k); return true; });
};

const exeOf = (s) => String(s ?? '').replace(/^"|"$|,-?\d+$/g, '').replace(/"$/, '');
const key = (p) => p.toLowerCase().replace(/[\\/]+$/, '');

function dmmFolders(text) {
  const found = [];
  const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if (typeof v.path === 'string' && v.path) found.push(v.path); Object.values(v).forEach(walk); } };
  try { walk(JSON.parse(text)); } catch { /* 形式が変わっていたら他の手がかりだけで探す */ }
  return found;
}

export function historyByPath(raw) {
  const lnk = new Map((raw.shortcuts ?? []).map((s) => [key(s.lnk), key(s.target)]));
  const known = Object.entries(raw.known ?? {});
  const map = new Map();
  for (const h of raw.history ?? []) {
    let p = h.path;
    for (const [guid, folder] of known) if (folder && p.toUpperCase().startsWith(guid)) p = folder + p.slice(guid.length);
    p = lnk.get(key(p)) ?? key(p);
    const o = map.get(p) ?? { runs: 0, seconds: 0, last: null };
    map.set(p, { runs: Math.max(o.runs, h.runs), seconds: Math.max(o.seconds, h.seconds), last: [o.last, h.last].filter(Boolean).sort().at(-1) ?? null });
  }
  return map;
}

// raw: scan.ps1 の結果。strong は自動照合の対象、それ以外は「かもしれない」候補
export async function findGames(raw, { limit = 40000 } = {}) {
  const hints = new Map(); // dir -> { names, source }
  const hint = (dir, name, source) => { const k = key(dir); const h = hints.get(k) ?? { dir, names: [], sources: new Set() }; if (name) h.names.push(name); h.sources.add(source); hints.set(k, h); };
  for (const s of raw.shortcuts ?? []) if (!NOT_GAME.test(basename(s.target.replaceAll('\\', '/'))) && !/アンインスト|uninstall|マニュアル|設定/i.test(s.name)) hint(dirname(s.target), s.name, 'shortcut');
  for (const u of raw.uninstall ?? []) { const d = u.location?.trim() ? exeOf(u.location.trim()) : /\.exe$/i.test(exeOf(u.icon)) ? dirname(exeOf(u.icon)) : null; if (d) hint(d, u.name, 'uninstall'); }
  for (const p of raw.dmm ? dmmFolders(raw.dmm) : []) hint(/\.exe$/i.test(p) ? dirname(p) : p, null, 'dmm');

  for (const s of await steamGames(raw.drives ?? [])) hint(s.dir, s.name, 'steam');

  const found = new Map(), visited = new Map();
  const win = raw.windows ? key(raw.windows) : null;
  let count = 0;
  async function visit(dir, depth, isHint) {
    const k = key(dir);
    if (win && (k === win || k.startsWith(`${win}\\`))) return;
    if (!isHint && ((visited.get(k) ?? -1) >= depth || count++ > limit)) return;
    visited.set(k, depth);
    const d = await detect(dir);
    if (!d) return;
    const h = hints.get(k), dmm = h?.sources.has('dmm');
    if (/update|updater|patch|パッチ/i.test(basename(dir)) || /update/i.test(basename(dirname(dir)))) return;
    const exeNames = d.exes.map((p) => basename(p).replace(/\.exe$/i, ''));
    const names = [d.alias, await caption(dir), ...(h?.names ?? []), ...exeNames.filter((n) => JAPANESE.test(n))].filter(Boolean);
    const likely = !d.engine && d.exes.length > 0 && !/[\\/]appdata[\\/]/i.test(dir) && (Boolean(d.alias) || (looksLikeGame(dir, h ? names : [...names, basename(dir)]) && (await heavy(d))));
    if (d.exes.length && (d.engine || h || likely)) { found.set(k, { dir, engine: d.engine, exes: d.exes, names, likely, strong: Boolean(d.engine || dmm || d.alias) }); if (d.engine || likely) return; }
    if (depth <= 0) return;
    for (const c of d.dirs) if (!SKIP_DIR.test(basename(c))) await visit(c, depth - 1, false);
  }
  for (const h of [...hints.values()]) await visit(h.dir, h.sources.has('dmm') ? 2 : 0, true);
  visited.clear();
  // 人がゲームを置きがちな場所は深く、それ以外は浅く調べる。上限は場所ごとに数える
  const deep = [...new Set([...(raw.places ?? []), ...(raw.home ? ['Desktop', 'Documents', 'Downloads', 'Games', 'Favorites', join('OneDrive', 'デスクトップ'), join('OneDrive', 'ドキュメント')].map((d) => join(raw.home, d)) : [])])];
  for (const root of deep) { count = 0; await visit(root, 5, false); }
  for (const root of [raw.home, ...(raw.drives ?? [])].filter(Boolean)) { count = 0; await visit(root, 3, false); }

  const history = historyByPath(raw), result = [];
  for (const g of found.values()) {
    const targets = new Set((raw.shortcuts ?? []).map((s) => key(s.target)));
    const exes = (await bySize(g.exes)).sort((a, b) => targets.has(key(b)) - targets.has(key(a)) || (history.get(key(b))?.runs ?? 0) - (history.get(key(a))?.runs ?? 0)).slice(0, 5);
    const past = exes.map((p) => history.get(key(p))).filter(Boolean);
    const all = [...g.names, basename(g.dir)];
    result.push({ ...g, exes, folder: basename(g.dir), trial: all.some((n) => TRIAL.test(n)),
      past: { runs: past.reduce((n, p) => n + p.runs, 0), seconds: past.reduce((n, p) => n + p.seconds, 0), last: past.map((p) => p.last).filter(Boolean).sort().at(-1) ?? null } });
  }
  return result;
}
