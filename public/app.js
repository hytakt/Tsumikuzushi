import { byBrand, histogram, mean, median, place, rank } from './rank.js';
import { buildResearch, checkRoutes, parseRoutes } from './research.js';
import { buildPrompt, parseArticle, toHtml } from './article.js';
const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const STATUS = { playing: 'プレイ中', backlog: '積み', paused: '中断', complete: 'コンプ' };
const ROUTE = { todo: '未着手', doing: '攻略中', done: 'クリア' };
const SOURCE = { auto: '自動', timer: 'タイマー', manual: '手入力' };
const ROLE = { primary: 'メインキャラ', main: '主人公', side: 'サブキャラ', appears: '登場のみ' };

let state, clockSkew = 0;
const ui = { size: 'any', more: false, picking: false, picked: new Set(), tab: 'all', q: '', sort: 'recent', revealed: new Set(), year: new Date().getFullYear(), rankBy: 'game', rankDone: false };

async function api(method, path, body) {
  let res;
  try { res = await fetch(`/api${path}`, { method, headers: { 'X-App': 'tsumikuzushi' }, body: body && JSON.stringify(body) }); }
  catch { throw new Error('アプリ本体に接続できません。start.bat が動いているか確認してください'); }
  const data = await res.json().catch(() => ({ error: `エラー（${res.status}）` }));
  if (!res.ok) throw new Error(data.error);
  return data;
}
let toastTimer;
function toast(msg) { $('#toast').textContent = msg; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('#toast').textContent = ''; }, 4500); }

const hours = (sec) => { const m = Math.round(sec / 60); return m < 60 ? `${m}分` : `${Math.floor(m / 60)}時間${m % 60 ? `${m % 60}分` : ''}`; };
const day = (iso) => new Date(iso).toLocaleDateString('ja-JP');
const today = () => new Date().toLocaleDateString('sv-SE');
const game = (id) => state.games.find((g) => g.id === Number(id));
const tentative = (g) => g.routes.length > 0 && g.routes_state !== 'ok';
const rate = (g) => (g.routes.length && !tentative(g) ? Math.round((g.routes.filter((r) => r.status === 'done').length / g.routes.length) * 100) : null);
// 既読率が読めた作品はその値、読めない作品はVNDBの平均プレイ時間からの目安
function progressText(g) {
  if (g.progress?.stage) return g.progress.stage;
  if (g.progress?.percent != null) return `既読 ${g.progress.percent < 1 ? '1%未満' : `${Math.floor(g.progress.percent)}%`}`;
  if (g.status === 'complete' || !g.total_seconds || !g.length_minutes) return '';
  return `時間の目安で約${Math.max(1, Math.min(99, Math.round(g.total_seconds / 60 / g.length_minutes * 100)))}%`;
}
const routeIn = (g, id) => g.routes.find((r) => r.id === id);
const locked = (g, r) => r.status !== 'done' && r.requires.some((id) => routeIn(g, id)?.status !== 'done');
const masked = (r) => state.settings.spoiler_guard && r.spoiler && r.status === 'todo' && !ui.revealed.has(r.id);
const routeName = (r) => (masked(r) ? '？？？' : r.name);
const options = (map, v) => Object.entries(map).map(([k, l]) => `<option value="${esc(k)}" ${String(v ?? '') === k ? 'selected' : ''}>${esc(l)}</option>`).join('');

function cover(g, badge = true) {
  const src = g.cover ? `/covers/${encodeURIComponent(g.cover)}` : g.image;
  const blur = (g.cover_nsfw || g.nsfw) && state.settings.blur_nsfw;
  return `<div class="cover ${blur ? 'blur' : ''}">${src ? `<img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="alt">${esc(g.title)}</span>`}${badge && g.status ? `<span class="badge ${g.status}">${STATUS[g.status]}</span>` : ''}</div>`;
}
const bar = (g) => (rate(g) === null ? '' : `<div class="bar" role="img" aria-label="達成率${rate(g)}%"><i style="width:${rate(g)}%"></i></div>`);
function message(g) {
  const doing = g.routes.filter((r) => r.status === 'doing').map(routeName).join('・');
  return `<div class="adv"><span class="plate">${esc(doing || '再開メモ')}</span>${g.resume_note ? esc(g.resume_note) : '<span class="none">次に再開するときのメモはまだありません。</span>'}</div>`;
}

/* ---------- 次にやる ---------- */
let next;
const SIZE = { any: 'おまかせ', short: '短め（15時間まで）', medium: 'ふつう（15〜40時間）', long: '長め（40時間から）' };
async function nextPage() {
  next = await api('GET', '/next');
  const fit = (x) => ui.size === 'any' || x.size === ui.size;
  const time = (x) => (x.length ? `平均 ${hours(x.length * 60)}` : '');
  const why = (x) => (x.reasons.length ? `<ul class="why">${x.reasons.slice(0, 3).map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : '<p class="sub">まだ比べる材料が少ない作品です。</p>');
  const owned = next.owned.filter(fit), fresh = next.fresh.filter(fit), top = owned.find((x) => !x.blocked) ?? owned[0];
  const act = (k, kind, label, cls = '') => `<button class="${cls}" data-act="plan" data-key="${k}" data-v="${kind}">${label}</button>`;
  return `<div class="row between"><h1>次にやる</h1><div class="row"><label class="row" style="gap:8px"><span>長さ</span><select id="size" style="width:auto">${options(SIZE, ui.size)}</select></label><button data-act="next-refresh" ${next.state === 'busy' ? 'disabled' : ''}>${next.state === 'busy' ? '更新中…' : 'おすすめを更新'}</button></div></div>
    ${next.error ? `<p class="err">${esc(next.error)}</p>` : ''}
    <section style="margin-top:24px"><h2>やる予定</h2>${next.queue.length ? `<ol class="queue">${next.queue.map((p, i) => { const g = game(p.id); return `<li>${cover(g, false)}<div><a href="#/game/${g.id}"><b>${esc(g.title)}</b></a><p class="sub num">${[STATUS[g.status], g.length_minutes ? `平均 ${hours(g.length_minutes * 60)}` : '', progressText(g)].filter(Boolean).join('・')}</p></div><div class="row"><button data-act="plan-move" data-i="${i}" data-v="-1" aria-label="${esc(g.title)}を上へ" ${i ? '' : 'disabled'}>↑</button><button data-act="plan-move" data-i="${i}" data-v="1" aria-label="${esc(g.title)}を下へ" ${i < next.queue.length - 1 ? '' : 'disabled'}>↓</button><button class="text" data-act="plan" data-key="${p.key}" data-v="">外す</button></div></li>`; }).join('')}</ol>` : '<p class="sub" style="margin-top:8px">下のおすすめから「やる予定に入れる」を押すと、ここに並びます。コンプすると自動で外れます。</p>'}</section>
    ${top ? `<section><h2>手持ちから、次はこれ</h2><div class="slot pick">${cover(game(top.id), false)}<div class="stack" style="align-content:start"><div><h3 style="font-size:20px"><a href="#/game/${top.id}">${esc(top.title)}</a></h3><p class="sub num">${[STATUS[game(top.id).status], time(top)].filter(Boolean).join('・')}</p></div>${why(top)}<div class="row">${act(top.key, 'queue', 'やる予定に入れる', 'primary')}${act(top.key, 'hidden', '今は気分じゃない')}</div></div></div>
      ${owned.length > 1 ? `<div class="recs">${owned.filter((x) => x !== top).slice(0, ui.more ? 99 : 6).map((x) => `<article><a href="#/game/${x.id}" tabindex="-1" aria-hidden="true">${cover(game(x.id), false)}</a><div><a href="#/game/${x.id}"><b>${esc(x.title)}</b></a><p class="sub num">${time(x)}</p>${why(x)}<div class="row">${act(x.key, 'queue', '予定に入れる')}${act(x.key, 'hidden', '今はいい', 'text')}</div></div></article>`).join('')}</div>${!ui.more && owned.length > 7 ? `<button data-act="more" style="margin-top:16px">残り${owned.length - 7}本も見る</button>` : ''}` : ''}</section>` : `<section><h2>手持ちから、次はこれ</h2><p class="empty">${ui.size === 'any' ? '積みと中断の作品がありません。' : 'この長さの作品は手持ちにありません。'}</p></section>`}
    <section><h2>まだ持っていないおすすめ</h2><p class="sub">遊んだ作品と傾向が近いものをVNDBから選んでいます。作品に点数を付けると、好みに寄っていきます。</p>${fresh.length ? `<div class="recs">${fresh.slice(0, 12).map((x) => `<article>${cover(x, false)}<div><a href="https://vndb.org/${esc(x.vndb_id)}" target="_blank" rel="noreferrer"><b>${esc(x.title)}</b></a><p class="sub num">${[esc(x.brand), time(x)].filter(Boolean).join('・')}</p>${why(x)}<div class="row">${act(x.key, 'wish', '気になる')}${act(x.key, 'hidden', '興味なし', 'text')}</div></div></article>`).join('')}</div>` : `<p class="empty">${next.state === 'busy' ? '探しています。1分ほどかかります。' : '条件に合う作品がありません。'}</p>`}</section>
    <section><h2>気になる <span class="num">${next.wish.length}</span></h2>${next.wish.length ? `<div class="recs">${next.wish.map((x) => `<article>${cover(x, false)}<div><a href="https://vndb.org/${esc(x.key.slice(2))}" target="_blank" rel="noreferrer"><b>${esc(x.title)}</b></a><p class="sub num">${[esc(x.brand), time(x)].filter(Boolean).join('・')}</p>${x.owned_id ? `<p><a href="#/game/${x.owned_id}">手に入れました。本棚で見る</a></p>` : ''}<button class="text" data-act="plan" data-key="${x.key}" data-v="">外す</button></div></article>`).join('')}</div>` : '<p class="empty">気になる作品をためておけます。</p>'}</section>
    ${next.hidden.length ? `<section><details><summary>勧めないことにした作品 ${next.hidden.length}本</summary>${next.hidden.map((x) => `<div class="row between" style="padding:6px 0"><span>${esc(x.title)}</span><button class="text" data-act="plan" data-key="${x.key}" data-v="">戻す</button></div>`).join('')}</details></section>` : ''}`;
}

/* ---------- 遊んだ作品をタップで追加 ---------- */
const tap = { by: '', picked: new Map(), items: [], page: 1, more: false, q: '', error: '' };
const owns = (id) => state.games.some((g) => g.vndb_id === id);
async function tapLoad(append) {
  tap.error = '';
  try {
    const r = tap.q ? { items: await api('GET', `/vndb/search?q=${encodeURIComponent(tap.q)}`), more: false } : await api('GET', `/vndb/browse?page=${tap.page}${tap.by ? `&dev=${tap.by}` : ''}`);
    tap.items = append ? [...tap.items, ...r.items] : r.items; tap.more = r.more;
  } catch (e) { tap.error = e.message; }
}
const tapBar = () => `<span class="num"><b>${tap.picked.size}本</b>を選択中</span><button class="primary" data-act="tap-add" data-v="complete">コンプで追加</button><button data-act="tap-add" data-v="paused">途中で追加</button><button data-act="tap-add" data-v="backlog">積みで追加</button>`;
async function playedPage() {
  const brands = await api('GET', '/brands'), a = state.scan.adding;
  if (!tap.items.length && !tap.error) await tapLoad();
  return `<h1>遊んだ作品をまとめて追加</h1><p style="margin:8px 0 20px">遊んだことのある作品をタップして、下のボタンを押すだけです。PCに入っていなくても登録できます。</p>
    ${a.total > a.done ? `<p class="pickbar">登録しています（${a.done} / ${a.total}）。このまま他の作品も選べます。</p>` : ''}
    <form class="tools" data-tapsearch><input type="search" name="q" value="${esc(tap.q)}" placeholder="題名で探す（例：サマポケ）" aria-label="題名で探す" style="width:280px"><button>探す</button></form>
    <div class="tabs" style="margin-bottom:18px"><button data-act="tap-by" data-v="" aria-pressed="${!tap.by && !tap.q}">人気順</button>${brands.slice(0, 24).map((b) => `<button data-act="tap-by" data-v="${b.id}" aria-pressed="${tap.by === b.id && !tap.q}">${esc(b.name)}</button>`).join('')}</div>
    ${tap.error ? `<p class="err">${esc(tap.error)}</p>` : ''}
    <div class="grid">${tap.items.map((h) => `<button class="game tap ${tap.picked.has(h.vndb_id) ? 'picked' : ''}" data-act="tap" data-v="${h.vndb_id}" aria-pressed="${tap.picked.has(h.vndb_id)}" ${owns(h.vndb_id) ? 'disabled' : ''}>${cover(h, false)}<b>${esc(h.title)}</b><span class="sub">${owns(h.vndb_id) ? '登録済み' : esc(h.brand)}</span></button>`).join('')}</div>
    ${!tap.items.length && !tap.error ? '<p class="empty">見つかりませんでした。別の表記で探してください。</p>' : ''}
    ${tap.more ? '<button data-act="tap-more" style="margin-top:20px">もっと見る</button>' : ''}
    <div class="tapbar row" ${tap.picked.size ? '' : 'hidden'}>${tapBar()}</div>`;
}

/* ---------- 取り込み ---------- */
const busy = () => ['searching', 'matching'].includes(state.scan.phase);
function scanText() {
  const s = state.scan;
  if (s.phase === 'unsupported') return 'PCの中のゲームを探す機能は、Windowsで動かしたときだけ使えます。';
  if (s.phase === 'searching') return 'フォルダとショートカットを調べています。数分かかることがあります。';
  if (s.phase === 'matching') return `見つけたゲームをVNDBと照合しています（${s.done} / ${s.total}）。${s.added}本を登録しました。`;
  if (s.error) return `途中で止まりました：${esc(s.error)}`;
  return s.last ? `最後に探したのは ${new Date(s.last).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' })} です。` : 'まだ探していません。';
}
async function foundPage() {
  const list = await api('GET', '/found'), by = (k) => list.filter((f) => f.state === k);
  const item = (f) => `<article class="found" data-found="${f.id}"><div class="row between" style="align-items:start"><div style="min-width:0;flex:1"><b>${esc(f.names[0] ?? f.path.split(/[\\/]/).pop())}</b><p class="sub" style="overflow-wrap:anywhere">${esc(f.path)}${f.engine ? `（${esc(f.engine)}）` : ''}</p></div>
      <div class="row">${f.state === 'pending' ? '' : `<button data-act="found-lookup" data-id="${f.id}">VNDBで探す</button>`}<button data-act="found-asis" data-id="${f.id}">この名前で登録</button><button class="text" data-act="found-ignore" data-id="${f.id}">登録しない</button></div></div>
      ${f.suggestions.length ? `<p class="sub">この中にあれば選んでください</p><div class="picks">${f.suggestions.map((h) => `<button data-act="found-accept" data-id="${f.id}" data-v="${h.vndb_id}">${cover(h, false)}<span>${esc(h.title)}<br><span class="sub">${esc(h.brand)}</span></span></button>`).join('')}</div>` : ''}</article>`;
  const pending = by('pending'), past = by('past');
  const gone = (f) => `<article class="found" data-found="${f.id}"><p class="sub" style="overflow-wrap:anywhere">${esc(f.path)}${f.suggestions.length > 1 ? '　この中にあれば選んでください' : ''}</p>${f.suggestions.map((h) => `<div class="hit" style="border:0;padding:2px 0">${cover(h, false)}<div><b>${esc(h.title)}</b><br><span class="sub">${esc(h.brand)}</span></div><div class="row"><button data-act="found-accept" data-id="${f.id}" data-v="${h.vndb_id}" data-status="complete">コンプ</button><button data-act="found-accept" data-id="${f.id}" data-v="${h.vndb_id}" data-status="paused">途中</button></div></div>`).join('')}<button class="text" data-act="found-ignore" data-id="${f.id}" style="justify-self:start">登録しない</button></article>`;
  return `<div class="row between"><h1>取り込み</h1><button class="primary" data-act="scan" ${busy() || state.scan.phase === 'unsupported' ? 'disabled' : ''}>${busy() ? '探しています…' : '今すぐ探す'}</button></div><p style="margin:8px 0 28px">${scanText()}</p>
    <section class="pickbar row between"><span>PCに残っていない作品も、表紙をタップするだけで登録できます。</span><a href="#/played">遊んだ作品をまとめて追加</a></section>
    ${past.length ? `<section><h2>前に遊んだ形跡 <span class="num">${past.length}</span></h2><p class="sub">今はPCに入っていませんが、記録が残っていた作品です。</p>${past.map(gone).join('')}</section>` : ''}
    <section><h2>確認が必要なもの <span class="num">${pending.length}</span></h2>${pending.length ? `<p class="sub">ゲームらしいものの、作品を1つに決められませんでした。</p>${pending.map(item).join('')}` : '<p class="empty">ありません。</p>'}</section>
    ${by('trial').length ? `<section><details><summary>体験版 ${by('trial').length}件</summary>${by('trial').map(item).join('')}</details></section>` : ''}
    ${by('maybe').length ? `<section><details><summary>ゲームかどうか分からないソフト ${by('maybe').length}件</summary><p class="sub">「VNDBで探す」を押すまで、名前は外部に送りません。</p>${by('maybe').map(item).join('')}</details></section>` : ''}`;
}

/* ---------- 本棚 ---------- */
function library() {
  if (!state.games.length && state.scan.phase !== 'unsupported') return `<section class="stack" style="justify-items:start;padding:40px 0"><h1>${busy() ? 'PCの中のゲームを探しています' : 'まだ作品がありません'}</h1><p>${scanText()}</p>${busy() ? '' : '<a href="#/found">取り込みを開く</a>'}</section>`;
  if (!state.games.length) return `<section class="stack" style="justify-items:start;padding:40px 0"><h1>まだ1本も登録されていません</h1><p>作品名で検索すると、表紙とキャラクターをVNDBから取り込めます。</p><button class="primary" data-act="add">最初の作品を追加</button><a href="#/played">遊んだ作品をまとめて追加</a></section>`;
  const playing = state.games.filter((g) => g.status === 'playing').sort((a, b) => (b.last_played ?? '').localeCompare(a.last_played ?? ''));
  const count = (s) => state.games.filter((g) => s === 'all' || g.status === s).length;
  return `${playing.length ? `<section><h2>続きから</h2><div class="continue">${playing.slice(0, 4).map((g) => `<article class="slot"><a href="#/game/${g.id}" tabindex="-1" aria-hidden="true">${cover(g, false)}</a><div>
      <h3><a href="#/game/${g.id}">${esc(g.title)}</a></h3><p class="sub num">${g.last_played ? `最終プレイ ${day(g.last_played)}・` : ''}${hours(g.total_seconds)}${rate(g) === null ? '' : `・達成率 ${rate(g)}%`}${progressText(g) ? `・${progressText(g)}` : ''}</p>${message(g)}</div></article>`).join('')}</div></section>` : ''}
  ${state.queue.length ? `<section><h2>次にやる</h2><p style="margin-top:8px">${state.queue.slice(0, 5).map((q) => `<a href="#/game/${q.id}">${esc(q.title)}</a>`).join(' → ')}</p></section>` : `<section class="row"><span>次に何をやるか迷ったら</span><a href="#/next">おすすめを見る</a></section>`}
  <section><h2>本棚</h2><div class="tools"><div class="tabs">${Object.entries({ all: 'すべて', ...STATUS }).map(([k, l]) => `<button data-act="tab" data-v="${k}" aria-pressed="${ui.tab === k}">${l} <span class="num">${count(k)}</span></button>`).join('')}</div>
    <input type="search" id="q" placeholder="タイトル・ブランドで探す" aria-label="タイトル・ブランドで探す" value="${esc(ui.q)}">
    <select id="sort" aria-label="並び順">${options({ recent: '最近遊んだ順', added: '追加した順', purchased: '長く積んでいる順', rate: '達成率が高い順', score: '点数が高い順', title: 'タイトル順' }, ui.sort)}</select><button data-act="pick" aria-pressed="${ui.picking}">${ui.picking ? '選択をやめる' : 'まとめて変更'}</button></div>
    ${ui.picking ? `<div class="pickbar row"><span class="num" id="picked">${ui.picked.size}本を選択中</span>${Object.entries(STATUS).map(([k, l]) => `<button data-act="bulk" data-v="${k}">${l}にする</button>`).join('')}<button data-act="confirm-picked">ルートを確定</button><span class="sub">コンプにすると全ルートがクリアになります。日付は空のままです。</span></div>` : ''}
    <div id="shelf">${shelf()}</div></section>`;
}
function shelf() {
  const q = ui.q.trim().toLowerCase();
  const sorts = {
    recent: (a, b) => (b.last_played ?? '').localeCompare(a.last_played ?? '') || b.id - a.id, added: (a, b) => b.id - a.id,
    purchased: (a, b) => (a.purchased_on ?? '9999').localeCompare(b.purchased_on ?? '9999'), rate: (a, b) => (rate(b) ?? -1) - (rate(a) ?? -1),
    score: (a, b) => (b.score ?? -1) - (a.score ?? -1), title: (a, b) => a.title.localeCompare(b.title, 'ja'),
  };
  const list = state.games.filter((g) => (ui.tab === 'all' || g.status === ui.tab) && (!q || `${g.title}\n${g.brand}`.toLowerCase().includes(q))).sort(sorts[ui.sort]);
  if (!list.length) return '<p class="empty">条件に合う作品はありません。</p>';
  return `<div class="grid">${list.map((g) => `<a class="game ${ui.picked.has(g.id) ? 'picked' : ''}" data-pick="${g.id}" href="#/game/${g.id}">${cover(g)}${bar(g)}<b>${esc(g.title)}</b><span class="sub">${esc(g.brand)}</span><span class="sub num">${[tentative(g) ? `仮 ${g.routes.length}ルート` : rate(g) === null ? '' : `${g.routes.filter((r) => r.status === 'done').length}/${g.routes.length}ルート`, g.progress?.percent != null || g.progress?.stage ? progressText(g) : '', g.total_seconds ? hours(g.total_seconds) : '', g.score === null ? '' : `${g.score}点`].filter(Boolean).join('・')}</span></a>`).join('')}</div>`;
}

/* ---------- 作品 ---------- */
function columns(g) {
  const memo = new Map();
  const depth = (r) => { if (!memo.has(r.id)) memo.set(r.id, r.requires.length ? 1 + Math.max(...r.requires.map((id) => depth(routeIn(g, id)))) : 0); return memo.get(r.id); };
  const cols = [];
  for (const r of g.routes) (cols[depth(r)] ??= []).push(r);
  return cols;
}
function routeCard(g, r) {
  const lock = locked(g, r), order = g.routes.indexOf(r) + 1;
  const waits = r.requires.map((id) => routeIn(g, id)).filter((x) => x.status !== 'done').map(routeName);
  return `<article class="route ${r.status} ${lock ? 'locked' : ''}" data-route="${r.id}">
    <div class="row between" style="flex-wrap:nowrap;align-items:start"><button class="name" data-act="route" data-id="${r.id}" aria-label="${esc(routeName(r))}を編集">${order}. ${esc(routeName(r))}</button>${r.score === null ? '' : `<span class="num">${r.score}点</span>`}</div>
    ${lock ? `<p class="sub">解放条件：${esc(waits.join('、'))}</p>` : ''}
    ${masked(r) ? `<button class="text" data-act="reveal" data-id="${r.id}" style="justify-self:start;padding:0">名前を見る（ネタバレ）</button>` : ''}
    ${(() => { const k = !masked(r) && Object.keys(g.progress?.routes ?? {}).find((n) => r.name.includes(n)); return k ? `<p class="sub num">既読 ${Math.floor(g.progress.routes[k])}%</p>` : ''; })()}
    ${r.note && !masked(r) ? `<p class="sub prose">${esc(r.note)}</p>` : ''}
    ${r.review ? `<details><summary class="sub">感想</summary><p class="prose">${esc(r.review)}</p></details>` : ''}
    <div class="seg" role="group" aria-label="${esc(routeName(r))}の進捗">${Object.entries(ROUTE).map(([k, l]) => `<button data-act="route-status" data-id="${r.id}" data-v="${k}" aria-pressed="${r.status === k}">${l}</button>`).join('')}</div></article>`;
}
async function gamePage(id) {
  const g = game(id);
  if (!g) return '<p class="empty">この作品は見つかりませんでした。<a href="#/">本棚に戻る</a></p>';
  const sessions = await api('GET', `/games/${g.id}/sessions`);
  const on = state.running.find((s) => s.game_id === g.id);
  const facts = [['購入', [g.purchased_on && day(`${g.purchased_on}T00:00`), g.store, { dl: 'DL版', package: 'パッケージ版' }[g.format]].filter(Boolean).join('・')], ['発売', g.released], ['使い始める前', g.past_seconds ? `${hours(g.past_seconds)}（ゲームやWindowsの記録から）` : ''], ['進み具合', progressText(g)], ['最後のセーブ', g.progress ? day(g.progress.savedAt) : ''], ['プレイ時間', hours(g.total_seconds) + (g.length_minutes ? ` / 目安 ${hours(g.length_minutes * 60)}` : '')], ['コンプ', g.completed_on && day(`${g.completed_on}T00:00`)]].filter(([, v]) => v);
  return `<section class="head"><div>${cover(g, false)}</div><div class="stack" style="align-content:start">
      <div><h1>${esc(g.title)}</h1><p class="sub">${esc(g.brand)}${g.vndb_id ? ` <a href="https://vndb.org/${esc(g.vndb_id)}" target="_blank" rel="noreferrer">VNDB</a> <button class="text" data-act="relink">別の版に変える</button>` : ''}${g.routes_source ? ` <a href="${esc(g.routes_source)}" target="_blank" rel="noreferrer">攻略ページ（ネタバレあり）</a>` : ''}</p></div>
      <div class="row"><select data-game-status aria-label="状態" style="width:auto">${options(STATUS, g.status)}</select>
        ${on ? `<button class="primary" data-act="stop" data-id="${on.id}" ${on.source === 'auto' ? 'disabled' : ''}>${on.source === 'auto' ? '自動で計測中' : '計測を止める'}</button>` : '<button class="primary" data-act="timer">計測を始める</button>'}
        <button data-act="edit">作品を編集</button>${g.vndb_id ? '' : '<button data-act="relink">VNDBと結びつける</button>'}</div>
      ${g.score === null ? '<div><button data-act="score">点数をつける</button></div>' : `<div class="myscore"><span class="num"><b>${g.score}</b>点</span><span class="sub num"><a href="#/rank">${(({ rank: n, total }) => `${total}本中${n}位`)(place(state.games, g.id, g.score))}</a></span><button class="text" data-act="score">点数を直す</button>${g.comment ? `<p>${esc(g.comment)}</p>` : ''}</div>`}
      <dl class="facts num">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl></div></section>
    <section><div class="row between"><h2>再開メモ</h2><button class="text" data-act="note">メモを書く</button></div>${message(g)}</section>
    <section><div class="row between"><h2>ルート${tentative(g) ? ' <span class="badge">仮</span>' : rate(g) === null ? '' : ` <span class="num">達成率 ${rate(g)}%</span>`}</h2><div class="row"><button data-act="research">ルートを調べて作る</button><button data-act="route-add">ルートを追加</button></div></div>
      ${tentative(g) ? `<div class="pickbar row between" style="margin:10px 0 0"><span>${{ preset: `攻略情報を調べて作った案です。合っていれば確定してください。`, auto: 'VNDBのメインキャラを並べただけの仮です。攻略できないキャラや、足りないルートがあるかもしれません。', searched: '調べて作ったルートです。合っていれば確定してください。', edited: '手を入れた仮のルートです。合っていれば確定してください。' }[g.routes_state]} 確定するまで達成率には数えません。</span><button class="primary" data-act="confirm">これで確定</button></div>` : ''}
      ${g.order_note ? `<p class="prose" style="margin-top:8px"><span class="sub">攻略順メモ</span><br>${esc(g.order_note)}</p>` : ''}
      ${g.routes.length ? `<div class="chart" tabindex="0" aria-label="ルート図"><div class="flow"><svg aria-hidden="true"></svg>${columns(g).map((c) => `<div class="col">${c.map((r) => routeCard(g, r)).join('')}</div>`).join('')}</div></div>` : '<p class="empty">ルートを追加すると、ここに攻略の流れと達成率が出ます。</p>'}</section>
    <section><div class="row between"><h2>感想</h2><a href="#/write/${g.id}">${g.memo_count || g.article ? '感想と記事を開く' : 'しゃべって感想を残す'}</a></div>${g.review ? `<p class="prose" style="margin-top:8px">${esc(g.review)}</p>` : ''}<p class="sub">${[g.memo_count ? `メモ${g.memo_count}件` : '', g.article ? `記事『${esc(g.article.title || '題名なし')}』${g.article.url ? `（<a href="${esc(g.article.url)}" target="_blank" rel="noreferrer">公開済み</a>）` : '（下書き）'}` : ''].filter(Boolean).join('・') || (g.review ? '' : 'まだありません。')}</p></section>
    <section><div class="row between"><h2>プレイ記録</h2><button data-act="session-add">記録を手入力</button></div>
      ${sessions.length ? `<div class="scroll"><table class="num"><thead><tr><th>開始</th><th>時間</th><th>ルート</th><th>記録方法</th><th></th></tr></thead><tbody>${sessions.map((s) => { const r = routeIn(g, s.route_id); return `<tr><td>${new Date(s.started_at).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' })}</td><td>${s.running ? '計測中' : hours(s.seconds)}</td><td>${r ? esc(routeName(r)) : ''}</td><td>${SOURCE[s.source]}</td><td style="text-align:right">${s.running ? '' : `<button class="text" data-act="session-edit" data-id="${s.id}" data-min="${Math.round(s.seconds / 60)}" data-route-id="${s.route_id ?? ''}">修正</button>`}</td></tr>`; }).join('')}</tbody></table></div>` : `<p class="empty">まだ記録がありません。${g.exe_paths ? 'ゲームを起動すると自動で記録されます。' : '「作品を編集」でゲームのexeを登録すると、起動中の時間が自動で記録されます。'}</p>`}</section>`;
}
function drawEdges() {
  const flow = $('.flow'); if (!flow) return;
  const g = game(location.hash.split('/')[2]), o = flow.getBoundingClientRect();
  const box = (id) => $(`[data-route="${id}"]`, flow).getBoundingClientRect();
  $('svg', flow).innerHTML = g.routes.flatMap((r) => r.requires.map((id) => {
    const a = box(id), b = box(r.id), x1 = a.right - o.left, y1 = a.top + a.height / 2 - o.top, x2 = b.left - o.left, y2 = b.top + b.height / 2 - o.top;
    return `<path class="${routeIn(g, id).status === 'done' ? 'open' : ''}" d="M${x1} ${y1} C${x1 + 28} ${y1} ${x2 - 28} ${y2} ${x2} ${y2}"/>`;
  })).join('');
}
addEventListener('resize', drawEdges);
document.addEventListener('toggle', drawEdges, true);

/* ---------- まとめ ---------- */
async function statsPage() {
  const s = await api('GET', `/stats?year=${ui.year}`), t = s.totals, p = s.pace;
  const months = (series, fmt) => { const max = Math.max(1, ...series.flatMap((x) => x.v)); return `<div class="months num">${Array.from({ length: 12 }, (_, i) => `<div class="m"><div class="bars">${series.map((x) => `<span title="${i + 1}月 ${x.l} ${fmt(x.v[i])}">${x.v[i] ? fmt(x.v[i]) : ''}<i class="${x.c ?? ''}" style="height:${(x.v[i] / max) * 84}%"></i></span>`).join('')}</div><span class="sub">${i + 1}月</span></div>`).join('')}</div>`; };
  const h = s.seconds.map((x) => Math.round(x / 360) / 10);
  const forecast = p.open === 0 ? '積みゲーはありません。' : p.months_left === null ? `買うペースが崩すペース以上なので、このままだと積みは減りません。` : `今のペースなら、およそ${p.months_left >= 12 ? `${Math.floor(p.months_left / 12)}年${p.months_left % 12 ? `${p.months_left % 12}か月` : ''}` : `${p.months_left}か月`}で未コンプがなくなります。`;
  const list = (rows, val) => rows.length ? `<table class="num"><tbody>${rows.map((g) => `<tr><td><a href="#/game/${g.id}">${esc(g.title)}</a></td><td style="text-align:right;white-space:nowrap">${val(g)}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">この年の記録はまだありません。</p>';
  return `<div class="row"><h1>${s.year}年のまとめ</h1><select id="year" aria-label="年" style="width:auto">${s.years.map((y) => `<option ${y === s.year ? 'selected' : ''}>${y}</option>`).join('')}</select></div>
    <div class="totals num"><div><b>${hours(t.seconds)}</b><span class="sub">プレイ時間</span></div><div><b>${t.completed}本</b><span class="sub">コンプ</span></div><div><b>${t.routes}</b><span class="sub">クリアしたルート</span></div><div><b>${t.purchased}本</b><span class="sub">購入</span></div><div><b>${t.days}日</b><span class="sub">遊んだ日数</span></div></div>
    <section><h2>積みの消化ペース</h2><p style="margin-top:8px">${forecast}</p><p class="sub num">現在：積み${p.backlog}本、未コンプ${p.open}本。直近180日の平均：月に${p.done_per_month.toFixed(1)}本コンプ、${p.bought_per_month.toFixed(1)}本購入。</p></section>
    <div class="two"><section><h2>月ごとのプレイ時間 <span class="sub">単位：時間</span></h2>${months([{ l: 'プレイ時間', v: h }], (n) => n)}</section>
    <section><h2>購入とコンプ <span class="sub">単位：本<span class="key"></span>コンプ<span class="key b"></span>購入</span></h2>${months([{ l: 'コンプ', v: s.completed }, { l: '購入', v: s.purchased, c: 'b' }], (n) => n)}</section>
    <section><h2>長く遊んだ作品</h2>${list(s.top, (g) => hours(g.seconds))}</section><section><h2>点数が高かった作品</h2>${list(s.best, (g) => `${g.score}点`)}</section></div>
    <section><h2>コンプした作品</h2>${list(s.finished, (g) => day(`${g.completed_on}T00:00`))}</section>`;
}

/* ---------- 設定 ---------- */
const WATCH = { ok: '動いています。登録したexeの起動を15秒ごとに確認します。', starting: '準備中です。', unsupported: 'Windowsで動かしたときだけ使えます。タイマーと手入力は使えます。', error: 'プロセス一覧を取得できていません。30秒ごとに再試行します。' };
/* ---------- 点数 ---------- */
function rankPage() {
  const all = state.games.filter((g) => g.score !== null), list = rank(all.filter((g) => !ui.rankDone || g.status === 'complete')), v = list.map((g) => g.score);
  const open = state.games.filter((g) => g.score === null && g.status === 'complete');
  const fmt = (n) => (Number.isInteger(n) ? n : n.toFixed(1)), meter = (n) => `<span class="meter" aria-hidden="true"><i style="width:${n}%"></i></span>`;
  const tab = (k, l) => `<button data-act="rank-by" data-v="${k}" aria-pressed="${ui.rankBy === k}">${l}</button>`;
  const none = (t) => `<p class="empty">${t}</p>`;
  const table = {
    game: () => list.length ? `<ol class="rank">${list.map((g) => `<li>${`<span class="no num ${g.rank <= 3 ? 'hi' : ''}">${g.rank}</span>`}<a href="#/game/${g.id}" tabindex="-1" aria-hidden="true">${cover(g, false)}</a><div class="what"><a href="#/game/${g.id}"><b>${esc(g.title)}</b></a><span class="sub">${esc([g.brand, g.released?.slice(0, 4), g.status === 'complete' ? '' : STATUS[g.status]].filter(Boolean).join('・'))}</span>${g.comment ? `<p>${esc(g.comment)}</p>` : ''}</div><button class="pt num" data-act="score" data-id="${g.id}" aria-label="${esc(g.title)}の点数を直す。今は${g.score}点">${g.score}<small>点</small>${meter(g.score)}</button></li>`).join('')}</ol>` : none(all.length ? 'コンプした作品には、まだ点数がありません。「コンプした作品だけ」を外すと、ほかの作品も並びます。' : '点数をつけると、ここに高い順で並びます。'),
    brand: () => { const b = byBrand(list); return b.length ? `<ol class="rank plain">${b.map((x) => `<li><span class="no num ${x.rank <= 3 ? 'hi' : ''}">${x.rank}</span><div class="what"><b>${esc(x.name)}</b><span class="sub">${x.games.map((g) => `<a href="#/game/${g.id}">${esc(g.title)}</a> ${g.score}点`).join('、')}</span></div><span class="pt num">${fmt(x.median)}<small>点</small>${meter(x.median)}<small>${x.count}本</small></span></li>`).join('')}</ol><p class="sub">ブランドの点数は中央値です。1本だけのブランドも入っています。</p>` : none('作品に点数をつけると、ブランドの順位が出ます。'); },
    route: () => { const r = rank(state.games.flatMap((g) => g.routes.filter((x) => x.score !== null && !masked(x)).map((x) => ({ ...x, game: g })))); return r.length ? `<ol class="rank plain">${r.map((x) => `<li><span class="no num ${x.rank <= 3 ? 'hi' : ''}">${x.rank}</span><div class="what"><b>${esc(x.name)}</b><span class="sub"><a href="#/game/${x.game.id}">${esc(x.game.title)}</a></span>${x.review ? `<p>${esc(x.review.split('\n')[0].slice(0, 100))}</p>` : ''}</div><span class="pt num">${x.score}<small>点</small>${meter(x.score)}</span></li>`).join('')}</ol>` : none('作品ページでルート名を押すと、ルートごとに点数をつけられます。'); },
  }[ui.rankBy]();
  const h = histogram(v), max = Math.max(1, ...h);
  return `<h1>点数</h1>
    ${open.length ? `<section style="margin-top:20px"><h2>まだ点数がない作品 <span class="sub num">コンプ済み ${open.length}本</span></h2><div class="wlist">${open.map((g) => `<div class="wrow">${cover(g, false)}<span class="row between"><b>${esc(g.title)}</b><button data-act="score" data-id="${g.id}">点数をつける</button></span></div>`).join('')}</div></section>` : ''}
    <section style="margin-top:28px"><div class="row between"><h2>順位表</h2><label class="check"><input type="checkbox" id="rank-done" ${ui.rankDone ? 'checked' : ''}>コンプした作品だけ</label></div>
      <div class="tabs" style="margin:12px 0">${tab('game', '作品')}${tab('brand', 'ブランド')}${tab('route', 'ルート')}</div>${table}</section>
    ${v.length ? `<section><h2>点数の分布</h2><div class="totals num"><div><b>${fmt(median(v))}点</b><span class="sub">中央値</span></div><div><b>${mean(v).toFixed(1)}点</b><span class="sub">平均</span></div><div><b>${v.length}本</b><span class="sub">点数をつけた作品</span></div></div>
      <div class="months num hist" role="img" aria-label="${h.map((n, i) => (n ? `${i * 10}点台${n}本` : '')).filter(Boolean).join('、')}">${h.map((n, i) => `<div class="m"><div class="bars"><span>${n || ''}<i style="height:${(n / max) * 84}%"></i></span></div><span class="sub">${i * 10}〜</span></div>`).join('')}</div></section>` : ''}`;
}
function scoreForm(g) {
  const start = g.score ?? 70;
  const f = form(esc(g.title), `<div class="scorein"><input type="range" min="0" max="100" value="${start}" aria-label="点数のつまみ" data-slide><label>点数（0〜100）<input type="number" name="score" min="0" max="100" inputmode="numeric" value="${g.score ?? ''}" placeholder="${start}"></label></div>
    <p class="sub num" data-place aria-live="polite"></p>
    <label>一言（順位表に出ます）<input name="comment" maxlength="200" value="${esc(g.comment)}"></label>`, async (d) => {
    if (d.get('score') === '') throw new Error('点数を入れてください');
    await api('PATCH', `/games/${g.id}`, { score: d.get('score'), comment: d.get('comment') }); toast(`${d.get('score')}点にしました`);
  }, g.score === null ? {} : { danger: { label: '点数を消す', confirm: 'もう一度押すと消えます', run: () => api('PATCH', `/games/${g.id}`, { score: null }) } });
  const slide = $('[data-slide]', f), n = f.elements.score;
  const show = () => {
    const s = n.value === '' ? null : Number(n.value), t = $('[data-place]', f);
    if (s === null || !(s >= 0 && s <= 100)) { t.textContent = 'つまみを動かすか、数字を入れてください。'; return; }
    const p = place(state.games, g.id, s), near = [p.above && `上：『${p.above.title}』${p.above.score}点`, p.same.length && `同点：『${p.same[0].title}』${p.same.length > 1 ? `ほか${p.same.length - 1}本` : ''}`, p.below && `下：『${p.below.title}』${p.below.score}点`].filter(Boolean);
    t.textContent = `${p.total}本中${p.rank}位${near.length ? `（${near.join('、')}）` : ''}`;
  };
  slide.oninput = () => { n.value = slide.value; show(); }; n.oninput = () => { if (n.value !== '') slide.value = n.value; show(); };
  show(); n.focus();
}

/* ---------- 感想と記事 ---------- */
function writeList() {
  const row = (g) => `<a class="wrow" href="#/write/${g.id}">${cover(g, false)}<span><b>${esc(g.title)}</b><br><span class="sub">${esc([g.memo_count ? `メモ${g.memo_count}件` : '', g.article ? (g.article.url ? '公開済み' : '記事の下書きあり') : ''].filter(Boolean).join('・') || g.brand)}</span></span></a>`;
  const has = state.games.filter((g) => g.memo_count || g.article), rest = state.games.filter((g) => !has.includes(g) && ['complete', 'playing'].includes(g.status)), other = state.games.length - has.length - rest.length;
  return `<h1>感想</h1><p class="sub">作品を選んでしゃべると、感想がたまります。まとめて記事にして、noteに貼り付けられます。</p>
    ${has.length ? `<section style="margin-top:24px"><h2>書いている作品</h2><div class="wlist">${has.map(row).join('')}</div></section>` : ''}
    <section style="margin-top:24px"><h2>まだ感想がない作品</h2>${rest.length ? `<div class="wlist">${rest.map(row).join('')}</div>` : '<p class="empty">コンプかプレイ中の作品がここに並びます。</p>'}${other ? `<p class="sub" style="margin-top:12px">積みと中断の作品は、本棚から作品を開くと感想を残せます。</p>` : ''}</section>`;
}
const write = { id: null, memos: [], article: {}, spoiler: false, length: 'normal', check: '' };
const Speech = window.isSecureContext && (window.SpeechRecognition ?? window.webkitSpeechRecognition);
async function writePage(id) {
  const g = game(id); if (!g) return '<p class="empty">この作品は見つかりませんでした。<a href="#/">本棚に戻る</a></p>';
  await flushArticle();
  if (write.id !== g.id) Object.assign(write, { id: g.id, check: '' });
  Object.assign(write, await api('GET', `/games/${g.id}/writing`));
  const a = write.article, ready = write.memos.length || g.review || g.routes.some((r) => r.review);
  return `<p class="sub"><a href="#/game/${g.id}">${esc(g.title)}</a></p><h1>感想と記事</h1>
    <section style="margin-top:20px"><h2>1. しゃべる</h2>
      ${Speech ? `<p class="sub">順番も言い直しも気にせず、思いついたまま話してください。話した分から保存します。音声は、文字にするためにブラウザの提供元（ChromeならGoogle、EdgeならMicrosoft）へ送られます。</p>` : `<p class="sub">このブラウザではマイクのボタンを使えません。下の欄を押して、スマホならキーボードのマイク、WindowsならWindowsキー＋Hで音声入力できます。</p>`}
      <div class="stack" style="margin-top:12px">${g.routes.length ? `<label>どこの話か<select id="memo-route" style="width:auto;max-width:100%;display:block">${options(Object.fromEntries([['', '作品全体'], ...g.routes.map((r) => [` ${r.id}`, routeName(r)])]), '')}</select></label>` : ''}
        ${Speech ? '<div><button class="primary talk" data-act="talk">しゃべる</button></div><p id="heard" class="heard" hidden aria-live="off"></p>' : ''}
        <details ${Speech ? '' : 'open'}><summary>文字で書く</summary><textarea id="memo-text" rows="4" aria-label="感想を文字で書く" style="margin:8px 0"></textarea><button data-act="memo-add">残す</button></details></div>
      <div class="memos">${write.memos.map((m) => `<article><p class="prose">${esc(m.body)}</p><div class="row between"><span class="sub">${day(m.created_at)}${m.route_id && routeIn(g, m.route_id) ? `・${esc(routeName(routeIn(g, m.route_id)))}` : ''}</span><button class="text" data-act="memo-edit" data-id="${m.id}">直す</button></div></article>`).join('')}</div></section>
    <section><h2>2. 記事にまとめる</h2><p class="sub">感想とまとめ方の指示をコピーして、Claudeを開きます。そこに貼り付けて送り、返ってきた記事を全部コピーして戻ってきてください。</p>
      <div class="row" style="margin:12px 0"><label class="check"><input type="checkbox" id="w-spoiler" ${write.spoiler ? 'checked' : ''}>ネタバレありで書く</label><label class="check">長さ<select id="w-length" style="width:auto">${options({ short: '短め', normal: 'ふつう', long: '長め' }, write.length)}</select></label></div>
      <div class="row"><button class="primary" data-act="ask" ${ready ? '' : 'disabled'}>コピーしてClaudeを開く</button><button data-act="paste-article">返ってきた記事を貼り付ける</button>${ready ? '' : '<span class="sub">先に感想を残してください</span>'}</div></section>
    <section><h2>3. noteに出す</h2>
      ${write.check ? `<div class="pickbar" style="margin-top:12px"><b>確認してほしいところ</b><p class="prose">${esc(write.check)}</p></div>` : ''}
      <div class="wedit"><div class="stack" style="align-content:start"><label>題名<input id="a-title" maxlength="300" value="${esc(a.title)}"></label><label>本文<textarea id="a-body" rows="18" placeholder="## 見出し、**太字** が使えます">${esc(a.body)}</textarea></label></div>
        <div><p class="sub">仕上がり</p><div class="preview" id="preview">${toHtml(a.body) || '<p class="sub">本文を入れると、ここに仕上がりが出ます。</p>'}</div></div></div>
      <div class="row" style="margin-top:14px"><button data-act="copy-title">題名をコピー</button><button class="primary" data-act="copy-body">本文をコピー</button><a href="https://note.com/notes/new" target="_blank" rel="noreferrer">noteの新しい記事を開く</a></div>
      <p class="sub" style="margin-top:6px">本文は見出しや太字がついたままコピーされます。noteの本文欄に貼り付け、内容を確かめてから公開してください。</p>
      <label style="margin-top:14px">公開した記事のURL（公開したら入れておくと、作品ページから確認できます）<input id="a-url" type="url" placeholder="https://note.com/…" value="${esc(a.url)}"></label></section>`;
}
// 入力した記事は、手を止めたときに保存する
let dirty = null, dirtyTimer;
async function flushArticle() { clearTimeout(dirtyTimer); if (!dirty) return; const { id, ...v } = dirty; dirty = null; try { await api('PUT', `/games/${id}/article`, v); } catch (e) { dirty ??= { id, ...v }; throw e; } const g = game(id); if (g) await load(); }
function editArticle(v) { dirty = { ...dirty, id: write.id, ...v }; clearTimeout(dirtyTimer); dirtyTimer = setTimeout(() => flushArticle().catch((e) => toast(e.message)), 700); }

// 音声入力。沈黙でブラウザが止めても、止めるを押すまで続ける。話した分から保存する
const talk = { on: false, rec: null, memo: null, text: '', saving: Promise.resolve() };
function talkSave() {
  const { game: gid, route } = talk;
  talk.saving = talk.saving.then(async () => {
    const body = talk.text.trim(); if (!body) return;
    if (talk.memo) await api('PATCH', `/memos/${talk.memo}`, { body }); else talk.memo = (await api('POST', `/games/${gid}/memos`, { body, route_id: route })).id;
    talk.failed = false;
  }).catch((e) => { talk.failed = true; toast(`感想を保存できませんでした。${e.message}`); });
}
function talkStart() {
  const rec = new Speech();
  Object.assign(rec, { lang: 'ja-JP', continuous: true, interimResults: true });
  Object.assign(talk, { on: true, rec, memo: null, text: '', game: write.id, route: Number($('#memo-route')?.value.trim()) || null, error: '' });
  let interim = '';
  const show = () => { const h = $('#heard'); if (h) { h.hidden = false; h.textContent = `${talk.text}${interim}` || '聞いています…'; h.scrollTop = h.scrollHeight; } };
  rec.onresult = (e) => {
    interim = ''; let added = false;
    for (let i = e.resultIndex; i < e.results.length; i++) { const t = e.results[i][0].transcript; if (e.results[i].isFinal) { talk.text += `${t.trim()}\n`; added = true; } else interim += t; }
    show(); if (added) talkSave();
  };
  rec.onerror = (e) => {
    if (e.error === 'no-speech' || e.error === 'aborted') return;
    talk.on = false;
    talk.error = { 'not-allowed': 'マイクが許可されていません。アドレス欄の左のアイコンから、マイクを許可してください', 'audio-capture': 'マイクが見つかりません', network: '音声を文字にするサービスに接続できませんでした' }[e.error] ?? `音声入力が止まりました（${e.error}）`;
  };
  rec.onend = async () => {
    if (interim.trim()) { talk.text += `${interim.trim()}\n`; interim = ''; talkSave(); } // 途中で切れた分も残す
    if (talk.on) { try { rec.start(); return; } catch { talk.on = false; } }
    await talk.saving;
    if (talk.error) toast(talk.error); else if (!talk.failed) toast(talk.text ? '感想を残しました' : '聞き取れませんでした。マイクを確かめてください');
    const lost = talk.failed ? talk.text : '';
    if (location.hash === `#/write/${talk.game}`) { await refresh().catch(() => {}); if (lost && $('#memo-text')) { $('#memo-text').value = lost; $('#memo-text').closest('details').open = true; } }
  };
  rec.start(); show();
  const b = $('.talk'); b.textContent = '止める'; b.classList.add('on');
}
function talkStop() { if (talk.on) { talk.on = false; talk.rec.stop(); } }

async function copy(text, html, root = document.body) {
  try {
    if (html) await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })]);
    else await navigator.clipboard.writeText(text);
  } catch {
    // http で開いたスマホなど、新しい方法が使えないとき
    const t = Object.assign(document.createElement('textarea'), { value: text }); root.append(t); t.select();
    const put = (e) => { e.preventDefault(); e.clipboardData.setData('text/plain', text); if (html) e.clipboardData.setData('text/html', html); };
    document.addEventListener('copy', put); const ok = document.execCommand('copy'); document.removeEventListener('copy', put); t.remove();
    if (!ok) throw new Error('コピーできませんでした');
  }
}
const articleNow = () => ({ title: $('#a-title').value, body: $('#a-body').value });
const pasteForm = () => form('返ってきた記事を貼り付ける', `<label>Claudeの返事をそのまま貼り付けてください<textarea name="text" rows="14" required></textarea></label>${$('#a-body').value.trim() ? '<p class="sub">今の題名と本文は、貼り付けた内容に置き換わります。</p>' : ''}`, async (d) => {
  const p = parseArticle(d.get('text')); if (!p.body) throw new Error('本文が見つかりませんでした');
  await flushArticle();
  await api('PUT', `/games/${write.id}/article`, { title: p.title || $('#a-title').value, body: p.body }); write.check = p.check; toast('記事を取り込みました');
}, { save: '取り込む' });
const memoForm = (m) => form('感想を直す', `<label>感想<textarea name="body" rows="10" required>${esc(m.body)}</textarea></label>`, (d) => api('PATCH', `/memos/${m.id}`, { body: d.get('body') }), { danger: { label: 'この感想を削除', confirm: 'もう一度押すと削除', run: () => api('DELETE', `/memos/${m.id}`) } });

function settingsPage() {
  const s = state.settings;
  return `<h1 style="margin-bottom:24px">設定</h1><section class="stack"><h2>表示</h2>
    <label class="check"><input type="checkbox" data-setting="spoiler_guard" ${s.spoiler_guard ? 'checked' : ''}>ネタバレ指定のルートは、攻略を始めるまで名前を伏せる</label>
    <label class="check"><input type="checkbox" data-setting="blur_nsfw" ${s.blur_nsfw ? 'checked' : ''}>過激な表紙をぼかす</label></section>
    <section class="stack"><h2>自動取り込み</h2><label class="check"><input type="checkbox" data-setting="auto_scan" ${s.auto_scan ? 'checked' : ''}>PCの中のゲームを1日1回探し、知らないゲームを起動したときも登録する</label><p class="sub">ゲームらしいものの名前と、Steamで遊んだアプリのIDだけをVNDBに送って照合します。</p></section>
    <section class="stack"><h2>進み具合の自動反映</h2><label class="check"><input type="checkbox" data-setting="read_saves" ${s.read_saves ? 'checked' : ''}>ゲームのセーブデータを読み、クリアと既読率を反映する</label><p class="sub">読むだけで、セーブデータは変更しません。対応していないゲームは、時間の目安だけを出します。</p></section>
    <section class="stack"><h2>プレイ時間の自動計測</h2><p>${WATCH[state.watcher]}</p></section>
    <section class="stack"><h2>スマホから見る</h2>${state.lan.length ? `<p>同じWi-Fiにつないだスマホで、次のURLを開いてください。URLを知っている人は記録を見たり変えたりできます。</p>${state.lan.map((u) => `<code style="overflow-wrap:anywhere">${esc(u)}</code>`).join('')}` : '<p>PCで <code>start-lan.bat</code> から起動すると、PCで開いたこの画面にスマホ用のURLが出ます。</p>'}</section>
    <section class="stack"><h2>バックアップ</h2><p>記録はこのPCの <code>data</code> フォルダにだけ保存され、GitHubには上がりません。表紙画像は書き出しに含まれません。</p><div class="row"><button data-act="export">書き出す</button><button data-act="import">読み込む</button><input type="file" id="file" accept=".json" hidden></div></section>`;
}

/* ---------- 描画 ---------- */
let renderNo = 0;
async function render() {
  const no = ++renderNo;
  const [, page, id] = location.hash.split('/');
  document.querySelectorAll('.top nav a').forEach((a) => a.toggleAttribute('aria-current', a.hash === `#/${page === 'game' ? '' : page === 'played' ? 'found' : page ?? ''}`));
  let html;
  try { html = page === 'game' ? await gamePage(id) : page === 'rank' ? rankPage() : page === 'write' ? (id ? await writePage(id) : writeList()) : page === 'stats' ? await statsPage() : page === 'played' ? await playedPage() : page === 'next' ? await nextPage() : page === 'found' ? await foundPage() : page === 'settings' ? settingsPage() : library(); }
  catch (e) { html = `<p class="err">${esc(e.message)}</p>`; }
  if (no !== renderNo) return;
  const scroll = $('.chart')?.scrollLeft;
  $('#view').innerHTML = html;
  if (scroll && $('.chart')) $('.chart').scrollLeft = scroll;
  drawEdges(); nowBar();
}
function nowBar() {
  $('#now').innerHTML = state.running.map((s) => { const g = game(s.game_id); return g ? `<span class="num"><a href="#/game/${g.id}">${esc(g.title)}</a> を計測中 <span data-since="${s.started_at}"></span></span>${s.source === 'timer' ? `<button data-act="stop" data-id="${s.id}">止める</button>` : ''}` : ''; }).join('');
  $('#wait').textContent = busy() ? ' …' : state.scan.waiting + state.scan.past ? ` ${state.scan.waiting + state.scan.past}` : '';
  tickClock();
}
function tickClock() { document.querySelectorAll('[data-since]').forEach((e) => { const n = Math.max(0, Math.floor((Date.now() + clockSkew - new Date(e.dataset.since)) / 1000)); e.textContent = `${Math.floor(n / 3600)}:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`; }); }
setInterval(tickClock, 1000);
async function load() { state = await api('GET', '/state'); clockSkew = new Date(state.now) - Date.now(); }
async function refresh() { await load(); await render(); }
// 自動計測と取り込みの進み具合を画面に反映する（取り込み中は3秒、ふだんは15秒ごと）
let ticks = 0;
setInterval(async () => {
  if (document.hidden || !state || (++ticks % 5 && !busy() && state.scan.adding.done === state.scan.adding.total)) return;
  const sig = () => JSON.stringify([state.running.map((s) => s.id), state.watcher, state.scan, state.games.map((g) => [g.status, g.progress?.savedAt])]);
  const before = sig();
  try { await load(); } catch { return; }
  if (sig() !== before && !$('#dlg').open && !tap.picked.size && !document.activeElement?.matches('input, textarea, select') && !$('#memo-text')?.value && !talk.on && !ui.picking) render(); else nowBar();
}, 3000);
addEventListener('hashchange', () => { talkStop(); scrollTo(0, 0); render(); });
addEventListener('beforeunload', (e) => { if (dirty || talk.on) e.preventDefault(); });

/* ---------- ダイアログ ---------- */
const dlg = $('#dlg');
function form(title, body, onSave, { save = '保存', danger } = {}) {
  dlg.innerHTML = `<form class="stack"><h2>${title}</h2>${body}<p class="err" role="alert"></p><div class="row between"><div>${danger ? `<button type="button" class="danger" data-danger>${danger.label}</button>` : ''}</div><div class="row"><button type="button" data-close>キャンセル</button><button class="primary">${save}</button></div></div></form>`;
  const f = $('form', dlg);
  const attempt = async (fn) => { const b = $('.primary', f); b.disabled = true; $('.err', f).textContent = ''; try { await fn(); dlg.close(); await refresh(); } catch (e) { $('.err', f).textContent = e.message; } finally { b.disabled = false; } };
  f.onsubmit = (e) => { e.preventDefault(); attempt(() => onSave(new FormData(f), f)); };
  if (danger) { const b = $('[data-danger]', f); b.onclick = () => { if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = danger.confirm; } else attempt(danger.run); }; }
  if (!dlg.open) dlg.showModal();
  return f;
}
dlg.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) dlg.close(); });

const purchaseFields = (g) => `<div class="form2"><label>状態<select name="status">${options(STATUS, g.status ?? 'backlog')}</select></label><label>購入日<input type="date" name="purchased_on" value="${esc(g.purchased_on)}"></label>
  <label>購入元<input name="store" list="stores" value="${esc(g.store)}"><datalist id="stores">${[...new Set(['FANZA', 'DLsite', 'Getchu.com', 'Amazon', ...state.games.map((x) => x.store)])].filter(Boolean).map((s) => `<option value="${esc(s)}">`).join('')}</datalist></label>
  <label>形態<select name="format">${options({ '': '未設定', dl: 'DL版', package: 'パッケージ版' }, g.format)}</select></label></div>`;

function gameForm(g) {
  const f = form(g ? '作品を編集' : '作品を手入力で追加', `<label>タイトル<input name="title" required value="${esc(g?.title)}"></label><label>ブランド<input name="brand" value="${esc(g?.brand)}"></label>${purchaseFields(g ?? {})}
    ${g ? `<div class="form2"><label>点数（0〜100）<input type="number" name="score" min="0" max="100" value="${esc(g.score)}"></label><label>コンプした日<input type="date" name="completed_on" value="${esc(g.completed_on)}"></label></div><label>感想<textarea name="review">${esc(g.review)}</textarea></label><label>攻略順メモ<textarea name="order_note">${esc(g.order_note)}</textarea></label>
    <label>ゲームのexe（自動計測用。複数あるときは1行に1つ）<textarea name="exe_paths" placeholder="C:\\Games\\sample\\game.exe">${esc(g.exe_paths)}</textarea></label><div><button type="button" id="pick">起動中のゲームから選ぶ</button><div id="procs"></div></div>`
    : '<label>ルート（1行に1つ。あとからでも追加できます）<textarea name="routes"></textarea></label>'}`,
  async (d) => {
    const v = Object.fromEntries(d);
    if (g) {
      // 状態を変えたときは、コンプ日をサーバー側の自動設定に任せる
      if (v.status !== g.status && v.completed_on === (g.completed_on ?? '')) delete v.completed_on;
      await api('PATCH', `/games/${g.id}`, v);
    } else { const { id } = await api('POST', '/games', { ...v, routes: v.routes.split('\n').map((n) => n.trim()).filter(Boolean).map((name) => ({ name })) }); location.hash = `#/game/${id}`; }
  }, g ? { danger: { label: '作品を削除', confirm: 'ルートと記録も消えます。もう一度押すと削除', run: async () => { await api('DELETE', `/games/${g.id}`); location.hash = '#/'; } } } : { save: '追加' });
  if (g) $('#pick', f).onclick = async () => {
    const box = $('#procs', f);
    try {
      const { state: st, items } = await api('GET', '/processes');
      box.innerHTML = items.length ? items.map((p) => `<button type="button" class="text" data-path="${esc(p.path)}" style="display:block;white-space:normal;text-align:left">${esc(p.title)}<br><span class="sub">${esc(p.path)}</span></button>`).join('') : `<p class="sub">${st === 'ok' ? '起動中のゲームが見つかりません。ゲームを起動して15秒ほど待ってから、もう一度押してください。' : WATCH[st]}</p>`;
    } catch (e) { box.textContent = e.message; }
    box.onclick = (e) => { const p = e.target.closest('[data-path]')?.dataset.path; if (!p) return; const t = f.elements.exe_paths; if (!t.value.split('\n').includes(p)) t.value = [t.value.trim(), p].filter(Boolean).join('\n'); box.innerHTML = '<p class="sub">登録欄に追加しました。</p>'; };
  };
}

/* ルートを調べて作る：Claude Codeがあれば自動、なければコピーと貼り付け */
async function researchDialog(g) {
  const base = `/games/${g.id}/research`, shell = (body, foot = '') => { dlg.innerHTML = `<div class="stack"><h2>ルートを調べて作る</h2>${body}<p class="err" role="alert"></p><div class="row between"><button data-close>閉じる</button><div class="row">${foot}</div></div></div>`; };
  const err = (x) => { $('.err', dlg).textContent = x.message ?? x; }, here = () => dlg.open && dlg.dataset.research === String(g.id);
  const edition = () => $('[name=edition]', dlg)?.value ?? '';
  const editionField = `<label>遊んだ版や機種（分かれば）<input name="edition" maxlength="100" placeholder="例：PSP版、リメイク版"></label>`;
  shell('<p class="sub">準備しています…</p>'); dlg.dataset.research = g.id; dlg.showModal();
  dlg.addEventListener('close', () => { delete dlg.dataset.research; }, { once: true });

  const preview = (r) => {
    const hide = (x) => state.settings.spoiler_guard && x.spoiler && !g.routes.some((o) => o.name === x.name && o.status !== 'todo');
    const name = (x) => (hide(x) ? '？？？' : esc(x.name));
    shell(`<p>この内容で作ります。</p><ol class="found-routes">${r.routes.map((x) => `<li><b>${name(x)}</b>${x.requires.length ? `<br><span class="sub">先に：${x.requires.map((i) => name(r.routes[i])).join('、')}</span>` : ''}</li>`).join('')}</ol>
      ${r.note ? `<p class="prose"><span class="sub">攻略順メモ</span><br>${esc(r.note)}</p>` : ''}
      ${r.unsure.length ? `<div class="pickbar" style="margin:0"><b>確かめられなかったこと</b><ul>${r.unsure.map((u) => `<li>${esc(u)}</li>`).join('')}</ul></div>` : ''}
      <p class="sub">${r.source ? `参考：<a href="${esc(r.source)}" target="_blank" rel="noreferrer">${esc(new URL(r.source).hostname)}</a>（ネタバレあり）。` : '参考にしたページは書かれていませんでした。'}今のルートと入れ替えます。進めたルートや、メモ・感想・点数があるルートは消しません。${g.status === 'complete' ? 'コンプ済みの作品なので、新しいルートもクリア済みになります。' : ''}</p>`,
      '<button data-again>やり直す</button><button class="primary" data-use>このルートで作る</button>');
    $('[data-again]', dlg).onclick = () => choose();
    $('[data-use]', dlg).onclick = async (e) => { e.target.disabled = true; try { await api('PUT', `/games/${g.id}/routes`, r); dlg.close(); await refresh(); toast('ルートを作りました。合っていれば確定してください'); } catch (x) { e.target.disabled = false; err(x); } };
  };
  const manual = (auto) => {
    shell(`<p class="sub">依頼文をコピーしてClaudeを開きます。貼り付けて送り、返ってきた答えを全部コピーして、下に貼り付けてください。</p>${editionField}
      <div><button data-copy>コピーしてClaudeを開く</button></div><label>Claudeの答え<textarea name="answer" rows="7"></textarea></label>`, `${auto ? '<button data-again>自動で調べる</button>' : ''}<button class="primary" data-read>内容を確認する</button>`);
    if (!auto) $('.err', dlg).insertAdjacentHTML('beforebegin', '<p class="sub">ボタン1つで自動にするには、アプリのフォルダにある claude-setup.bat をダブルクリックして、Claude Codeを入れてログインしてください（有料プランが必要です）。終わったら、この画面を開き直すと切り替わります。</p>');
    $('[data-copy]', dlg).onclick = async () => { try { await copy(buildResearch(g, edition()), '', dlg); window.open('https://claude.ai/new', '_blank', 'noopener'); toast('コピーしました。開いた画面に貼り付けて送ってください'); } catch (x) { err(x); } };
    $('[data-read]', dlg).onclick = () => { try { preview(parseRoutes($('[name=answer]', dlg).value)); } catch (x) { err(x); } };
    if (auto) $('[data-again]', dlg).onclick = () => choose();
  };
  const wait = async () => {
    shell('<p>攻略ページを調べています。数分かかります。</p><p class="sub">閉じても続きます。あとで同じボタンを押すと、結果を確認できます。</p>');
    for (;;) {
      await new Promise((r) => setTimeout(r, 2500)); if (!here()) return;
      const { job } = await api('GET', base).catch(() => ({ job: { phase: 'busy' } })); if (!here()) return;
      if (job?.phase === 'done') return preview(checkRoutes(job.result));
      if (job?.phase !== 'busy') { await choose(); return err(job?.error ?? '調べるのが途中で止まりました'); }
    }
  };
  const choose = async () => {
    const { cli } = await api('GET', base); if (!here()) return;
    if (!cli) return manual(false);
    shell(`<p>このPCのClaude Codeを使って攻略ページを調べ、ルートと順番をまとめます。Claudeの利用枠を少し使います。</p>${editionField}`, '<button data-manual>自分で貼り付ける</button><button class="primary" data-go>調べる</button>');
    $('[data-manual]', dlg).onclick = () => manual(true);
    $('[data-go]', dlg).onclick = async (e) => { e.target.disabled = true; try { await api('POST', base, { edition: edition() }); await wait(); } catch (x) { e.target.disabled = false; err(x); } };
  };
  try { const { job } = await api('GET', base); if (!here()) return; if (job?.phase === 'busy') await wait(); else if (job?.phase === 'done') preview(checkRoutes(job.result)); else await choose(); } catch (x) { err(x); }
}
function linkDialog(g) {
  addDialog(g);
  $('[name=q]', dlg).value = g.title; $('form', dlg).requestSubmit();
}
function addDialog(target) {
  target = target?.title ? target : null;
  const merge = target && !target.vndb_id && !target.routes.length;
  dlg.innerHTML = `<div class="stack"><h2>${target ? (target.vndb_id ? '別の版に変える' : 'VNDBの作品と結びつける') : '作品を追加'}</h2><form class="row" style="flex-wrap:nowrap"><input name="q" type="search" required placeholder="作品名、またはVNDBのURL" aria-label="作品名、またはVNDBのURL"><button class="primary">検索</button></form><p class="err" role="alert"></p><div id="hits"></div><div class="row between"><button class="text" data-manual ${target ? 'hidden' : ''}>手入力で追加する</button><button data-close>閉じる</button></div></div>`;
  dlg.showModal();
  $('[data-manual]', dlg).onclick = () => gameForm(null);
  $('form', dlg).onsubmit = async (e) => {
    e.preventDefault();
    const b = $('.primary', dlg); b.disabled = true; $('.err', dlg).textContent = ''; $('#hits').textContent = '検索しています…';
    try {
      const hits = await api('GET', `/vndb/search?q=${encodeURIComponent(e.target.q.value)}`);
      $('#hits').innerHTML = hits.length ? hits.map((h, i) => { const dup = state.games.some((g) => g.vndb_id === h.vndb_id); return `<div class="hit">${cover(h, false)}<div><b>${esc(h.title)}</b><br><span class="sub">${esc([h.brand, h.released].filter(Boolean).join('・'))}</span></div><button data-hit="${i}" ${dup && !merge ? 'disabled' : ''}>${dup ? (merge ? '登録済みとまとめる' : '登録済み') : '選ぶ'}</button></div>`; }).join('') : '<p class="sub">見つかりませんでした。別の表記で探すか、手入力で追加してください。</p>';
      $('#hits').onclick = (ev) => { const h = ev.target.closest('[data-hit]'); if (!h) return; if (!target) return importForm(hits[h.dataset.hit], h); h.disabled = true; h.textContent = '変えています…'; api('POST', `/games/${target.id}/link`, { vndb_id: hits[h.dataset.hit].vndb_id }).then(async (r) => { dlg.close(); if (r.id !== target.id) location.hash = `#/game/${r.id}`; await refresh(); toast(r.id === target.id ? (target.vndb_id ? '別の版に変えました' : '結びつけました') : '1つにまとめました'); }, (x) => { h.disabled = false; h.textContent = '選ぶ'; $('.err', dlg).textContent = x.message; }); };
    } catch (x) { $('#hits').textContent = ''; $('.err', dlg).textContent = x.message; } finally { b.disabled = false; }
  };
}
async function importForm(h, button) {
  button.disabled = true;
  let chars = [], failed = '';
  try { chars = await api('GET', `/vndb/characters?id=${h.vndb_id}`); } catch (e) { failed = e.message; }
  const hide = (c) => c.spoiler && state.settings.spoiler_guard;
  form(esc(h.title), `${purchaseFields({})}<fieldset><legend>ルートにするキャラクター</legend>${failed ? `<p class="err">${esc(failed)}</p>` : ''}${chars.length ? chars.map((c, i) => `<label class="check"><input type="checkbox" name="char" value="${i}" ${c.role === 'primary' && c.sex !== 'm' ? 'checked' : ''}><span>${hide(c) ? '？？？（ネタバレ）' : esc(c.name)} <span class="sub">${ROLE[c.role]}</span></span></label>`).join('') : '<p class="sub">キャラクター情報がありません。</p>'}<p class="sub">攻略対象かどうかまではVNDBに載っていないので、不要なものは外してください。</p></fieldset>
    <label>そのほかのルート（1行に1つ。共通、TRUEなど）<textarea name="extra"></textarea></label>`, async (d) => {
    const { char, extra, ...v } = Object.fromEntries(d);
    const routes = [...d.getAll('char').map((i) => ({ name: chars[i].name, spoiler: chars[i].spoiler })), ...extra.split('\n').map((n) => n.trim()).filter(Boolean).map((name) => ({ name }))];
    const { id } = await api('POST', '/vndb/import', { ...v, vndb_id: h.vndb_id, routes });
    location.hash = `#/game/${id}`; toast('追加しました。解放条件は各ルートの名前を押すと設定できます');
  }, { save: '追加' });
}

function routeForm(g, r) {
  const others = g.routes.filter((x) => x.id !== r?.id);
  const f = form(r ? 'ルートを編集' : 'ルートを追加', `<label>ルート名<input name="name" required value="${esc(r?.name)}"></label>
    ${others.length ? `<fieldset><legend>解放条件（クリアが必要なルート）</legend>${others.map((x) => `<label class="check"><input type="checkbox" name="requires" value="${x.id}" ${r?.requires.includes(x.id) ? 'checked' : ''}>${esc(routeName(x))}</label>`).join('')}</fieldset>` : ''}
    <label class="check"><input type="checkbox" name="spoiler" ${r?.spoiler ? 'checked' : ''}>名前がネタバレになるルート（攻略を始めるまで伏せる）</label>
    <label>攻略メモ<textarea name="note">${esc(r?.note)}</textarea></label>
    ${r ? `<div class="form2"><label>点数（0〜100）<input type="number" name="score" min="0" max="100" value="${esc(r.score)}"></label><label>クリアした日<input type="date" name="cleared_on" value="${esc(r.cleared_on)}"></label></div><label>感想<textarea name="review">${esc(r.review)}</textarea></label>
    <div class="row"><span class="sub">推奨攻略順</span><button type="button" data-move="-1">前へ</button><button type="button" data-move="1">後ろへ</button><span class="num" id="pos">${g.routes.indexOf(r) + 1}番目</span></div>` : ''}`,
  async (d, el) => {
    const v = { ...Object.fromEntries(d), spoiler: el.elements.spoiler.checked, requires: d.getAll('requires').map(Number) };
    if (!r) return api('POST', `/games/${g.id}/routes`, v);
    await api('PATCH', `/routes/${r.id}`, v);
    if (pos !== g.routes.indexOf(r)) { const ids = others.map((x) => x.id); ids.splice(pos, 0, r.id); await api('PUT', `/games/${g.id}/route-order`, { ids }); }
  }, r ? { danger: { label: 'ルートを削除', confirm: 'もう一度押すと削除', run: () => api('DELETE', `/routes/${r.id}`) } } : { save: '追加' });
  let pos = r ? g.routes.indexOf(r) : 0;
  f.querySelectorAll('[data-move]').forEach((b) => { b.onclick = () => { pos = Math.min(g.routes.length - 1, Math.max(0, pos + Number(b.dataset.move))); $('#pos', f).textContent = `${pos + 1}番目`; }; });
}
function sessionForm(g, s) {
  const pick = `<label>ルート<select name="route_id">${options(Object.fromEntries([['', '指定なし'], ...g.routes.map((r) => [` ${r.id}`, routeName(r)])]), s?.route ? ` ${s.route}` : '')}</select></label>`;
  form(s ? 'プレイ記録を修正' : 'プレイ記録を手入力', `${s ? '' : `<label>開始日時<input type="datetime-local" name="started_at" required value="${today()}T21:00"></label>`}<label>プレイ時間（分）<input type="number" name="minutes" min="1" max="6000" required value="${s?.min ?? 60}"></label>${pick}`, (d) => {
    const v = Object.fromEntries(d); v.route_id = v.route_id.trim() || null;
    return s ? api('PATCH', `/sessions/${s.id}`, v) : api('POST', `/games/${g.id}/sessions`, { ...v, started_at: new Date(v.started_at).toISOString() });
  }, s ? { danger: { label: '記録を削除', confirm: 'もう一度押すと削除', run: () => api('DELETE', `/sessions/${s.id}`) } } : {});
}
const noteForm = (g) => form('再開メモ', `<label>次に再開するときの自分へ<textarea name="resume_note" rows="5" placeholder="共通ルートの選択肢3つ目から。セーブは12番">${esc(g.resume_note)}</textarea></label>`, (d) => api('PATCH', `/games/${g.id}`, Object.fromEntries(d)));

/* ---------- 操作 ---------- */
const foundCall = async (b, path, body) => { b.closest('.found').querySelectorAll('button').forEach((x) => { x.disabled = true; }); try { return await api('POST', `/found/${b.dataset.id}/${path}`, body ?? {}); } finally { await refresh(); } };
const actions = {
  confirm: async (b, g) => { await api('POST', '/games/confirm-routes', { ids: [g.id] }); await refresh(); toast('ルートを確定しました'); },
  'confirm-picked': async () => { if (!ui.picked.size) return toast('確定する作品を選んでください'); await api('POST', '/games/confirm-routes', { ids: [...ui.picked] }); toast(`${ui.picked.size}本のルートを確定しました`); ui.picking = false; ui.picked.clear(); await refresh(); },
  scan: async () => { await api('POST', '/scan', {}); await refresh(); },
  'found-accept': async (b) => { await foundCall(b, 'accept', { vndb_id: b.dataset.v, status: b.dataset.status }); toast('登録しました'); },
  'found-asis': async (b) => { await foundCall(b, 'accept'); toast('登録しました'); },
  'found-ignore': (b) => foundCall(b, 'ignore'),
  'found-lookup': async (b) => { const { added } = await foundCall(b, 'lookup'); toast(added ? '一致する作品が見つかったので登録しました' : '1つに決められなかったので「確認が必要なもの」に移しました'); },
  plan: async (b) => {
    const { key, v } = b.dataset, x = [...next.owned, ...next.fresh, ...next.wish, ...next.hidden].find((p) => p.key === key);
    await api('PUT', '/plans', { key, kind: v || null, data: x && key.startsWith('v:') ? { title: x.title, brand: x.brand, image: x.image, nsfw: x.nsfw, length: x.length, released: x.released } : {} });
    toast({ queue: 'やる予定に入れました', wish: '「気になる」に入れました', hidden: '勧めないようにしました。ページの一番下から戻せます' }[v] ?? '一覧から外しました'); await refresh();
  },
  'plan-move': async (b) => { const keys = next.queue.map((p) => p.key), i = Number(b.dataset.i), j = i + Number(b.dataset.v); [keys[i], keys[j]] = [keys[j], keys[i]]; await api('PUT', '/plans/order', { keys }); await refresh(); },
  'next-refresh': async () => { await api('POST', '/next/refresh', {}); await render(); const wait = setInterval(async () => { if (!location.hash.startsWith('#/next')) return clearInterval(wait); if ((await api('GET', '/next')).state !== 'busy') { clearInterval(wait); render(); } }, 3000); },
  more: () => { ui.more = true; render(); },
  'tap-by': async (b) => { Object.assign(tap, { by: b.dataset.v, q: '', page: 1 }); await tapLoad(); await render(); },
  'tap-more': async (b) => { b.disabled = true; tap.page++; await tapLoad(true); await render(); },
  tap: (b) => { const id = b.dataset.v; if (!tap.picked.delete(id)) tap.picked.set(id, 1); b.classList.toggle('picked'); b.setAttribute('aria-pressed', tap.picked.has(id)); $('.tapbar').hidden = !tap.picked.size; $('.tapbar').innerHTML = tapBar(); },
  'tap-add': async (b) => { const { count } = await api('POST', '/played', { ids: [...tap.picked.keys()], status: b.dataset.v }); tap.picked.clear(); toast(`${count}本の登録を始めました。表紙などを取りながら進めます`); await refresh(); },
  relink: (b, g) => linkDialog(g),
  research: (b, g) => researchDialog(g),
  score: (b, g) => scoreForm(b.dataset.id ? game(b.dataset.id) : g),
  'rank-by': (b) => { ui.rankBy = b.dataset.v; render(); },
  talk: () => { if (talk.on) talkStop(); else talkStart(); },
  'memo-add': async () => { const t = $('#memo-text'); await api('POST', `/games/${write.id}/memos`, { body: t.value, route_id: Number($('#memo-route')?.value.trim()) || null }); t.value = ''; await refresh(); toast('感想を残しました'); },
  'memo-edit': (b) => memoForm(write.memos.find((m) => m.id === Number(b.dataset.id))),
  ask: async (b, g) => { await copy(buildPrompt(g, write.memos, write)); window.open('https://claude.ai/new', '_blank', 'noopener'); toast('コピーしました。開いた画面に貼り付けて送ってください'); },
  'paste-article': () => pasteForm(),
  'copy-title': async () => { const { title } = articleNow(); if (!title.trim()) return toast('題名がまだありません'); await copy(title.trim()); toast('題名をコピーしました'); },
  'copy-body': async () => { const { body } = articleNow(); if (!body.trim()) return toast('本文がまだありません'); await copy(body, toHtml(body)); toast('本文をコピーしました。noteの本文欄に貼り付けてください'); },
  pick: () => { ui.picking = !ui.picking; ui.picked.clear(); render(); },
  bulk: async (b) => { if (!ui.picked.size) return toast('変更する作品を選んでください'); await api('POST', '/games/bulk', { ids: [...ui.picked], status: b.dataset.v }); toast(`${ui.picked.size}本を${STATUS[b.dataset.v]}にしました`); ui.picking = false; ui.picked.clear(); await refresh(); },
  add: addDialog,
  tab: (b) => { ui.tab = b.dataset.v; render(); },
  edit: (b, g) => gameForm(g), note: (b, g) => noteForm(g),
  timer: async (b, g) => { await api('POST', `/games/${g.id}/timer`, {}); await refresh(); },
  stop: async (b) => { const g = game(state.running.find((s) => s.id === Number(b.dataset.id))?.game_id); const { saved } = await api('POST', `/sessions/${b.dataset.id}/stop`); await refresh(); if (!saved) toast('1分未満だったので記録しませんでした'); else if (g) noteForm(game(g.id)); },
  'route-add': (b, g) => routeForm(g),
  route: (b, g) => { const r = routeIn(g, Number(b.dataset.id)); if (masked(r)) toast('名前を伏せています。編集するには先に「名前を見る」を押してください'); else routeForm(g, r); },
  reveal: (b) => { ui.revealed.add(Number(b.dataset.id)); render(); },
  'route-status': async (b, g) => { const was = g.status; await api('PATCH', `/routes/${b.dataset.id}`, { status: b.dataset.v }); await refresh(); if (was !== 'complete' && game(g.id).status === 'complete') toast(`『${g.title}』コンプおめでとう！`); },
  'session-add': (b, g) => sessionForm(g),
  'session-edit': (b, g) => sessionForm(g, { id: b.dataset.id, min: b.dataset.min, route: b.dataset.routeId }),
  export: async () => { const url = URL.createObjectURL(new Blob([JSON.stringify(await api('GET', '/export'), null, 1)], { type: 'application/json' })); Object.assign(document.createElement('a'), { href: url, download: `tsumikuzushi-${today()}.json` }).click(); setTimeout(() => URL.revokeObjectURL(url), 1000); },
  import: () => $('#file').click(),
};
document.addEventListener('click', async (e) => {
  const p = ui.picking && e.target.closest('[data-pick]');
  if (p) { e.preventDefault(); const id = Number(p.dataset.pick); if (!ui.picked.delete(id)) ui.picked.add(id); p.classList.toggle('picked'); $('#picked').textContent = `${ui.picked.size}本を選択中`; return; }
  const b = e.target.closest('[data-act]'); if (!b || !state) return;
  try { await actions[b.dataset.act](b, game(location.hash.split('/')[2])); } catch (x) { toast(x.message); }
});
document.addEventListener('submit', async (e) => {
  if (!('tapsearch' in e.target.dataset)) return;
  e.preventDefault(); Object.assign(tap, { q: e.target.q.value.trim(), by: '', page: 1 }); await tapLoad(); await render();
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'a-title') editArticle({ title: e.target.value });
  if (e.target.id === 'a-body') { editArticle({ body: e.target.value }); $('#preview').innerHTML = toHtml(e.target.value); }
  if (e.target.id === 'q') { ui.q = e.target.value; $('#shelf').innerHTML = shelf(); } });
document.addEventListener('change', async (e) => {
  const t = e.target;
  try {
    if (t.id === 'rank-done') { ui.rankDone = t.checked; render(); }
    else if (t.id === 'w-spoiler') write.spoiler = t.checked;
    else if (t.id === 'w-length') write.length = t.value;
    else if (t.id === 'a-url') { await api('PUT', `/games/${write.id}/article`, { url: t.value }); await load(); toast('URLを保存しました'); }
    else if (t.id === 'size') { ui.size = t.value; ui.more = false; render(); }
    else if (t.id === 'sort') { ui.sort = t.value; $('#shelf').innerHTML = shelf(); }
    else if (t.id === 'year') { ui.year = Number(t.value); render(); }
    else if (t.dataset.setting) { await api('PATCH', '/settings', { [t.dataset.setting]: t.checked }); await load(); }
    else if ('gameStatus' in t.dataset) { await api('PATCH', `/games/${location.hash.split('/')[2]}`, { status: t.value }); await refresh(); }
    else if (t.id === 'file' && t.files[0]) {
      const data = JSON.parse(await t.files[0].text().finally(() => { t.value = ''; }));
      form('バックアップを読み込む', `<p>今の記録（${state.games.length}本）を、ファイルの内容（${data.games?.length ?? 0}本）で置き換えます。置き換える前のデータは <code>data</code> フォルダに残します。</p>`, async () => { await api('POST', '/import', data); toast('読み込みました'); }, { save: '置き換える' });
    }
  } catch (x) { toast(x instanceof SyntaxError ? 'JSONファイルとして読み取れませんでした' : x.message); }
});

try { await load(); await render(); } catch (e) { $('#view').innerHTML = `<p class="err">${esc(e.message)}</p>`; }
