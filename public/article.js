// 感想メモから記事を作るための文章処理。画面に依存しないので node からもテストできる
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const LENGTH = { short: '800〜1200字', normal: '1500〜2500字', long: '3000〜4500字' };

// AIに渡す依頼文。しゃべった内容だけを材料にし、話していない感想を足させない
export function buildPrompt(g, memos, { spoiler = false, length = 'normal' } = {}) {
  const routes = g.routes.filter((r) => spoiler || !r.spoiler);
  const label = (id) => { const r = g.routes.find((x) => x.id === id); return !r ? '' : !spoiler && r.spoiler ? '（ネタバレになるルートの話）' : `（${r.name}ルートの話）`; };
  const facts = [['作品名', g.title], ['ブランド', g.brand], ['発売日', g.released], ['点数', g.score === null ? '' : `${g.score}点（100点満点）`], ['一言', g.comment],
    ['プレイ時間', g.total_seconds >= 3600 ? `約${Math.round(g.total_seconds / 3600)}時間` : ''], ['状態', g.status === 'complete' ? 'コンプ済み' : 'まだコンプしていない'],
    ['ルート名・キャラ名', routes.map((r) => r.name).join('、')]].filter(([, v]) => v);
  const talk = [...(g.review ? [{ body: g.review }] : []), ...g.routes.filter((r) => r.review).map((r) => ({ route_id: r.id, body: r.review })), ...memos];
  return `ノベルゲームの感想を、note に載せる記事にまとめてください。
下の「しゃべった感想」は、私が思いつくまま話したものを音声入力で文字にしたものです。

# 守ってほしいこと
- 私が話した内容だけを材料にする。話していない感想、評価、あらすじ、作品の情報を足さない
- 私の言葉づかいと熱量を残す。きれいすぎる宣伝文や、よくあるまとめの決まり文句にしない
- 「えーと」などの言いよどみと重複は消し、話が前後しているところは読みやすい順に並べ直す
- 音声入力の聞き間違いは、作品情報の名前を手がかりに直す。自信がないところは直さず、記事のあとに「確認してほしいところ」として挙げる
- ${spoiler ? '結末や真相に触れてよい。記事の最初に、ネタバレがあることを書く' : '結末、真相、終盤の展開などのネタバレは書かない。話の中にあっても、ぼかすか省く'}
- 性的な場面は具体的に描写しない
- 長さは${LENGTH[length] ?? LENGTH.normal}が目安。材料が少なければ、水増しせず短くする

# 出力の形
- 1行目は「# 」に続けて題名
- 本文の見出しは「## 」、小見出しは「### 」。太字、箇条書き、引用は使ってよい。表は使わない
- 記事だけをMarkdownで書き、前置きは書かない。「確認してほしいところ」がある場合は、最後に「---確認---」という行を置いてから書く

# 作品情報
${facts.map(([k, v]) => `- ${k}：${v}`).join('\n')}

# しゃべった感想
${talk.map((m) => `${label(m.route_id)}${m.body.trim()}`).join('\n\n')}
`;
}

// 返ってきた文章を、題名・本文・確認事項に分ける
export function parseArticle(text) {
  let t = text.replace(/\r\n?/g, '\n').trim();
  t = t.match(/^```\w*\n([\s\S]*?)\n```$/)?.[1].trim() ?? t;
  const [main, ...rest] = t.split(/^-{2,}\s*確認\s*-{2,}\s*$/m);
  const m = main.trim().match(/^#\s+(.+)\n?/);
  return { title: m ? m[1].trim() : '', body: (m ? main.trim().slice(m[0].length) : main).trim(), check: rest.join('\n').trim() };
}

const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
// noteで使える書式だけをHTMLにする（見出し・太字・箇条書き・引用・区切り線・リンク）
export function toHtml(md) {
  const out = []; let block = null;
  const flush = () => {
    if (!block) return;
    const { tag, lines } = block; block = null;
    if (tag === 'p') out.push(`<p>${lines.map(inline).join('<br>')}</p>`);
    else if (tag === 'blockquote') out.push(`<blockquote><p>${lines.map(inline).join('<br>')}</p></blockquote>`);
    else out.push(`<${tag}>${lines.map((l) => `<li>${inline(l)}</li>`).join('')}</${tag}>`);
  };
  const add = (tag, line) => { if (block?.tag !== tag) { flush(); block = { tag, lines: [] }; } block.lines.push(line); };
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim(); let m;
    if (!line) flush();
    else if (/^(-{3,}|\*{3,})$/.test(line)) { flush(); out.push('<hr>'); }
    else if ((m = line.match(/^(#{1,6})\s+(.+)$/))) { flush(); const h = m[1].length > 2 ? 'h3' : 'h2'; out.push(`<${h}>${inline(m[2])}</${h}>`); }
    else if ((m = line.match(/^[-*・]\s*(?!\*)(.+)$/)) && !line.startsWith('**')) add('ul', m[1]);
    else if ((m = line.match(/^\d+[.)]\s+(.+)$/))) add('ol', m[1]);
    else if ((m = line.match(/^>\s?(.*)$/))) add('blockquote', m[1]);
    else add('p', line);
  }
  flush();
  return out.join('\n');
}
