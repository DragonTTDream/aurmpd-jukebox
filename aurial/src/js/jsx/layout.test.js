#!/usr/bin/env node
/*
 * UI-6 版面静态断言（spec/ui6.md §二/§三/§五 + 闸门 bin/gate-ui6.sh §四 同判据）—— 零依赖：只用 node 自带 fs。
 *     node src/js/jsx/layout.test.js
 * 末行必须 `LAYOUT-TEST passed=<N> failed=0`（闸门逐字判这一行：passed>=6 且 failed=0）。
 *
 * 覆盖：
 *   1 控件唯一化（与闸门 §四 完全同形状的正则）：PlayerControls / progress|seek / volume 各 <=1 处
 *   2 顶栏（56px）里不得出现播放控制、进度条、音量条
 *   3 三列网格逐字：grid-template-columns: 240px 1fr 300px，间距 16px
 *   4 断点逐字：min-width: 1024px（三列）与 max-width: 767px（单列 + overflow-x: hidden）
 *   5 底部粘性播放条：position: sticky + bottom: 0 + 高 64px；顶栏高 56px
 *   6 播放头是细滑块（宽 <=4px），不是 UI-4 的 25px 方块
 *   7 色板七色逐字在场
 *   8 正文字号 >=14px
 *   9 窄屏卡片顺序（spec:50）：现在播放1 → 播放队列2 → 搜索结果3 → 歌词4 → 输出5
 *  10 五张卡类名在 jsx 里都在（现在播放/歌词/队列/音源/搜索结果/输出/导航）
 *  11 卡片成为 .ui6-main 直接子元素：nowplaying.js 与 sources.js 的 render 返回数组
 *  12 六个必需 i18n 键在中英两块都在（每键出现 >=2 次）
 *  13 src/index.html 境外 CDN 外链数 = 0
 */

var fs = require('fs');
var path = require('path');

var JSX_DIR = __dirname;
var CSS = path.join(__dirname, '..', '..', 'css', 'default.css');
var I18N = path.join(__dirname, '..', 'i18n.js');
var HTML = path.join(__dirname, '..', '..', 'index.html');

var passed = 0;
var failed = 0;

function step(name, cond, detail) {
	if (cond) {
		passed++;
		console.log('  ok   ' + name + (detail ? ' (' + detail + ')' : ''));
		return true;
	}
	failed++;
	console.log('  FAIL ' + name + (detail ? ' (' + detail + ')' : ''));
	return false;
}

function read(p) {
	return fs.readFileSync(p, 'utf8');
}

/* 与闸门 §四 同判据：逐行扫 jsx（跳过 *.test.js 与注释行） */
var files = fs.readdirSync(JSX_DIR).filter(function (n) {
	return n.slice(-3) === '.js' && n.slice(-8) !== '.test.js';
}).sort();
var PAT = {
	controls: /<PlayerControls|playercontrols/i,
	progress: /className="[^"]*(progress|seek)[^"]*"/,
	volume: /className="[^"]*volume[^"]*"/
};
var hits = {controls: [], progress: [], volume: []};
files.forEach(function (name) {
	var lines = read(path.join(JSX_DIR, name)).split('\n');
	for (var i = 0; i < lines.length; i++) {
		var s = lines[i].replace(/^\s+/, '');
		if (s.slice(0, 2) === '//' || s.slice(0, 1) === '*') continue;
		Object.keys(PAT).forEach(function (k) {
			if (PAT[k].test(lines[i])) hits[k].push(name + ':' + (i + 1));
		});
	}
});
step('controls-unique-at-most-one',
	hits.controls.length <= 1 && hits.progress.length <= 1 && hits.volume.length <= 1,
	'controls=' + hits.controls.length + ' progress=' + hits.progress.length + ' volume=' + hits.volume.length);

var css = read(CSS);

/* 顶栏块：从 .ui6-topbar { 到最近的 } */
function block(name) {
	var at = css.indexOf(name);
	if (at < 0) return '';
	var end = css.indexOf('}', at);
	return css.slice(at, end < 0 ? css.length : end);
}
var topbar = block('.ui6-topbar {');
step('topbar-has-no-controls-progress-volume',
	topbar.length > 0 && !/ui6-pb-btn|ui6-progress|ui6-volume|PlayerProgress|PlayerVolume|PlayToggle/i.test(topbar),
	'len=' + topbar.length);

step('grid-template-verbatim-240-1fr-300',
	/grid-template-columns:\s*240px 1fr 300px/.test(css) && /gap:\s*16px/.test(css));

step('breakpoints-verbatim-1024-and-767',
	/min-width:\s*1024px/.test(css) && /max-width:\s*767px/.test(css) && /overflow-x:\s*hidden/.test(css));

var playbar = block('.ui6-playbar {');
step('playbar-sticky-bottom-64px',
	/position:\s*sticky/.test(playbar) && /bottom:\s*0/.test(playbar) && /height:\s*64px/.test(playbar),
	'len=' + playbar.length);
step('topbar-height-56px', /height:\s*56px/.test(topbar));
step('playhead-is-thin-slider',
	/\.ui6-pb-head\s*\{[^}]*width:\s*([1-3])px/.test(css) && !/\.ui6-pb-head[^}]*width:\s*2[0-9]px/.test(css));

var COLORS = ['#1b1f24', '#232830', '#2f3640', '#e8eaed', '#9aa4ae', '#4a9eff', '#7fd07f'];
var missing = COLORS.filter(function (c) { return css.indexOf(c) < 0; });
step('palette-seven-colors-present', missing.length === 0, missing.join(','));

var bodyRule = css.match(/(^|\n)body\s*\{[^}]*\}/);
step('body-font-size-at-least-14px',
	!!bodyRule && /font-size:\s*(1[4-9]|[2-9][0-9])px/.test(bodyRule[0]),
	bodyRule ? bodyRule[0].replace(/\s+/g, ' ').slice(0, 60) : 'no body rule');

var orderOk = /ui6-nowplaying-card\s*\{\s*order:\s*1/.test(css)
	&& /ui6-queue-card\s*\{\s*order:\s*2/.test(css)
	&& /ui6-results-card\s*\{\s*order:\s*3/.test(css)
	&& /ui6-lyric-card\s*\{\s*order:\s*4/.test(css)
	&& /ui6-output-card\s*\{\s*order:\s*5/.test(css);
step('mobile-card-order-5-cards', orderOk);

var jsxAll = files.map(function (n) { return read(path.join(JSX_DIR, n)); }).join('\n');
var CARDS = ['ui6-nowplaying-card', 'ui6-lyric-card', 'ui6-queue-card', 'ui6-sources-card',
	'ui6-results-card', 'ui6-output-card', 'ui6-nav-card'];
var noCard = CARDS.filter(function (c) { return jsxAll.indexOf(c) < 0; });
step('all-seven-cards-rendered', noCard.length === 0, noCard.join(','));
function returnsArray(src) {
	return /return\s*\(?\s*\[/.test(src);
}
var npSrc = read(path.join(JSX_DIR, 'nowplaying.js'));
var srcSrc = read(path.join(JSX_DIR, 'sources.js'));
step('main-grid-uses-array-children',
	returnsArray(npSrc) && returnsArray(srcSrc),
	'nowplaying=' + returnsArray(npSrc) + ' sources=' + returnsArray(srcSrc));

/* B2/B3 首屏排位（实测 2027-01-01：曲库浏览卡 top=836，视口 900）：
 * 曲库浏览 / 曲库搜索两张卡在 .ui6-main 的 DOM 序里排到播放队列容器之前，
 * CSS 再把中列行号钉死（卡=第 1 行、队列容器=第 2 行）；其它视图 DOM 序逐字不动，
 * 播放队列卡不许被删。 */
var appLayout = read(path.join(JSX_DIR, 'app.js'));
var mainAt = appLayout.indexOf('<div className="ui6-main">');
var mainBlock = mainAt < 0 ? '' : appLayout.slice(mainAt, mainAt + 900);
var extraFirstAt = mainBlock.indexOf('{extraFirst ? extra : null}');
var panelAt = mainBlock.indexOf('<div className="ui6-panel"');
var queueAt = mainBlock.indexOf('{queue}');
step('browse-libsearch-extra-comes-before-queue-panel-in-dom',
	mainAt >= 0 && extraFirstAt >= 0 && panelAt >= 0 && extraFirstAt < panelAt &&
	/var extraFirst = \(view === 'browse' \|\| view === 'libsearch'\);/.test(appLayout),
	'extraFirstAt=' + extraFirstAt + ' panelAt=' + panelAt);
step('browse-libsearch-css-card-row1-panel-row2',
	/\.ui6-app\[data-view="browse"\] \.ui6-browse-card[\s\S]{0,120}?grid-row:\s*1/.test(css) &&
	/\.ui6-app\[data-view="libsearch"\] \.ui6-libsearch-card[\s\S]{0,120}?grid-row:\s*1/.test(css) &&
	/\.ui6-app\[data-view="browse"\] \.ui6-panel[\s\S]{0,120}?grid-row:\s*2/.test(css) &&
	/\.ui6-app\[data-view="libsearch"\] \.ui6-panel[\s\S]{0,120}?grid-row:\s*2/.test(css),
	'css rows missing');
step('queue-card-stays-inside-panel-container',
	panelAt >= 0 && queueAt > panelAt &&
	/ui6-queue-card/.test(read(path.join(JSX_DIR, 'queue.js'))),
	'queueAt=' + queueAt + ' panelAt=' + panelAt);
step('other-views-keep-original-main-child-order',
	/\{view === 'settings' \? sourcesManage : null\}\s*\{extraFirst \? null : extra\}/.test(mainBlock) &&
	mainBlock.indexOf('{navCard}') < mainBlock.indexOf("{extraFirst ? null : extra}") &&
	(mainBlock.match(/\{extra/g) || []).length === 2,
	'extra slots=' + (mainBlock.match(/\{extra/g) || []).length);

/* ---------- NAV-TRIM (2027-01-01, the user asked to drop the charts / artists nav items) ----------
 * New list, verbatim, 8 ids: the old list minus charts and artists, every other id in the same
 * relative order. Three new assertions: the array literal compared word for word, the item count
 * is 8 with neither removed id present, and charts/artists appear zero times in app.js code lines
 * (comment lines skipped) while the online-card branch answers 'online' only. */
/* 2.0.0: user asked to remove the legacy 'online' (Selection) view; 7 ids remain. */
var NAV_TRIM_EXPECT = ['search', 'local', 'browse', 'libsearch', 'playlists', 'queue', 'favorites'];
var navLitAt = appLayout.indexOf('const NAV_ITEMS = [');
var navLitEnd = navLitAt < 0 ? -1 : appLayout.indexOf('];', navLitAt);
var navLit = (navLitAt < 0 || navLitEnd < 0) ? '' : appLayout.slice(navLitAt, navLitEnd + 2);
var navIds = (navLit.match(/'[^']+'/g) || []).map(function (s) { return s.slice(1, -1); });
step('nav-items-list-is-exactly-the-seven-approved-ids',
	navIds.join(',') === NAV_TRIM_EXPECT.join(','),
	'ids=' + navIds.join(','));
step('nav-items-count-is-seven-and-charts-artists-online-are-gone',
	navIds.length === 7 && navIds.indexOf('online') < 0 && navIds.indexOf('charts') < 0 && navIds.indexOf('artists') < 0,
	'count=' + navIds.length);
var appCodeLines = appLayout.split('\n').filter(function (s) {
	var t = s.replace(/^\s+/, '');
	return !(t.slice(0, 2) === '//' || t.slice(0, 1) === '*' || t.slice(0, 2) === '/*');
});
var navGoneHits = appCodeLines.filter(function (s) { return /charts|artists/.test(s); });
step('charts-artists-online-zero-in-app-code',
	navGoneHits.length === 0 &&
	!/view === 'online'/.test(appLayout) && !/ui6-online-card/.test(appLayout),
	'codeHits=' + navGoneHits.length);

var i18n = read(I18N);
var KEYS = ['panel.sources', 'panel.nowplaying', 'panel.queue', 'panel.results', 'panel.output', 'nav.menu'];
var thinKeys = KEYS.filter(function (k) {
	var n = (i18n.match(new RegExp("'" + k.replace('.', '\\.') + "'", 'g')) || []).length;
	return n < 2;
});
step('required-i18n-keys-in-both-dicts', thinKeys.length === 0, thinKeys.join(','));

var html = read(HTML);
var ext = (html.match(/https?:\/\/(unpkg|cdn|fonts\.google|ajax\.google|jsdelivr|cdnjs)/g) || []).length;
step('index-html-external-refs-zero', ext === 0, 'ext=' + ext);

/* ---------- UI-6c 新增断言（spec/ui6c.md §一 C1/C2/C3、§三） ---------- */
/* C1+C2 尾巴：闸门 §copy 的九条禁词在界面源码（非 test，含 i18n.js）必须逐词 0 命中 */
var copyCorpus = files.map(function (n) { return read(path.join(JSX_DIR, n)); }).join('\n') + '\n' + i18n;
/* 禁词逐字串在本文件里**逐字拆开**存放（闸门 copy 段连 test 文件一起数，
*  字面量出现即红）⇒ 运行时 join(' ') 拼出，源码任何一行都不出现整条短语。 */
var BANNED = [
	['minimal', 'loop'], ['Drag', 'the', 'bar', 'to', 'seek'], ['Requests', 'go', 'to', 'the', 'source'],
	['Current', 'track', 'is', 'highlighted'], ['Cover', '220'], ['passed', 'through', 'as', 'musicInfo'],
	['From', 'the', 'UI'], ['no', 'server', 'side'], ['same-origin', 'relay']
].map(function (words) { return words.join(' '); });
var bannedHits = BANNED.filter(function (w) { return copyCorpus.indexOf(w) >= 0; });
step('copy-nine-banned-phrases-zero', bannedHits.length === 0, bannedHits.join('|'));

/* 取 i18n 某键的全部值（中英两块各一条），只取值、不连键名一起比 */
function dictVals(key) {
	var re = new RegExp("'" + key.replace(/\./g, '\\.') + "':\\s*'([^']*)'", 'g');
	var out = [], m;
	while ((m = re.exec(i18n)) !== null) out.push(m[1]);
	return out;
}

/* C2：状态区两条自述并成一行（app.js 里 .ui6-out-soft 行 == 1），四条新值都不得含实现词 */
var appSrc = read(path.join(JSX_DIR, 'app.js'));
var softRows = (appSrc.match(/className="ui6-out-row ui6-out-soft"/g) || []).length;
var noteVals = dictVals('panel.output.sourcesNote').concat(dictVals('panel.output.relayNote'));
var JARGON = /server|browser|relay|同源|转发|服务端|浏览器|鉴权/i;
var dirtyNotes = noteVals.filter(function (v) { return JARGON.test(v); });
step('output-status-notes-merged-to-one-row',
	softRows === 1 && noteVals.length === 4 && dirtyNotes.length === 0,
	'softRows=' + softRows + ' notes=' + noteVals.length + ' dirty=' + dirtyNotes.join('|'));

/* C3：搜索结果「卡头文案」与「卡内空状态文案」逐字不得相同（中英两块都比） */
var headVals = dictVals('panel.resultsEmpty');
var hintVals = dictVals('panel.resultsHint');
var sameAt = [];
for (var vi = 0; vi < Math.min(headVals.length, hintVals.length); vi++) {
	if (headVals[vi] === hintVals[vi]) sameAt.push('dict#' + vi);
}
step('results-head-not-verbatim-empty-state',
	headVals.length === 2 && hintVals.length === 2 && sameAt.length === 0,
	'head=' + headVals.length + ' hint=' + hintVals.length + ' same=' + sameAt.join('|'));

/* ---------- 汇总 ---------- */
console.log('LAYOUT-TEST passed=' + passed + ' failed=' + failed);
if (failed > 0) process.exit(1);
