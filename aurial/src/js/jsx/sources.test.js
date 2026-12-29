#!/usr/bin/env node
/*
 * sources.js 构造绑定完整性 + G6 新增输入处理的单测（spec/g6.md §二.1、§二.2）—— 零依赖：只用 node 自带 fs。
 *     node src/js/jsx/sources.test.js
 * 末行必须 `SOURCES-TEST passed=<N> failed=0`（闸门 bin/gate-g6.sh 逐字判这一行：passed>=6 且 failed=0）。
 *
 * 为什么需要这一支（G6 根因）：构造函数第 163 行 `this.onOnlineUrlInput = this.onOnlineUrlInput.bind(this);`
 * 的目标在 class 顶层不存在 ⇒ `new Sources` 立刻抛 "Cannot read property 'bind' of undefined"
 * ⇒ preact 挂载失败 ⇒ 整页全白。构建与既有单测都测不到这一类缺陷（构造函数根本没被跑过），
 * 所以这里把它做成**静态断言**，运行期由 work/diag/domstub.js 的挂载冒烟补第二层。
 *
 * 覆盖：
 *   1 每条 `this.X = this.X.bind(this)` 的 X 在 class 顶层有定义（与闸门 §五第 5 段同形状的正则）
 *   2 绑定条数 >= 23（本文件构造函数区的基线条数，掉条即红）/ 3 前 13 条绑定顺序逐字不动
 *   4 onOnlineUrlInput 在 class 顶层有定义（tab 缩进，class 级）
 *   5 定义形状逐字：只 this.setState({onlineUrl: e.target.value})
 *   6 新增处理体内不含网络调用与浏览器本地存储（fetch / XMLHttpRequest / relayWrappedUrl /
 *     localStorage / sessionStorage / axios / setTimeout / Promise 全零）
 *   7 渲染处在线 URL 输入框绑到该方法，且没有第二条写 onlineUrl 的闭包（写 state 只有一个入口）
 *   8 该输入框 placeholder 走 i18n 键 t('sources.onlineUrl.placeholder')，不是硬编码文案
 *   9 i18n 键 sources.onlineUrl.placeholder 在 en 与 zh 两块都在（spec §三：中英两份都要有键）
 *  10 en 与 zh 键集合完全一致（不多不少）
 *  11 本文件浏览器本地存储读写点数与修复前逐字相等（localStorage 7 处、sessionStorage 0 处）
 *  12 本文件 fetch 调用点数与修复前逐字相等（4 处），且酷我请求 URL 一律经 relayWrappedUrl 包装
 *  13 wapi / kuwo.cn 只出现在注释行（组件里不得直连平台端点，端点常量只在 kw.js）
 *  14 src/index.html 境外 CDN 外链数 = 0
 */

var fs = require('fs');
var path = require('path');

var SRC = path.join(__dirname, 'sources.js');
var I18N = path.join(__dirname, '..', 'i18n.js');
var HTML = path.join(__dirname, '..', '..', 'index.html');

var passed = 0;
var failed = 0;

function step(name, cond, detail) {
	if (cond) {
		passed++;
		console.log('ok ' + name);
	} else {
		failed++;
		console.log('FAIL ' + name + (detail ? ': ' + detail : ''));
	}
}

var src = fs.readFileSync(SRC, 'utf8');
var lines = src.split('\n');

/* ---------- class 顶层定义集合（与闸门 §五第 5 段的正则逐字同形状） ---------- */
var tops = {};
for (var i = 0; i < lines.length; i++) {
	var m1 = /^\t([A-Za-z_$][\w$]*)\s*\(/.exec(lines[i]);
	var m2 = /^\t([A-Za-z_$][\w$]*)\s*=\s*\(?\s*(function|\()/.exec(lines[i]);
	if (m1) tops[m1[1]] = i + 1;
	if (m2) tops[m2[1]] = i + 1;
}

/* 构造函数里的绑定行（tab 两级缩进） */
var binds = [];
for (var j = 0; j < lines.length; j++) {
	var mb = /^\t\tthis\.([A-Za-z_$][\w$]*)\s*=\s*this\.\1\.bind\(this\)\s*;/.exec(lines[j]);
	if (mb) binds.push({line: j + 1, name: mb[1]});
}

/* 1. 每条绑定的目标必须在 class 顶层有定义（G6 白屏根因的直接静态闸） */
var missing = [];
for (var k = 0; k < binds.length; k++) {
	if (!Object.prototype.hasOwnProperty.call(tops, binds[k].name)) {
		missing.push(binds[k].name + '@' + binds[k].line);
	}
}
step('bind-targets-all-defined-at-class-top', binds.length > 0 && missing.length === 0,
	'missing=' + JSON.stringify(missing.slice(0, 10)));

/* 2. 绑定条数基线（掉条 = 有人删了绑定却没删引用） */
step('bind-lines-count-baseline', binds.length >= 23, 'count=' + binds.length);

/* 3. 前 13 条绑定顺序逐字不动（spec §二.1「顺序不动」） */
var EXPECT_ORDER = ['onOnlineUrlInput', 'importOnline', 'onFilePicked', 'onPlaySongInput',
	'onPlaySourceSelect', 'onPlayQualitySelect', 'playOnline', 'toggleEnabled', 'removeRecord',
	'testRecord', 'toggleRelay', 'setHomepage', 'setHeadersJson'];
var gotOrder = binds.slice(0, EXPECT_ORDER.length).map(function (b) { return b.name; });
step('bind-order-first13-verbatim', gotOrder.join(',') === EXPECT_ORDER.join(','),
	'got=' + gotOrder.join(','));

/* 4. G6 修根因：onOnlineUrlInput 在 class 顶层有定义 */
step('onOnlineUrlInput-defined-at-class-top',
	Object.prototype.hasOwnProperty.call(tops, 'onOnlineUrlInput'),
	'tops=' + JSON.stringify(tops.onOnlineUrlInput || null));

/* 5. 定义形状逐字（与 onPlaySongInput 同类：只写 state） */
var handlerLine = null;
for (var h = 0; h < lines.length; h++) {
	if (/^\tonOnlineUrlInput\s*\(\s*e\s*\)\s*\{/.test(lines[h])) { handlerLine = lines[h]; break; }
}
var SHAPE = '\tonOnlineUrlInput(e) { this.setState({onlineUrl: e.target.value}); }';
step('onOnlineUrlInput-shape-only-state-write', handlerLine === SHAPE,
	'got=' + JSON.stringify(handlerLine));

/* 6. 新增处理体内零网络、零浏览器本地存储、零副作用计时器 */
var FORBIDDEN = ['fetch', 'XMLHttpRequest', 'relayWrappedUrl', 'localStorage', 'sessionStorage',
	'axios', 'navigator.sendBeacon', 'setTimeout', 'setInterval', 'Promise', 'kuwoFetchJson',
	'importOnline', 'hostRequest'];
var hits = [];
if (handlerLine) {
	for (var f = 0; f < FORBIDDEN.length; f++) {
		if (handlerLine.indexOf(FORBIDDEN[f]) >= 0) hits.push(FORBIDDEN[f]);
	}
}
step('onOnlineUrlInput-body-free-of-network-and-storage', handlerLine !== null && hits.length === 0,
	'hits=' + JSON.stringify(hits));

/* 7. 渲染处：在线 URL 输入框绑到该方法；写 onlineUrl 的闭包必须只剩方法里那一处 */
var onlineInputCount = (src.match(/className="lx-online-input"/g) || []).length;
var boundToMethod = (src.match(/className="lx-online-input"[\s\S]{0,400}?onInput=\{this\.onOnlineUrlInput\}/) || []).length;
var inlineOnlineWrites = (src.match(/self\.setState\(\{\s*onlineUrl/g) || []).length;
step('render-online-input-bound-to-method-no-inline-closure',
	onlineInputCount === 1 && boundToMethod === 1 && inlineOnlineWrites === 0,
	'inputs=' + onlineInputCount + ' bound=' + boundToMethod + ' inlineWrites=' + inlineOnlineWrites);

/* 8. placeholder 走 i18n 键，不硬编码文案（该输入框所在那一行自查） */
var onlineLine = '';
for (var q = 0; q < lines.length; q++) {
	if (lines[q].indexOf('lx-online-input') >= 0) { onlineLine = lines[q]; break; }
}
step('render-placeholder-via-i18n-key',
	/placeholder=\{t\('sources\.onlineUrl\.placeholder'\)\}/.test(onlineLine),
	'line=' + onlineLine.trim());

/* ---------- i18n：中英两份都要有键（spec §三） ---------- */
var i18n = fs.readFileSync(I18N, 'utf8');

function block(name) {
	var a = i18n.indexOf('const ' + name + ' = {');
	if (a < 0) return null;
	var b = i18n.indexOf('\n};', a);
	if (b < 0) return null;
	return i18n.slice(a, b);
}

function keysOf(text) {
	var out = {};
	if (!text) return out;
	var re = /^\s*'([^']+)'\s*:/gm;
	var mm;
	while ((mm = re.exec(text))) out[mm[1]] = 1;
	return out;
}

var enBlock = block('en');
var zhBlock = block('zhCN');
var enKeys = keysOf(enBlock);
var zhKeys = keysOf(zhBlock);
var NEWKEY = 'sources.onlineUrl.placeholder';

step('i18n-key-present-in-both-en-and-zh',
	Object.prototype.hasOwnProperty.call(enKeys, NEWKEY) &&
	Object.prototype.hasOwnProperty.call(zhKeys, NEWKEY),
	'en=' + Object.prototype.hasOwnProperty.call(enKeys, NEWKEY) +
	' zh=' + Object.prototype.hasOwnProperty.call(zhKeys, NEWKEY));

var onlyEn = [], onlyZh = [];
for (var ek in enKeys) if (!Object.prototype.hasOwnProperty.call(zhKeys, ek)) onlyEn.push(ek);
for (var zk in zhKeys) if (!Object.prototype.hasOwnProperty.call(enKeys, zk)) onlyZh.push(zk);
step('i18n-key-parity-en-zh', onlyEn.length === 0 && onlyZh.length === 0 &&
	Object.keys(enKeys).length > 0,
	'onlyEn=' + JSON.stringify(onlyEn.slice(0, 6)) + ' onlyZh=' + JSON.stringify(onlyZh.slice(0, 6)));

/* ---------- 基线守卫：本批不得新增网络调用点 / 本地存储读写点 ---------- */
var storageSites = (src.match(/(localStorage|sessionStorage)\.(getItem|setItem|removeItem|clear)/g) || []).length;
var sessionStorageSites = (src.match(/sessionStorage\.(getItem|setItem|removeItem|clear)/g) || []).length;
step('storage-call-sites-unchanged-7-and-no-sessionStorage',
	storageSites === 7 && sessionStorageSites === 0,
	'storage=' + storageSites + ' session=' + sessionStorageSites);

var fetchSites = (src.match(/fetch\(/g) || []).length;
var relayWrap = src.indexOf("relayWrappedUrl(String(target || ''), relayBase(), this.kuwoHeadersB64())");
step('fetch-call-sites-unchanged-4-and-kuwo-path-relay-wrapped',
	fetchSites === 4 && relayWrap >= 0,
	'fetch=' + fetchSites + ' relayWrappedAt=' + relayWrap);

/* 13. 平台端点字面量只许待在注释里（直连 wapi 必被 CORS 挡 ⇒ 一律经代流，端点常量只在 kw.js） */
var endpointHits = [];
for (var e2 = 0; e2 < lines.length; e2++) {
	var l = lines[e2];
	if (l.indexOf('wapi') >= 0 || l.indexOf('kuwo.cn') >= 0) {
		if (!/^\s*(\*|\/\/|\/\*)/.test(l)) endpointHits.push((e2 + 1) + ': ' + l.trim().slice(0, 60));
	}
}
step('no-direct-platform-endpoint-outside-comments', endpointHits.length === 0,
	'hits=' + JSON.stringify(endpointHits.slice(0, 5)));

/* 14. index.html 境外 CDN 外链数 = 0（闸门 §五第 3 段的同源检查） */
var html = fs.readFileSync(HTML, 'utf8');
var ext = (html.match(/https?:\/\/(unpkg|cdn|fonts\.google|ajax\.google|jsdelivr|cdnjs)/g) || []).length;
step('index-html-external-refs-zero', ext === 0, 'ext=' + ext);

/* ---------- 汇总 ---------- */
console.log('SOURCES-TEST passed=' + passed + ' failed=' + failed);
if (failed > 0) process.exit(1);
