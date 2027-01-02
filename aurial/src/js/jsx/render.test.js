#!/usr/bin/env node
/*
 * C-10 渲染计数测（低占用 / 每 tick 白渲染）——离线，node 直跑，不碰构建：
 *     node aurial/src/js/jsx/render.test.js
 * 末行必须 `RENDER-TEST passed=<N> failed=0`；failed>0 时 exit 1。
 *
 * 测什么（spec：WS 每秒推一条 state，mpdws 对每条消息逐个调用全部订阅者）：
 *   在 jsdom 里挂载 Player（顶栏）+ PlaybackBar（底栏，内含 PlayerProgress /
 *   PlayerPlayToggleButton / PlayerStopButton / PlayerNextButton / PlayerPriorButton），
 *   然后连投 10 条**内容完全相同**的 state 广播（外加 mpdvolume / mpdconfig /
 *   mpdoutputs / mpdpowerState 四种同名事件各 10 条），统计每个组件的 setState 次数。
 *   判据：相同内容重复投递 ⇒ 除首次外，每个已加守卫的组件 setState 次数 <= 2
 *         （允许 1-2 次派生更新）；内容真变化时（音量 10->20、播放态 2->1、
 *         队列 3->0、elapsed 变化）状态必须更新——守卫不许把真变化吃掉。
 *
 * 怎么数：挂载前把 Player / PlaybackBar / PlayerPlayToggleButton / PlayerStopButton /
 *   PlayerNextButton / PlayerPriorButton 的 prototype.setState 换成计数壳（跑完恢复原型并断言恢复）；
 *   没被 export 的 PlayerProgress 从事件总线的订阅者表里取实例、逐实例计数。
 *
 * 桩：../mpdws（socket 假对象 + sendCommand 记录）、./app（Messages）、node-fetch（/api/*）、
 *   localStorage（内存）、语言键走 i18n 现成的 en。
 * 源码怎么进 node：仓库自带的 babel-core 6 + webpack.dist 同款插件/预设（transform-react-jsx pragma h
 *   / es2015 / stage-0）挂到 require.extensions['.js']，只编译 aurial/src/js 下的文件。
 * 依赖 jsdom：仓库内没有 ⇒ 依次试 aurial/node_modules/jsdom、$RENDER_TEST_JSDOM、hermes 目录；
 *   都没有就打印一行说明并 exit 1（本轮不许装包，见交付说明）。
 *
 * 量改前/改后：RENDER_MODE=measure 只量不判（末行 RENDER-MEASURE ...），
 *   RENDER_TEST_PLAYER=<绝对路径> 可让 harness 去载一份别的 player.js。
 */

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');


var JSX_DIR = __dirname;                       // .../aurial/src/js/jsx
var SRC_JS = path.resolve(JSX_DIR, '..');      // .../aurial/src/js
var AURIAL = path.resolve(SRC_JS, '..');       // .../aurial
var NM = path.join(AURIAL, 'node_modules');
var MEASURE = process.env.RENDER_MODE === 'measure';

var passed = 0;
var failed = 0;
var info = [];

function out(s) { process.stdout.write(s + '\n'); }

function step(name, cond, detail) {
	if (cond) { passed++; out('ok ' + name); return true; }
	failed++;
	out('FAIL ' + name + (detail ? ': ' + detail : ''));
	return false;
}
function note(s) { info.push(s); out('INFO ' + s); }

function nmResolve(name) {
	return require.resolve(name, { paths: [NM, JSX_DIR] });
}

/* ---------------- jsdom ---------------- */
function findJsdom() {
	var cands = [];
	if (process.env.RENDER_TEST_JSDOM) cands.push(process.env.RENDER_TEST_JSDOM);
	cands.push(path.join(NM, 'jsdom'));
	cands.push('/home/loong/.hermes/hermes-agent/node_modules/jsdom');
	for (var i = 0; i < cands.length; i++) {
		if (cands[i] && fs.existsSync(path.join(cands[i], 'package.json'))) return cands[i];
	}
	return null;
}

function makeStorage() {
	var mem = {};
	return {
		getItem: function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null; },
		setItem: function (k, v) { mem[k] = String(v); },
		removeItem: function (k) { delete mem[k]; },
		clear: function () { mem = {}; }
	};
}

var jsdomDir = findJsdom();
if (!jsdomDir) {
	console.log('jsdom 不可用（找遍 aurial/node_modules/jsdom、$RENDER_TEST_JSDOM、hermes 目录）');
	console.log('  装法：cd aurial && npm i -v -D jsdom（本轮禁止装包，故此处直接判失败）');
	console.log('RENDER-TEST passed=0 failed=1');
	process.exit(1);
}

var dom = new (require(jsdomDir).JSDOM)(
	'<!doctype html><html><body><div id="root"></div></body></html>',
	{ url: 'http://127.0.0.1:23001/', pretendToBeVisual: true }
);
var w = dom.window;
global.window = w;
global.document = w.document;
global.navigator = w.navigator;
global.self = w;
global.location = w.location;
global.localStorage = makeStorage();
[
	'Element', 'HTMLElement', 'SVGElement', 'Node', 'Event', 'CustomEvent', 'KeyboardEvent',
	'MouseEvent', 'PointerEvent', 'Touch', 'Text', 'Comment', 'DocumentFragment', 'EventTarget',
	'XMLHttpRequest', 'Image', 'Audio', 'MutationObserver', 'getComputedStyle',
	'requestAnimationFrame', 'cancelAnimationFrame'
].forEach(function (k) { if (typeof w[k] !== 'undefined') global[k] = w[k]; });

/* ---------------- 桩：mpdws / app / node-fetch ---------------- */
var sent = [];
function makeSocket() {
	var subs = {};
	return {
		readyState: 1,
		addEventListener: function (n, f) { (subs[n] || (subs[n] = [])).push(f); },
		removeEventListener: function (n, f) {
			var a = subs[n] || []; var i = a.indexOf(f); if (i >= 0) a.splice(i, 1);
		},
		send: function (m) { sent.push(String(m)); },
		emit: function (n, ev) { (subs[n] || []).slice().forEach(function (f) { f(ev); }); },
		count: function (n) { return (subs[n] || []).length; }
	};
}
var fakeSocket = makeSocket();
var fetchCalls = [];
var queuePayload = [];
/* B8/B6（2027-01-01）新增：按 "URL 方法" 键给特定端点定制应答；
   没有登记的端点保持原应答（{ok:1} / queuePayload），所以既有断言不受影响。 */
var stubPayloads = {};
var stubText = '';
function fakeFetch(url, opts) {
	fetchCalls.push({
		url: String(url), method: (opts && opts.method) || 'GET',
		rawBody: (opts && opts.body) ? String(opts.body) : null
	});
	var keyed = String(url).split('?')[0] + ' ' + ((opts && opts.method) || 'GET');
	if (stubPayloads[keyed]) {
		return Promise.resolve({
			ok: true, status: 200,
			json: function () { return Promise.resolve(stubPayloads[keyed]); },
			text: function () { return Promise.resolve(stubText); }
		});
	}
	return Promise.resolve({
		ok: true, status: 200,
		json: function () { return Promise.resolve(url === '/api/queue' ? queuePayload : { ok: 1 }); }
	});
}
function stubModule(absPath, exportsObj) {
	require.cache[absPath] = {
		id: absPath, filename: absPath, encoding: 'utf8',
		loaded: true, exports: exportsObj, parent: null, children: [], paths: []
	};
}
/* Prompt（common.js componentDidMount 调 $('#id').modal(...)）⇒ 最小 jQuery 桩：
   设置页整树挂载会渲染 <Prompt/>，没有 $ 就当场抛。桩只记录调用，不实现 modal 行为。 */
var modalCalls = [];
global.$ = global.jQuery = function () {
	return { modal: function (opt) { modalCalls.push(opt); return this; } };
};
var MPDWS_PATH = path.join(SRC_JS, 'mpdws.js');
var APP_PATH = path.join(JSX_DIR, 'app.js');
var NODEFETCH_PATH = nmResolve('node-fetch');
stubModule(MPDWS_PATH, { socket: fakeSocket, sendCommand: function (c) { sent.push(String(c)); } });
var messages = [];
stubModule(APP_PATH, { Messages: { message: function (text) { messages.push(String(text)); } } });
stubModule(NODEFETCH_PATH, fakeFetch);
/* 各 *Store.js（settingsStore/capabilityStore/bookmarkStore/localLyricStore）用的是全局 fetch
   （带 typeof 守卫，照 settingsStore.js 的形状）⇒ 全局也换成同一个桩：设置页挂载时的取数
   才落得进 fetchCalls，也不会真去连网络。 */
global.fetch = fakeFetch;

/* ---------------- require 钩子：仓库自带 babel6 编译 src/js 下的 jsx 源码 ---------------- */
var babel = require(nmResolve('babel-core'));
var PRESETS = [nmResolve('babel-preset-es2015'), nmResolve('babel-preset-stage-0')];
var PLUGINS = [[nmResolve('babel-plugin-transform-react-jsx'), { pragma: 'h' }]];
var jsExt = require.extensions['.js'];
var compiled = 0;
// 编译范围：aurial/src/js 下的源码 + 通过 RENDER_TEST_PLAYER 指进来的那份 player.js（改前对拍用）
var COMPILE_ROOTS = [SRC_JS, PLAYER_PATH];
require.extensions['.js'] = function (module, filename) {
	var inScope = filename.indexOf('node_modules') < 0 && COMPILE_ROOTS.some(function (root) {
		return filename.indexOf(root) === 0;
	});
	if (!inScope) return jsExt(module, filename);
	var out = babel.transform(fs.readFileSync(filename, 'utf8'), {
		filename: filename, babelrc: false, presets: PRESETS, plugins: PLUGINS,
		sourceType: 'module'
	}).code;
	compiled++;
	module._compile(out, filename);
};

/* ---------------- 载入被测组件 ---------------- */
var PLAYER_PATH = process.env.RENDER_TEST_PLAYER
	? path.resolve(process.env.RENDER_TEST_PLAYER)
	: path.join(JSX_DIR, 'player.js');
var preact = require(nmResolve('preact'));
var h = preact.h, render = preact.render;
var Events = require(path.join(SRC_JS, 'events.js')).default;
var playerMod = require(PLAYER_PATH);
var Player = playerMod.default;
var PlaybackBar = playerMod.PlaybackBar;
var Settings = require(path.join(JSX_DIR, 'settings.js')).default;   // B1/B4 设置页
// B2 曲库浏览 + B3 服务端搜索（2027-01-01）：两张主列卡片，各挂各的容器
var LibraryBrowse = require(path.join(JSX_DIR, 'libbrowse.js')).default;
var LibrarySearch = require(path.join(JSX_DIR, 'libsearch.js')).default;
// 断言里的文案一律跟"当前生效语言"比，不写死 en：i18n 的语言在模块加载时按
// localStorage → navigator.language 定，宿主 locale 是中文时这里就是 zh-CN
var i18nT = require(path.join(SRC_JS, 'i18n.js')).t;
var PROTO_CLASSES = {
	Player: Player,
	PlaybackBar: PlaybackBar,
	PlayerPlayToggleButton: playerMod.PlayerPlayToggleButton,
	PlayerStopButton: playerMod.PlayerStopButton,
	PlayerNextButton: playerMod.PlayerNextButton,
	PlayerPriorButton: playerMod.PlayerPriorButton
};

/* ---------------- setState 计数壳（原型级） ---------------- */
var counts = {};
var protoWrap = {};
function bump(label) { counts[label] = (counts[label] || 0) + 1; }
Object.keys(PROTO_CLASSES).forEach(function (label) {
	var C = PROTO_CLASSES[label];
	if (!C || !C.prototype.setState) { step('prototype-present-' + label, false, 'no setState on prototype'); return; }
	var orig = C.prototype.setState;
	protoWrap[label] = { ctor: C, orig: orig };
	C.prototype.setState = function (next, cb) { bump(label); return orig.call(this, next, cb); };
});
// PlayerProgress 没有被 export ⇒ 逐实例计数（实例从事件总线订阅者表里取）
var instanceWrapped = 0;

/* 被测源码里每收一条广播都 console.log ⇒ 挂完载就把 console 收进桶，判定输出走 stdout */
var consoleBucket = [];
function installConsoleSink() {
	['log', 'info', 'warn', 'error'].forEach(function (k) {
		consoleBucket.fn = consoleBucket.fn || console[k];
		console[k] = function () {
			if (arguments.length && typeof arguments[0] === 'string') consoleBucket.push(arguments[0]);
		};
	});
}
function restoreConsole() {
	if (consoleBucket.fn) console.log = consoleBucket.fn;
}
function wsLogCount() {
	var n = 0;
	for (var i = 0; i < consoleBucket.length; i++) {
		if (typeof consoleBucket[i] === 'string' && consoleBucket[i].indexOf('ws:Received') === 0) n++;
	}
	return n;
}

/* ---------------- 挂载 ---------------- */
installConsoleSink();
var events = new Events();
var subsonic = { getStreamUrl: function (t) { return 'file://' + (t && t.url); } };
var container = w.document.getElementById('root');
w.document.body.appendChild(container);
render(h('div', { className: 'render-test-root' },
	h(Player, { events: events, onNav: function () {}, subsonic: subsonic }),
	h(PlaybackBar, { events: events, subsonic: subsonic }),
	// PlaybackBar 自己不渲染 StopButton（它在 app.js 里挂在别处）⇒ 单独挂进来，
	// 让 5 处被守卫的 mpdstatus 处理器全部真的在场
	h(PROTO_CLASSES.PlayerStopButton, { events: events, label: 'stop' })
), container);

/* B1/B4：挂载设置页（独立容器，不顶掉顶栏/底栏的断言）。
   componentDidMount 会发 GET_AUTOSTART / GET_AUDIO_DEVICES / GET_OUTPUTS ⇒ 先留一份发送快照 */
var settingsBox = w.document.createElement('div');
settingsBox.id = 'settings-box';
w.document.body.appendChild(settingsBox);
render(h(Settings, {
	events: events,
	subsonic: {url: 'http://subsonic.test', user: 'u', token: 't', salt: 's', version: '1.8.0', appName: 'aurial'}
}), settingsBox);
var sentAtSettingsMount = sent.slice();
var messagesAtSettingsMount = messages.slice();

/* B2/B3（2027-01-01）：曲库浏览卡 + 服务端搜索卡，各挂一个独立容器，
   挂载前后各留一份发送快照 ⇒ 「进入浏览视图发出了什么命令」「进入搜索视图什么都不发」可判。 */
var browseBox = w.document.createElement('div');
browseBox.id = 'browse-box';
w.document.body.appendChild(browseBox);
var sentBeforeBrowse = sent.length;
render(h(LibraryBrowse, {
	events: events,
	subsonic: {url: 'http://subsonic.test', user: 'u', token: 't', salt: 's', version: '1.8.0', appName: 'aurial'}
}), browseBox);
var sentAtBrowseMount = sent.slice(sentBeforeBrowse);

var searchBox = w.document.createElement('div');
searchBox.id = 'search-box';
w.document.body.appendChild(searchBox);
var sentBeforeLibSearch = sent.length;
render(h(LibrarySearch, {
	events: events,
	subsonic: {url: 'http://subsonic.test', user: 'u', token: 't', salt: 's', version: '1.8.0', appName: 'aurial'}
}), searchBox);
var sentAtLibSearchMount = sent.slice(sentBeforeLibSearch);

/* S3b（2027-01-02）：队列卡的 stale 行标记与换链命令串在 main() 末段验（4z 块）：
   挂载必须排在「订阅者计数」「设置页无弹条」这两条既有断言之后的时机跑，
   否则队列卡自己会多出一个 mpdstatus 订阅者、并会因为弹提示动到 messages 桶。 */
var MINT = require(path.join(JSX_DIR, 'mintBook.js'));
var PlayerQueue = require(path.join(JSX_DIR, 'queue.js')).default;
var STALE_URL = '/api/proxy?u=https%3A%2F%2Fkw.test%2Fcold.mp3%2C128&h=abc,def';
var STALE_ROW = {queue_sid: 7, title: 'Cold Day', artist: 'Jay', duration: 245, stale: 1, url: STALE_URL};
var NOMINT_ROW = {queue_sid: 8, title: 'Never Minted', artist: 'X', duration: 111, stale: 1, url: '/api/proxy?u=zz'};
var CLEAN_ROW = {queue_sid: 9, title: 'Clean Row', artist: 'C', duration: 12, stale: 0, url: '/clean.mp3'};

function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }
function countOf(label) { return counts[label] || 0; }

/* 用行为探针认出订阅者是哪一类（onClick 发哪个事件 / 发哪条命令），不靠内部字段名 */
function classify(inst) {
	if (typeof inst.totalTime === 'function' && typeof inst.seekable === 'function') return 'PlayerProgress';
	if (typeof inst.fetchQueue === 'function') return 'PlaybackBar';
	if (typeof inst.playerStart === 'function') return 'PlayerPlayToggleButton';
	if (inst.state && typeof inst.state.shuffle !== 'undefined') return 'PlayerShuffleButton';
	if (inst.state && typeof inst.state.active !== 'undefined') return 'PlayerModeButton';
	if (typeof inst.onClick !== 'function') return 'Unknown';
	var beforeSent = sent.length;
	var published = [];
	var probeSub = { event: ['playerStop', 'playerNext', 'playerPrevious'], subscriber: { receive: function (e) { published.push(e.event); } } };
	events.subscribe(probeSub);
	try { inst.onClick(); } catch (e) {}
	events.unsubscribe(probeSub);
	if (published.indexOf('playerStop') >= 0) return 'PlayerStopButton';
	if (published.indexOf('playerNext') >= 0) return 'PlayerNextButton';
	if (published.indexOf('playerPrevious') >= 0) return 'PlayerPriorButton';
	if (sent.slice(beforeSent).join('|').indexOf('MPD_API_TOGGLE_RANDOM') >= 0) return 'PlayerShuffleButton';
	return 'Unknown';
}

module.exports = { main: main, tick: tick, counts: counts, events: events, fakeSocket: fakeSocket };

function main() {
	return (async function () {
		await tick();

		step('mount-topbar-and-playbar-rendered',
			!!container.querySelector('.ui6-topbar') && !!container.querySelector('.ui6-playbar'),
			'topbar=' + !!container.querySelector('.ui6-topbar') + ' playbar=' + !!container.querySelector('.ui6-playbar'));

		var subs = events.subscribers['mpdstatus'] || [];
		var labels = subs.map(classify);
		var EXPECT = ['PlaybackBar', 'PlayerProgress', 'PlayerPlayToggleButton', 'PlayerStopButton',
			'PlayerNextButton', 'PlayerPriorButton'];
		var missing = EXPECT.filter(function (l) { return labels.indexOf(l) < 0; });
		step('mount-subscribers-are-the-6-mpdstatus-handlers', missing.length === 0 && subs.length === 6,
			'subs=' + subs.length + ' labels=' + labels.join(',') );

		// PlayerProgress 逐实例计数（原型拿不到）
		var progressInst = null;
		subs.forEach(function (inst) {
			var lab = classify(inst);
			if (lab === 'PlayerProgress') {
				progressInst = inst;
				var orig = inst.setState;
				counts.PlayerProgress = 0;
				instanceWrapped++;
				inst.setState = function (next, cb) { bump('PlayerProgress'); return orig.call(this, next, cb); };
			}
		});
		step('playerprogress-instance-wrapped', instanceWrapped === 1 && !!progressInst, 'wrapped=' + instanceWrapped);

		function sendState(payload) {
			fakeSocket.emit('message', { data: JSON.stringify({ type: 'state', data: payload }) });
		}
		function publish(name, data) { events.publish({ event: name, data: data }); }

		/* ---- 1) 连投 10 条内容完全相同的 state ---- */
		var P1 = {
			state: 2, elapsedTime: 12, totalTime: 200, currentsongid: 7, queueLength: 3,
			volume: 10, random: 0, repeat: 0, single: 0, consume: 0
		};
		Object.keys(counts).forEach(function (k) { counts[k] = 0; });
		for (var i = 0; i < 10; i++) sendState(P1);
		await tick();

		var top = countOf('Player');
		note('10x-identical-state Player(topbar) setState=' + top);
		step('identical-state-10-topbar-setstate-zero', top === 0, 'setStates=' + top);

		var GUARDED = ['PlayerProgress', 'PlayerPlayToggleButton', 'PlayerStopButton',
			'PlayerNextButton', 'PlayerPriorButton'];
		var total5 = 0;
		GUARDED.forEach(function (lab) {
			var n = countOf(lab);
			total5 += n;
			note('10x-identical-state ' + lab + ' setState=' + n);
			step('identical-state-10-' + lab + '-setstate-le2-after-first', n <= 2, 'setStates=' + n);
		});
		note('10x-identical-state 5-guarded-handlers total setState=' + total5);
		step('identical-state-10-5-guarded-total-le10', total5 <= 10, 'total=' + total5);
		note('10x-identical-state PlaybackBar(未加守卫·本轮范围外) setState=' + countOf('PlaybackBar'));

		/* ---- 2) 四个同名事件各 10 条（本树里无订阅者 ⇒ 不许产生渲染） ---- */
		Object.keys(counts).forEach(function (k) { counts[k] = 0; });
		for (var e2 = 0; e2 < 10; e2++) {
			publish('mpdvolume', { volume: 10 });
			publish('mpdconfig', { repeat: 0, random: 0 });
			publish('mpdoutputs', [{ id: 1, name: 'alsa', enabled: true }]);
			publish('mpdpowerState', { power: 'on' });
		}
		await tick();
		var staleTotal = 0;
		Object.keys(counts).forEach(function (k) { staleTotal += countOf(k); });
		step('stale-event-names-inert-no-render', staleTotal === 0, 'setStates=' + staleTotal);

		/* ---- 3) 真变化必须更新（守卫不许吃掉） ---- */
		Object.keys(counts).forEach(function (k) { counts[k] = 0; });
		sendState({ state: 2, elapsedTime: 12, totalTime: 200, currentsongid: 7, queueLength: 3, volume: 20, random: 0 });
		await tick();
		var bar = subs.filter(function (s) { return classify(s) === 'PlaybackBar'; })[0];
		step('change-volume-10to20-updates-volume', Number(bar.state.volume) === 0.2 && countOf('PlaybackBar') >= 1,
			'volume=' + bar.state.volume + ' setState=' + countOf('PlaybackBar'));

		Object.keys(counts).forEach(function (k) { counts[k] = 0; });
		sendState({ state: 1, elapsedTime: 0, totalTime: 200, currentsongid: 7, queueLength: 3, volume: 20, random: 0 });
		await tick();
		var toggle = subs.filter(function (s) { return classify(s) === 'PlayerPlayToggleButton'; })[0];
		step('change-play-to-stop-updates-toggle',
			toggle.state.playing === false && toggle.state.paused === false && countOf('PlayerPlayToggleButton') >= 1,
			'playing=' + toggle.state.playing + ' paused=' + toggle.state.paused + ' setState=' + countOf('PlayerPlayToggleButton'));

		function stateOf(label) { return subs.filter(function (s) { return classify(s) === label; })[0].state; }

		// StopButton 的 enabled 只跟播放态走（mpds.state==1 ⇒ 禁用），队列长度变化动不到它 ⇒
		// 用 state 2->1 量它；同时断言 Next/Prior 的守卫**不被无关变化带起来**（队列没变 ⇒ 0 次）。
		sendState({ state: 2, elapsedTime: 12, totalTime: 200, currentsongid: 7, queueLength: 3, volume: 20, random: 0 });
		await tick();
		Object.keys(counts).forEach(function (k) { counts[k] = 0; });
		sendState({ state: 1, elapsedTime: 12, totalTime: 200, currentsongid: 7, queueLength: 3, volume: 20, random: 0 });
		await tick();
		var st = stateOf('PlayerStopButton');
		step('change-play2-to-stop1-updates-stopbutton',
			st.enabled === false && countOf('PlayerStopButton') >= 1,
			'stop=' + st.enabled + ' setState=' + countOf('PlayerStopButton'));
		step('unrelated-change-does-not-wake-next-prior-guards',
			countOf('PlayerNextButton') === 0 && countOf('PlayerPriorButton') === 0,
			'next=' + countOf('PlayerNextButton') + ' prior=' + countOf('PlayerPriorButton'));

		// Next/Prior 的 enabled 只跟队列长度走 ⇒ 用 queue 3->0 量它们
		sendState({ state: 2, elapsedTime: 12, totalTime: 200, currentsongid: 7, queueLength: 3, volume: 20, random: 0 });
		await tick();
		Object.keys(counts).forEach(function (k) { counts[k] = 0; });
		sendState({ state: 2, elapsedTime: 12, totalTime: 200, currentsongid: 7, queueLength: 0, volume: 20, random: 0 });
		await tick();
		var nx = stateOf('PlayerNextButton'), pr = stateOf('PlayerPriorButton');
		step('change-queue-3to0-updates-next-and-prior',
			nx.enabled === false && pr.enabled === false &&
			countOf('PlayerNextButton') >= 1 && countOf('PlayerPriorButton') >= 1,
			'next=' + nx.enabled + ' prior=' + pr.enabled +
			' setState=' + countOf('PlayerNextButton') + '/' + countOf('PlayerPriorButton'));

		Object.keys(counts).forEach(function (k) { counts[k] = 0; });
		sendState({ state: 2, elapsedTime: 45, totalTime: 200, currentsongid: 9, queueLength: 3, volume: 20, random: 0 });
		await tick();
		step('change-elapsed-updates-progress',
			progressInst.state.elapsed === 45 && progressInst.state.songId === 9 && countOf('PlayerProgress') >= 1,
			'elapsed=' + progressInst.state.elapsed + ' songId=' + progressInst.state.songId +
			' setState=' + countOf('PlayerProgress'));

		/* ---- 4) 顶栏去掉 setState 之后，消费方 togglePlay 必须还活着 ---- */
		// Player 不订阅 mpdstatus（顶栏只发命令），从 playtrack 这条只有 Player 订阅的通道取实例
		var topInst = (events.subscribers['playtrack'] || []).filter(function (s) {
			return typeof s.enqueueResult === 'function';
		})[0];
		step('topbar-instance-found', !!topInst, 'not found');
		step('ws-message-path-really-ran', wsLogCount() >= 10, 'wsLogs=' + wsLogCount());
		if (topInst) {
			sent.length = 0;
			sendState({ state: 2, elapsedTime: 45, totalTime: 200, currentsongid: 9, queueLength: 3, volume: 20, random: 0 });
			await tick();
			topInst.togglePlay();
			step('topbar-mpdstate-consumer-pause-path', sent.join('|').indexOf('MPD_API_SET_PAUSE') >= 0,
				'sent=' + sent.join('|'));
			sent.length = 0;
			sendState({ state: 1, elapsedTime: 45, totalTime: 200, currentsongid: 9, queueLength: 3, volume: 20, random: 0 });
			await tick();
			topInst.togglePlay();
			step('topbar-mpdstate-consumer-play-path', sent.join('|').indexOf('MPD_API_SET_PLAY') >= 0,
				'sent=' + sent.join('|'));
		}

		/* ---- 4b) B1 出声设备开关 + B4 交叉淡变开关（settings.js：点按钮 ⇒ 发命令） ---- */
		step('settings-mount-sends-get-outputs',
			sentAtSettingsMount.indexOf('MPD_API_GET_OUTPUTS') >= 0,
			'sent@mount=' + sentAtSettingsMount.join('|'));
		var emptyRow = settingsBox.querySelector('.outputs-empty');
		step('settings-outputs-empty-text-and-no-popup',
			!!emptyRow && emptyRow.textContent === i18nT('settings.outputsEmpty') &&
			messages.length === messagesAtSettingsMount.length,
			'empty=' + (emptyRow ? JSON.stringify(emptyRow.textContent) : 'no') +
			' messages=' + messages.slice(messagesAtSettingsMount.length).join('|'));

		/* 服务端两条广播（形状取证 src/mpd_client.c:1485-1513）：outputnames=名字、outputs=开/关 */
		fakeSocket.emit('message', {data: JSON.stringify({type: 'outputnames', data: {'3': 'HDMI out', '7': 'Analog'}})});
		fakeSocket.emit('message', {data: JSON.stringify({type: 'outputs', data: {'3': 1, '7': 0}})});
		await tick();
		var rows = settingsBox.querySelectorAll('.output-row');
		function rowText(i, sel) {
			var r = rows[i];
			if (!r) return '-';
			var n = r.querySelector(sel);
			return n ? JSON.stringify(n.textContent) : 'NO-ELEMENT';
		}
		step('outputs-two-rows-name-and-state',
			rows.length === 2 &&
			rowText(0, '.output-name') === '"HDMI out"' &&
			rowText(0, '.output-state') === JSON.stringify(i18nT('settings.outputOn')) &&
			rowText(1, '.output-state') === JSON.stringify(i18nT('settings.outputOff')) &&
			rowText(0, '.output-toggle') === JSON.stringify(i18nT('settings.outputToggle')),
			'rows=' + rows.length + ' name0=' + rowText(0, '.output-name') +
			' state0=' + rowText(0, '.output-state') + ' state1=' + rowText(1, '.output-state'));
		step('outputs-empty-gone-after-data', !settingsBox.querySelector('.outputs-empty'), 'empty still shown');

		// 点第 1 路（当前=开）⇒ 发关：MPD_API_TOGGLE_OUTPUT,3,0
		sent.length = 0;
		rows[0].querySelector('.output-toggle').click();
		await tick();
		step('click-output-toggle-flips-to-0-with-id',
			sent.join('|').indexOf('MPD_API_TOGGLE_OUTPUT,3,0') >= 0, 'sent=' + sent.join('|'));

		// 服务端把开/关广播成 0 之后再点一次 ⇒ 发开：MPD_API_TOGGLE_OUTPUT,3,1
		fakeSocket.emit('message', {data: JSON.stringify({type: 'outputs', data: {'3': 0, '7': 0}})});
		await tick();
		sent.length = 0;
		settingsBox.querySelector('.output-row').querySelector('.output-toggle').click();
		await tick();
		step('click-output-toggle-flips-to-1-with-id',
			sent.join('|').indexOf('MPD_API_TOGGLE_OUTPUT,3,1') >= 0, 'sent=' + sent.join('|'));

		// 交叉淡变：点第 3 个预设（=5000）⇒ MPD_API_TOGGLE_CROSSFADE,5000
		var cfBtns = settingsBox.querySelectorAll('.crossfade-preset');
		step('crossfade-four-preset-buttons',
			cfBtns.length === 4 &&
			cfBtns[0].textContent === i18nT('settings.cfOff') &&
			cfBtns[1].textContent === i18nT('settings.cfSec', {sec: 2}) &&
			cfBtns[3].textContent === i18nT('settings.cfSec', {sec: 10}),
			'buttons=' + cfBtns.length + ' labels=' + Array.prototype.slice.call(cfBtns).map(function (b) { return b.textContent; }).join('/'));
		sent.length = 0;
		cfBtns[2].click();
		await tick();
		step('click-crossfade-preset-sends-milliseconds',
			sent.join('|').indexOf('MPD_API_TOGGLE_CROSSFADE,5000') >= 0, 'sent=' + sent.join('|'));

		// 当前值取服务端 state 广播里的 data.crossfade（src/mpd_client.c:1450,1458，单位=秒）
		sendState({state: 2, elapsedTime: 12, totalTime: 200, currentsongid: 9, queueLength: 3, volume: 20, random: 0, crossfade: 5});
		await tick();
		var cfText = settingsBox.querySelector('.crossfade-current').textContent;
		step('crossfade-current-shown-from-server-state',
			cfText === i18nT('settings.cfSec', {sec: 5}), 'current=' + JSON.stringify(cfText) +
			' expect=' + JSON.stringify(i18nT('settings.cfSec', {sec: 5})));
		step('crossfade-pending-cleared-by-server-echo',
			!settingsBox.querySelector('.crossfade-pending'), 'pending still shown');
		sendState({state: 2, elapsedTime: 12, totalTime: 200, currentsongid: 9, queueLength: 3, volume: 20, random: 0, crossfade: 0});
		await tick();
		step('crossfade-zero-shown-as-off',
			settingsBox.querySelector('.crossfade-current').textContent === i18nT('settings.cfOff'),
			'current=' + JSON.stringify(settingsBox.querySelector('.crossfade-current').textContent));

		/* ---- 4c) B8 能力自报 + B6 书签（2027-01-01，挂载在 settings-box 里的那棵 Settings） ---- */
		var settingsInst = (events.subscribers['songchange'] || []).filter(function (s) {
			return typeof s.loadBookmarks === 'function' && typeof s.loadCapabilities === 'function';
		})[0];
		step('settings-instance-found-for-b568', !!settingsInst, 'not found among songchange subscribers');

		// 挂载时 GET /api/capabilities 与 GET /api/bookmark 各发一次（fakeFetch 未登记 ⇒ {ok:1} ⇒ 空态）
		step('settings-mount-asks-capabilities-and-bookmarks',
			fetchCalls.some(function (f) { return f.url === '/api/capabilities' && f.method === 'GET'; }) &&
			fetchCalls.some(function (f) { return f.url === '/api/bookmark' && f.method === 'GET'; }),
			fetchCalls.map(function (f) { return f.method + ' ' + f.url; }).join('|'));
		step('bookmarks-empty-shown-before-any-bookmark-exists',
			!!settingsBox.querySelector('.bookmarks-empty') &&
			settingsBox.querySelector('.bookmarks-empty').textContent === i18nT('settings.bookmarksEmpty'),
			'empty=' + (settingsBox.querySelector('.bookmarks-empty') ? JSON.stringify(settingsBox.querySelector('.bookmarks-empty').textContent) : 'none'));

		stubPayloads['/api/capabilities GET'] = {
			ok: true, version: '1.1.0',
			endpoints: [
				{method: 'GET', path: '/api/hello', pattern: false},
				{method: 'POST', path: '/api/queue/add/*', pattern: true},
				{method: 'GET', path: '/api/capabilities', pattern: false},
				{method: 'GET', path: '/api/lyrics/local', pattern: false},
				{method: 'GET', path: '/api/bookmark', pattern: false},
				{method: 'POST', path: '/api/bookmark', pattern: false}
			],
			ws_commands: ['MPD_API_SET_PLAY', 'MPD_API_GET_OUTPUTS', 'MPD_API_TOGGLE_CROSSFADE']
		};
		if (settingsInst) settingsInst.loadCapabilities();
		await tick();
		await tick();
		var capRows = settingsBox.querySelectorAll('.capability-row');
		step('capabilities-renders-one-row-per-endpoint',
			capRows.length === 6, 'rows=' + capRows.length);
		step('capabilities-version-shown-from-server-payload',
			!!settingsBox.querySelector('.capabilities-version') &&
			settingsBox.querySelector('.capabilities-version').textContent ===
			i18nT('settings.capabilitiesVersion', {version: '1.1.0'}),
			'version=' + (settingsBox.querySelector('.capabilities-version') ? JSON.stringify(settingsBox.querySelector('.capabilities-version').textContent) : 'none'));
		var wsChips = settingsBox.querySelectorAll('.capability-ws-cmd');
		step('capabilities-ws-chips-are-the-server-list',
			wsChips.length === 3 && wsChips[1].textContent === 'MPD_API_GET_OUTPUTS',
			'chips=' + wsChips.length);
		step('capabilities-empty-state-gone-after-payload',
			!settingsBox.querySelector('.capabilities-empty'), 'empty still shown');

		stubPayloads['/api/bookmark GET'] = {
			ok: true, version: 1, items: [
				{id: 'b1', title: '第一首', artist: 'Ar', album: 'Al', url: 'a/one.mp3', source: 'local', duration: 100},
				{id: 'b2', title: '第二首', artist: 'Br', album: 'Bl', url: 'a/two.mp3', source: 'local', duration: 200}
			]
		};
		stubPayloads['/api/bookmark POST'] = {
			ok: true, version: 1, items: [
				{id: 'b2', title: '第二首', artist: 'Br', album: 'Bl', url: 'a/two.mp3', source: 'local', duration: 200}
			]
		};
		if (settingsInst) settingsInst.loadBookmarks();
		await tick();
		await tick();
		var bmRows = settingsBox.querySelectorAll('.bookmark-row');
		step('bookmarks-render-one-row-per-item-with-title',
			bmRows.length === 2 && bmRows[0].querySelector('.bookmark-title').textContent === '第一首',
			'rows=' + bmRows.length + ' t0=' + (bmRows[0] ? JSON.stringify(bmRows[0].querySelector('.bookmark-title').textContent) : '-'));
		step('bookmarks-empty-gone-after-data', !settingsBox.querySelector('.bookmarks-empty'), 'empty still shown');

		// 点一行标题 ⇒ 现有队列事件 playerEnqueue ADDPLAY（player.js 之后才发 POST /api/queue/add/play）
		var enq = [];
		var enqSub = {event: ['playerEnqueue'], subscriber: {receive: function (e) { enq.push(e.data); }}};
		events.subscribe(enqSub);
		sent.length = 0;
		bmRows[0].querySelector('.bookmark-title').click();
		await tick();
		events.unsubscribe(enqSub);
		step('bookmark-row-click-enqueues-and-plays-that-url',
			enq.length === 1 && enq[0].action === 'ADDPLAY' &&
			enq[0].tracks.length === 1 && enq[0].tracks[0].url === 'a/one.mp3' &&
			enq[0].tracks[0].title === '第一首',
			JSON.stringify(enq));

		// 「收藏当前播放」：先广播 songchange 给出当前曲目 ⇒ POST add，body 逐字带 item.url
		events.publish({event: 'songchange', data: {artist: 'Zk', title: '当前首', album: 'ZAl', url: 'z/now.mp3', source: 'local', duration: 300}});
		await tick();
		var sentAtBookmark = fetchCalls.length;
		var saveBtn = settingsBox.querySelector('.bookmark-save-current');
		step('bookmark-save-current-button-exists',
			!!saveBtn && saveBtn.textContent === i18nT('settings.bookmarksSaveCurrent'),
			'btn=' + (saveBtn ? JSON.stringify(saveBtn.textContent) : 'none'));
		if (saveBtn) saveBtn.click();
		await tick();
		await tick();
		var addCall = fetchCalls.slice(sentAtBookmark).filter(function (f) { return f.method === 'POST'; })[0];
		step('bookmark-save-current-posts-add-with-current-song-url',
			!!addCall && addCall.url === '/api/bookmark' &&
			addCall.rawBody === JSON.stringify({action: 'add', item: {
				title: '当前首', artist: 'Zk', album: 'ZAl', url: 'z/now.mp3', source: 'local', duration: 300
			}}),
			addCall ? JSON.stringify(addCall.rawBody) : 'no POST call');

		// 点删除 ⇒ POST delete，body 逐字带 id；应答的列表（只剩 b2）就是界面显示
		var delAt = fetchCalls.length;
		bmRows[0].querySelector('.bookmark-del').click();
		await tick();
		await tick();
		var delCall = fetchCalls.slice(delAt).filter(function (f) { return f.method === 'POST'; })[0];
		step('bookmark-delete-posts-id-and-list-follows-server-answer',
			!!delCall && delCall.rawBody === JSON.stringify({action: 'delete', id: 'b1'}) &&
			settingsBox.querySelectorAll('.bookmark-row').length === 1,
			(delCall ? JSON.stringify(delCall.rawBody) : 'no POST') +
			' rows=' + settingsBox.querySelectorAll('.bookmark-row').length);

		/* ---- 4d) B2 曲库浏览 + B3 服务端搜索（2027-01-01）
		 * 命令/回包形状逐字抄服务端：发 MPD_API_GET_BROWSE,<offset>,<path> 与 MPD_API_SEARCH,<词>
		 *   （取证 src/mpd_client.c:911-925 与 :1039-1052，切分函数 :651-657）；
		 * 回 {"type":"browse","data":[...]} / {"type":"search","data":[...]}
		 *   （取证 src/mpd_client.c:1628 与 :1821），条目字段与条目级 type 见 :1661-1682 / :1826-1845。
		 * 入队走既有封装（事件 playerEnqueue，消费方 player.js:245-330）。 */
		step('browse-mount-sends-get-browse-root',
			sentAtBrowseMount.indexOf('MPD_API_GET_BROWSE,0,/') >= 0,
			'sent@mount=' + JSON.stringify(sentAtBrowseMount));
		step('libsearch-mount-sends-no-command',
			sentAtLibSearchMount.length === 0,
			'sent@mount=' + JSON.stringify(sentAtLibSearchMount));

		var BROWSE_ROOT = {type: 'browse', data: [
			{type: 'directory', dir: 'Jay/Fantasy'},
			{type: 'directory', dir: 'Beyond'},
			{type: 'directory', dir: 'local'},
			{type: 'playlist', plist: 'my-fav.m3u'},
			{type: 'song', uri: 'Jay/Fantasy/01 cowboy.mp3', duration: 250, title: 'Cowboy Busy'},
			{type: 'song', uri: 'Beyond/01 sea.mp3', duration: 323, title: 'Sea Sky'},
			{type: 'wrap', count: 137}
		]};
		function browseText(sel, textSel) {
			var r = browseBox.querySelector(sel);
			if (!r) return 'NO-ROW';
			var n = r.querySelector(textSel);
			return n ? n.textContent : 'NO-CELL';
		}
		events.publish({event: 'mpdMessage', data: BROWSE_ROOT});
		await tick();
		step('browse-renders-directories-songs-and-playlist-rows',
			browseBox.querySelectorAll('.ui6-browse-dir').length === 2 &&
			browseBox.querySelectorAll('.ui6-browse-song').length === 2 &&
			browseBox.querySelectorAll('.ui6-browse-pl').length === 1,
			'dir=' + browseBox.querySelectorAll('.ui6-browse-dir').length +
			' song=' + browseBox.querySelectorAll('.ui6-browse-song').length +
			' pl=' + browseBox.querySelectorAll('.ui6-browse-pl').length);
		step('browse-directory-row-shows-basename-with-full-path-title',
			browseText('.ui6-browse-dir', '.ui6-browse-dir-text') === 'Fantasy' &&
			browseBox.querySelector('.ui6-browse-dir .ui6-browse-dir-text').getAttribute('title') === 'Jay/Fantasy',
			'text=' + JSON.stringify(browseText('.ui6-browse-dir', '.ui6-browse-dir-text')));
		step('browse-song-row-shows-title-and-duration-from-server',
			browseText('.ui6-browse-song', '.ui6-browse-title') === 'Cowboy Busy' &&
			browseText('.ui6-browse-song', '.ui6-browse-dur') === '4:10',
			'title=' + JSON.stringify(browseText('.ui6-browse-song', '.ui6-browse-title')) +
			' dur=' + JSON.stringify(browseText('.ui6-browse-song', '.ui6-browse-dur')));
		step('browse-shown-count-and-loading-gone-after-payload',
			browseBox.querySelector('.ui6-browse-count').textContent === i18nT('browse.count', {dirs: 2, songs: 2}) &&
			!browseBox.querySelector('.ui6-browse-loading'),
			'count=' + JSON.stringify(browseBox.querySelector('.ui6-browse-count') ? browseBox.querySelector('.ui6-browse-count').textContent : 'none'));
		step('browse-wrap-count-shown-as-more-items',
			!!browseBox.querySelector('.ui6-browse-more') &&
			!!browseBox.querySelector('.ui6-browse-more span') &&
			browseBox.querySelector('.ui6-browse-more span').textContent === i18nT('browse.more', {count: 137}) &&
			!!browseBox.querySelector('.ui6-browse-more-btn'),
			'more=' + (browseBox.querySelector('.ui6-browse-more') ? JSON.stringify(browseBox.querySelector('.ui6-browse-more > span') ? browseBox.querySelector('.ui6-browse-more > span').textContent : browseBox.querySelector('.ui6-browse-more').textContent) : 'none'));
		sent.length = 0;
		browseBox.querySelector('.ui6-browse-more-btn').click();
		await tick();
		step('browse-load-more-sends-next-offset',
			sent.join('|').indexOf('MPD_API_GET_BROWSE,137,/') >= 0,
			'sent=' + sent.join('|'));
		// server replies in order: consume the load-more pending before the next request
		events.publish({event: 'mpdMessage', data: {type: 'browse', data: []}});
		await tick();
		var upBtn = browseBox.querySelector('.ui6-browse-up');
		step('browse-root-path-shown-and-up-disabled-at-root',
			browseBox.querySelector('.ui6-browse-path').textContent === i18nT('browse.rootCache') &&
			browseBox.querySelector('.ui6-browse-path').getAttribute('data-atroot') === '1' &&
			browseBox.querySelector('.ui6-browse').getAttribute('data-root') === 'cache' &&
			!!upBtn && upBtn.disabled === true,
			'path=' + JSON.stringify(browseBox.querySelector('.ui6-browse-path').textContent) +
			' disabled=' + (upBtn ? String(upBtn.disabled) : 'no-btn'));
		step('browse-cache-root-hides-local-junction-dir',
			browseBox.querySelectorAll('.ui6-browse-dir').length === 2 &&
			!Array.prototype.some.call(browseBox.querySelectorAll('.ui6-browse-dir'), function (el) {
				return el.getAttribute('data-path') === 'local';
			}),
			'dirs=' + browseBox.querySelectorAll('.ui6-browse-dir').length);
		/* 2.0.0: switch to the custom music folder root (MPD path 'local') */
		sent.length = 0;
		browseBox.querySelector('.ui6-browse-root-btn[data-browse-root="user"]').click();
		await tick();
		step('browse-switch-to-user-root-sends-local-and-disables-up',
			sent.indexOf('MPD_API_GET_BROWSE,0,local') >= 0 &&
			browseBox.querySelector('.ui6-browse-path').textContent === i18nT('browse.rootUser') &&
			browseBox.querySelector('.ui6-browse-path').getAttribute('data-atroot') === '1' &&
			browseBox.querySelector('.ui6-browse').getAttribute('data-root') === 'user' &&
			browseBox.querySelector('.ui6-browse-up').disabled === true,
			'sent=' + JSON.stringify(sent) + ' path=' + JSON.stringify(browseBox.querySelector('.ui6-browse-path').textContent));
		events.publish({event: 'mpdMessage', data: {type: 'browse', data: [
			{type: 'song', uri: 'local/a.mp3', duration: 3, title: 'User Dir Song'}
		]}});
		await tick();
		step('browse-user-root-renders-songs-from-local',
			browseBox.querySelectorAll('.ui6-browse-song').length === 1 &&
			browseBox.querySelector('.ui6-browse-title').textContent === 'User Dir Song',
			'songs=' + browseBox.querySelectorAll('.ui6-browse-song').length);
		/* back to cache root and restore the root payload for the directory-click step */
		sent.length = 0;
		browseBox.querySelector('.ui6-browse-root-btn[data-browse-root="cache"]').click();
		await tick();
		step('browse-switch-back-to-cache-root-sends-root',
			sent.indexOf('MPD_API_GET_BROWSE,0,/') >= 0 &&
			browseBox.querySelector('.ui6-browse').getAttribute('data-root') === 'cache',
			'sent=' + JSON.stringify(sent));
		events.publish({event: 'mpdMessage', data: BROWSE_ROOT});
		await tick();

		/* 2.0.0: browse search single tracks in the current root (cache root -> only cache songs) */
		sent.length = 0;
		var bsInput = browseBox.querySelector('.ui6-browse-search-input');
		bsInput.value = 'Track';
		bsInput.dispatchEvent(new w.Event('input', {bubbles: true}));
		await new Promise(function (resolve) { setTimeout(resolve, 320); });
		step('browse-search-input-sends-mpd-search-command',
			sent.indexOf('MPD_API_SEARCH,Track') >= 0,
			'sent=' + JSON.stringify(sent));
		events.publish({event: 'mpdMessage', data: {type: 'search', data: [
			{type: 'song', uri: 'local/a.mp3', duration: 3, title: 'Local Only', artist: 'LA', album: 'LX'},
			{type: 'song', uri: 'abcdef.mp3', duration: 60, title: 'Cached Track', artist: 'Online', album: 'CX'}
		]}});
		await tick();
		step('browse-search-filters-to-current-root-and-renders-song-rows',
			browseBox.querySelectorAll('.ui6-browse-search-area .ui6-browse-song').length === 1 &&
			browseBox.querySelector('.ui6-browse-search-area .ui6-browse-title').textContent === 'Cached Track - Online' &&
			(browseBox.querySelector('.ui6-browse-search-area').textContent.indexOf(i18nT('browse.searchResults', {term: 'Track', count: 1})) >= 0),
			'rows=' + browseBox.querySelectorAll('.ui6-browse-search-area .ui6-browse-song').length +
			' text=' + (browseBox.querySelector('.ui6-browse-search-area') ? browseBox.querySelector('.ui6-browse-search-area').textContent.slice(0, 120) : 'none'));
		browseBox.querySelector('.ui6-browse-search-clear').click();
		await tick();
		step('browse-search-clear-restores-directory-listing',
			!browseBox.querySelector('.ui6-browse-search-area') &&
			browseBox.querySelectorAll('.ui6-browse-dir').length === 2,
			'dirs=' + browseBox.querySelectorAll('.ui6-browse-dir').length);

		// 点目录 ⇒ 用该路径发浏览命令，路径显示跟着走
		sent.length = 0;
		browseBox.querySelector('.ui6-browse-dir .ui6-browse-dir-name').click();
		await tick();
		step('browse-dir-click-sends-get-browse-for-that-path',
			sent.indexOf('MPD_API_GET_BROWSE,0,Jay/Fantasy') >= 0 &&
			browseBox.querySelector('.ui6-browse-path').textContent === 'Jay/Fantasy' &&
			browseBox.querySelector('.ui6-browse-path').getAttribute('data-atroot') === '0',
			'sent=' + JSON.stringify(sent) + ' path=' + JSON.stringify(browseBox.querySelector('.ui6-browse-path').textContent));

		events.publish({event: 'mpdMessage', data: {type: 'browse', data: [
			{type: 'song', uri: 'Jay/Fantasy/01 cowboy.mp3', duration: 250, title: 'Cowboy Busy'}
		]}});
		await tick();
		step('browse-subfolder-renders-only-songs-and-wrap-hint-gone',
			browseBox.querySelectorAll('.ui6-browse-song').length === 1 &&
			browseBox.querySelectorAll('.ui6-browse-dir').length === 0 &&
			!browseBox.querySelector('.ui6-browse-more'),
			'song=' + browseBox.querySelectorAll('.ui6-browse-song').length);

		// 点「立即播放」⇒ 既有封装 playerEnqueue ADDPLAY，url 用服务端 uri、source=local
		var enqB23 = [];
		var enqB23Sub = {event: ['playerEnqueue'], subscriber: {receive: function (e) { enqB23.push(e.data); }}};
		events.subscribe(enqB23Sub);
		browseBox.querySelector('.ui6-browse-song .ui6-browse-play').click();
		await tick();
		step('browse-play-click-enqueues-and-plays-with-server-uri',
			enqB23.length === 1 && enqB23[0].action === 'ADDPLAY' &&
			enqB23[0].tracks.length === 1 &&
			enqB23[0].tracks[0].url === 'Jay/Fantasy/01 cowboy.mp3' &&
			enqB23[0].tracks[0].source === 'local' &&
			enqB23[0].tracks[0].title === 'Cowboy Busy' &&
			enqB23[0].tracks[0].duration === 250,
			JSON.stringify(enqB23));
		enqB23.length = 0;
		browseBox.querySelector('.ui6-browse-song .ui6-browse-enq').click();
		await tick();
		step('browse-enqueue-click-adds-only',
			enqB23.length === 1 && enqB23[0].action === 'ADD' &&
			enqB23[0].tracks[0].url === 'Jay/Fantasy/01 cowboy.mp3',
			JSON.stringify(enqB23));
		events.unsubscribe(enqB23Sub);

		// 返回上级 ⇒ 用父路径再发一次浏览，显示回到根
		sent.length = 0;
		browseBox.querySelector('.ui6-browse-up').click();
		await tick();
		step('browse-up-click-sends-get-browse-for-parent-path',
			sent.indexOf('MPD_API_GET_BROWSE,0,/') >= 0 &&
			browseBox.querySelector('.ui6-browse-path').textContent === i18nT('browse.rootCache'),
			'sent=' + JSON.stringify(sent) + ' path=' + JSON.stringify(browseBox.querySelector('.ui6-browse-path').textContent));

		// 空目录：回到根后重新收到根条目，再点第二个目录；它的回包 data 为空 ⇒ 出提示文案
		events.publish({event: 'mpdMessage', data: BROWSE_ROOT});
		await tick();
		sent.length = 0;
		browseBox.querySelectorAll('.ui6-browse-dir')[1].querySelector('.ui6-browse-dir-name').click();
		await tick();
		events.publish({event: 'mpdMessage', data: {type: 'browse', data: []}});
		await tick();
		step('browse-empty-folder-shows-hint-text',
			!!browseBox.querySelector('.ui6-browse-empty') &&
			browseBox.querySelector('.ui6-browse-empty').textContent === i18nT('browse.empty') &&
			sent.indexOf('MPD_API_GET_BROWSE,0,Beyond') >= 0,
			'empty=' + (browseBox.querySelector('.ui6-browse-empty') ? JSON.stringify(browseBox.querySelector('.ui6-browse-empty').textContent) : 'none') +
			' sent=' + JSON.stringify(sent));

		/* ---- B3 服务端搜索 ---- */
		function typeSearch(value) {
			var input = searchBox.querySelector('.ui6-ls-input');
			input.value = value;
			input.dispatchEvent(new Event('input'));
		}
		sent.length = 0;
		searchBox.querySelector('.ui6-ls-submit').click();
		await tick();
		step('search-empty-term-sends-no-command',
			sent.join('|').indexOf('MPD_API_SEARCH') < 0,
			'sent=' + JSON.stringify(sent));
		step('search-empty-term-keeps-hint-and-no-result-list',
			!!searchBox.querySelector('.ui6-ls-hint') &&
			searchBox.querySelectorAll('.ui6-ls-row').length === 0,
			'hint=' + !!searchBox.querySelector('.ui6-ls-hint'));

		typeSearch('cowboy');
		await tick();
		sent.length = 0;
		searchBox.querySelector('.ui6-ls-submit').click();
		await tick();
		step('search-submit-sends-server-search-command-with-term',
			sent.indexOf('MPD_API_SEARCH,cowboy') >= 0,
			'sent=' + JSON.stringify(sent));
		// 回车提交：输入先进 state（一次 tick），再在输入框上发原生 keydown（冒泡到 document）⇒ 同一条命令
		typeSearch('beyond');
		await tick();
		sent.length = 0;
		searchBox.querySelector('.ui6-ls-input').dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
		await tick();
		step('search-enter-key-sends-command-too',
			sent.indexOf('MPD_API_SEARCH,beyond') >= 0,
			'sent=' + JSON.stringify(sent));
		// 输入框之外的回车不许发命令
		sent.length = 0;
		w.document.body.dispatchEvent(new w.KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
		await tick();
		step('search-enter-outside-input-sends-nothing',
			sent.join('|').indexOf('MPD_API_SEARCH') < 0,
			'sent=' + JSON.stringify(sent));

		sent.length = 0;
		typeSearch('cowboy');
		await tick();
		searchBox.querySelector('.ui6-ls-submit').click();
		await tick();
		events.publish({event: 'mpdMessage', data: {type: 'search', data: [
			{type: 'song', uri: 'Jay/Fantasy/01 cowboy.mp3', duration: 250, title: 'Cowboy Busy', artist: 'Jay', album: 'Fantasy'},
			{type: 'song', uri: 'Beyond/01 sea.mp3', duration: 323, title: 'Sea Sky', artist: 'Beyond', album: 'Sea'},
			{type: 'wrap'}
		]}});
		await tick();
		var lsRows = searchBox.querySelectorAll('.ui6-ls-row');
		step('search-results-render-title-artist-album-from-server-fields',
			lsRows.length === 2 &&
			lsRows[0].querySelector('.ui6-ls-title').textContent === 'Cowboy Busy' &&
			lsRows[0].querySelector('.ui6-ls-artist').textContent === 'Jay' &&
			lsRows[0].querySelector('.ui6-ls-album').textContent === 'Fantasy' &&
			lsRows[1].querySelector('.ui6-ls-dur').textContent === '5:23',
			'rows=' + lsRows.length + ' t0=' + (lsRows[0] ? JSON.stringify(lsRows[0].querySelector('.ui6-ls-title').textContent) : '-'));
		step('search-wrap-serves-cap-hint',
			!!searchBox.querySelector('.ui6-ls-more') &&
			searchBox.querySelector('.ui6-ls-more').textContent === i18nT('search.more'),
			'more=' + (searchBox.querySelector('.ui6-ls-more') ? JSON.stringify(searchBox.querySelector('.ui6-ls-more').textContent) : 'none'));
		step('search-results-gone-hint-not-shown-when-rows-exist',
			!searchBox.querySelector('.ui6-ls-empty') && !searchBox.querySelector('.ui6-ls-hint'),
			'empty=' + !!searchBox.querySelector('.ui6-ls-empty') + ' hint=' + !!searchBox.querySelector('.ui6-ls-hint'));

		var enq2 = [];
		var enq2Sub = {event: ['playerEnqueue'], subscriber: {receive: function (e) { enq2.push(e.data); }}};
		events.subscribe(enq2Sub);
		lsRows[0].querySelector('.ui6-ls-play').click();
		await tick();
		step('search-row-play-enqueues-and-plays',
			enq2.length === 1 && enq2[0].action === 'ADDPLAY' &&
			enq2[0].tracks[0].url === 'Jay/Fantasy/01 cowboy.mp3' &&
			enq2[0].tracks[0].artist === 'Jay' && enq2[0].tracks[0].album === 'Fantasy',
			JSON.stringify(enq2));
		enq2.length = 0;
		lsRows[0].querySelector('.ui6-ls-enq').click();
		await tick();
		step('search-row-enqueue-adds-only',
			enq2.length === 1 && enq2[0].action === 'ADD' &&
			enq2[0].tracks[0].source === 'local',
			JSON.stringify(enq2));
		events.unsubscribe(enq2Sub);

		// 空结果 ⇒ 提示文案（带查询词）
		typeSearch('nomatch');
		await tick();
		searchBox.querySelector('.ui6-ls-submit').click();
		await tick();
		sent.length = 0;
		events.publish({event: 'mpdMessage', data: {type: 'search', data: []}});
		await tick();
		step('search-empty-results-show-prompt-with-term',
			!!searchBox.querySelector('.ui6-ls-empty') &&
			searchBox.querySelector('.ui6-ls-empty').textContent === i18nT('search.noResults', {term: 'nomatch'}) &&
			searchBox.querySelectorAll('.ui6-ls-row').length === 0,
			'empty=' + (searchBox.querySelector('.ui6-ls-empty') ? JSON.stringify(searchBox.querySelector('.ui6-ls-empty').textContent) : 'none'));

		// 服务端出错回包（type=error，取证 src/mpd_client.c:1855 / :675）⇒ 可见提示，不静默
		typeSearch('boom');
		await tick();
		searchBox.querySelector('.ui6-ls-submit').click();
		await tick();
		events.publish({event: 'mpdMessage', data: {type: 'error', data: 'mpd_search_commit failed'}});
		await tick();
		step('search-server-error-shown-as-visible-line',
			!!searchBox.querySelector('.ui6-ls-error') &&
			searchBox.querySelector('.ui6-ls-error').textContent === 'mpd_search_commit failed',
			'err=' + (searchBox.querySelector('.ui6-ls-error') ? JSON.stringify(searchBox.querySelector('.ui6-ls-error').textContent) : 'none'));

		searchBox.querySelector('.ui6-ls-clear').click();
		await tick();
		step('search-clear-resets-to-hint',
			!!searchBox.querySelector('.ui6-ls-hint') && !searchBox.querySelector('.ui6-ls-error') &&
			searchBox.querySelector('.ui6-ls-input').value === '',
			'hint=' + !!searchBox.querySelector('.ui6-ls-hint') +
			' val=' + JSON.stringify(searchBox.querySelector('.ui6-ls-input').value));

		/* ---- 4e) B2/B3 闸门锁：新代码零 fetch + wsProtocol 名字 + i18n 成对 ---- */
		var browseSrc = fs.readFileSync(path.join(JSX_DIR, 'libbrowse.js'), 'utf8');
		var searchSrc = fs.readFileSync(path.join(JSX_DIR, 'libsearch.js'), 'utf8');
		var appSrc = fs.readFileSync(path.join(JSX_DIR, 'app.js'), 'utf8');
		var fetchBrowse = (browseSrc.match(/fetch\(/g) || []).length;
		var fetchSearch = (searchSrc.match(/fetch\(/g) || []).length;
		var fetchApp = (appSrc.match(/fetch\(/g) || []).length;
		step('b23-new-files-have-zero-fetch-call-sites',
			fetchBrowse === 0 && fetchSearch === 0,
			'browse=' + fetchBrowse + ' search=' + fetchSearch);
		step('app-js-fetch-call-sites-unchanged-zero', fetchApp === 0, 'fetch=' + fetchApp);
		step('b23-new-files-send-commands-only-via-mpdws-wrapper',
			/sendCommand\(EVENTS\.MPD_API_GET_BROWSE \+ ',' \+ off \+ ',' \+ p\)/.test(browseSrc) &&
			/sendCommand\(EVENTS\.MPD_API_SEARCH \+ ',' \+ term\)/.test(searchSrc) &&
			/import \{sendCommand\} from '\.\.\/mpdws'/.test(browseSrc) &&
			/import \{sendCommand\} from '\.\.\/mpdws'/.test(searchSrc),
			'browseSend=' + /sendCommand/.test(browseSrc) + ' searchSend=' + /sendCommand/.test(searchSrc));
		var protoSrc23 = fs.readFileSync(path.join(SRC_JS, 'wsProtocol.js'), 'utf8');
		var NAMES23 = ['MPD_API_GET_BROWSE', 'MPD_API_SEARCH', 'BROWSE', 'SEARCH', 'SONG', 'DIRECTORY', 'WRAP'];
		var nameMissing = [];
		for (var n23 = 0; n23 < NAMES23.length; n23++) {
			var key23 = NAMES23[n23];
			var want23 = key23 + ': \'' + key23 + '\'';
			if (key23 === 'BROWSE') want23 = 'BROWSE: \'browse\'';
			if (key23 === 'SEARCH') want23 = 'SEARCH: \'search\'';
			if (key23 === 'SONG') want23 = 'SONG: \'song\'';
			if (key23 === 'DIRECTORY') want23 = 'DIRECTORY: \'directory\'';
			if (key23 === 'WRAP') want23 = 'WRAP: \'wrap\'';
			if (protoSrc23.indexOf(want23) < 0) nameMissing.push(key23);
		}
		step('wsprotocol-has-b23-command-and-type-names-byte-exact',
			nameMissing.length === 0, 'missing=' + JSON.stringify(nameMissing));

		function i18nBlockOf(name) {
			var i18nSrc = fs.readFileSync(path.join(SRC_JS, 'i18n.js'), 'utf8');
			var a = i18nSrc.indexOf('const ' + name + ' = {');
			if (a < 0) return null;
			var b = i18nSrc.indexOf('\n};', a);
			if (b < 0) return null;
			return i18nSrc.slice(a, b);
		}
		var KEYS23 = ['nav.browse', 'nav.libsearch', 'panel.browseTitle', 'panel.libSearchTitle',
			'browse.up', 'browse.root', 'browse.count', 'browse.loading', 'browse.empty', 'browse.more',
			'browse.directory', 'browse.playlist', 'search.placeholder', 'search.submit', 'search.clear',
			'search.searching', 'search.noResults', 'search.more', 'search.hint', 'search.play'];
		var en23 = i18nBlockOf('en') || '';
		var zh23 = i18nBlockOf('zhCN') || '';
		var pairMissing = [];
		for (var k23 = 0; k23 < KEYS23.length; k23++) {
			var q23 = '\'' + KEYS23[k23] + '\':';
			if (en23.indexOf(q23) < 0 || zh23.indexOf(q23) < 0) pairMissing.push(KEYS23[k23]);
		}
		step('b23-i18n-keys-paired-in-both-en-and-zh',
			pairMissing.length === 0 && KEYS23.length === 20,
			'missing=' + JSON.stringify(pairMissing));
		step('b23-views-are-in-navigation-and-render-branches',
			/const NAV_ITEMS = \[[^\]]*'browse'[^\]]*'libsearch'[^\]]*\]/.test(appSrc) &&
			/view === 'browse'/.test(appSrc) && /view === 'libsearch'/.test(appSrc) &&
			/ui6-browse-card/.test(appSrc) && /ui6-libsearch-card/.test(appSrc),
			'nav=' + /'browse'/.test(appSrc) + ' view=' + /view === 'browse'/.test(appSrc));

		/* ---- 4e2) NAV-TRIM locks (2027-01-01: the user asked to drop the charts / artists nav
		 * items for good). Three locks: (a) the nav list that NavCard maps over has exactly the
		 * 8 approved ids and none of the two removed ones, (b) the online-card branch answers
		 * 'online' only (it used to answer charts and artists too), (c) default.css has no
		 * [data-view="charts"] / [data-view="artists"] rule left.
		 * Source-level on purpose: app.js is stubbed at the top of this harness (APP_PATH =>
		 * stubModule) and NavCard is not an export, so the nav card cannot be mounted here. ---- */
		var navTrimLit = (appSrc.match(/const NAV_ITEMS = \[[^\]]*\];/) || [''])[0];
		var navTrimIds = (navTrimLit.match(/'[^']+'/g) || []).map(function (s) { return s.slice(1, -1); });
		step('navtrim-nav-list-has-no-charts-artists-or-online',
			navTrimIds.length === 7 && navTrimIds.indexOf('charts') < 0 && navTrimIds.indexOf('artists') < 0 &&
			navTrimIds.indexOf('online') < 0 &&
			navTrimIds.join(',') === 'search,local,browse,libsearch,playlists,queue,favorites',
			'ids=' + navTrimIds.join(','));
		step('navtrim-online-view-branch-is-gone',
			!/view === 'online'/.test(appSrc) && !/ui6-online-card/.test(appSrc) &&
			!/view === 'charts'/.test(appSrc) && !/view === 'artists'/.test(appSrc),
			'onlineHits=' + (appSrc.match(/view === 'online'/g) || []).length);
		var navTrimCss = fs.readFileSync(path.join(AURIAL, 'css', 'default.css'), 'utf8');
		var navTrimCssHits = (navTrimCss.match(/\[data-view="charts"\]|\[data-view="artists"\]/g) || []).length;
		step('navtrim-css-has-no-charts-or-artists-view-rules',
			navTrimCssHits === 0, 'hits=' + navTrimCssHits);

		/* ---- 4f) VinylCover: CSS record as the default cover (no cover art, has a track).
		 * The now-playing card is mounted on its OWN bus (vEvents) so the
		 * "6 mpdstatus handlers" assertion above keeps its 6 subscribers; the bottom
		 * bar keeps the shared bus. Track data comes from the existing /api/queue
		 * stub (queuePayload) - no new request, no new fetch call site. */
		var NOWPLAYING_PATH = path.join(JSX_DIR, 'nowplaying.js');
		var NowPlaying = require(NOWPLAYING_PATH).default;
		var vEvents = new Events();
		var vinylBox = w.document.createElement('div');
		vinylBox.id = 'vinyl-box';
		w.document.body.appendChild(vinylBox);
		var vSubsonic = {
			url: 'http://sub.test', user: 'u', token: 't', salt: 's', version: '1.8.0', appName: 'aurial',
			getUrl: function (action, params) {
				return 'http://sub.test/rest/' + action + '.view?id=' + params.id + '&size=' + params.size;
			}
		};
		var NOCOVER = {queue_sid: 7, title: 'NoCover', artist: 'AA', url: 'file:///music/nocover.mp3', duration: 100};
		var WITHCOVER = {queue_sid: 8, title: 'HasCover', artist: 'BB', url: 'file:///music/hascover.mp3', duration: 120, coverArt: '900'};
		queuePayload = [NOCOVER];
		render(h(NowPlaying, {events: vEvents, subsonic: vSubsonic, iconSize: '20'}), vinylBox);
		await tick(); await tick();
		vEvents.publish({event: 'mpdstatus', data: {state: 2, currentsongid: 7, elapsedTime: 5, totalTime: 100, volume: 50, queueLength: 1}});
		await tick();
		var npBox = vinylBox.querySelector('.ui6-np-cover');
		var rec1 = vinylBox.querySelector('.ui6-vinyl');
		step('vinyl-nocover-playing-record-spins-220',
			!!rec1 && rec1.getAttribute('data-spin') === '1' && rec1.getAttribute('data-size') === '220' &&
			rec1.getAttribute('aria-hidden') === 'true' && !!npBox && npBox.getAttribute('data-cover') === '0' &&
			rec1.style.getPropertyValue('--ui6-vinyl-size') === '220px',
			'record=' + !!rec1 + ' spin=' + (rec1 && rec1.getAttribute('data-spin')) +
			' size=' + (rec1 && rec1.getAttribute('data-size')) +
			' var=' + (rec1 && rec1.style.getPropertyValue('--ui6-vinyl-size')) +
			' data-cover=' + (npBox && npBox.getAttribute('data-cover')));
		/* 4f-1) 2.0.0: one community image layer (div.ui6-vinyl-fig), no inline svg,
		 * no tonearm node in the big cover any more. */
		step('vinyl-record-is-single-image-layer-no-inline-svg',
			!!rec1 && rec1.querySelectorAll('svg').length === 0 &&
			rec1.querySelectorAll('path').length === 0 &&
			!!rec1.querySelector('.ui6-vinyl-fig') &&
			!rec1.querySelector('.ui6-vinyl-arm') && rec1.getAttribute('data-arm') === null,
			rec1 ? 'svg=' + rec1.querySelectorAll('svg').length + ' fig=' + !!rec1.querySelector('.ui6-vinyl-fig') +
				' arm=' + !!rec1.querySelector('.ui6-vinyl-arm') : 'no record');

		vEvents.publish({event: 'mpdstatus', data: {state: 3, currentsongid: 7, elapsedTime: 6, totalTime: 100, volume: 50, queueLength: 1}});
		await tick();
		var rec2 = vinylBox.querySelector('.ui6-vinyl');
		step('vinyl-nocover-paused-record-stays-spin0',
			!!rec2 && rec2.getAttribute('data-spin') === '0' &&
			vinylBox.querySelector('.ui6-np-cover').getAttribute('data-cover') === '0',
			'record=' + !!rec2 + ' spin=' + (rec2 && rec2.getAttribute('data-spin')));

		/* cover art => CoverArt only, no record, image path byte-equal to the
		 * existing getUrl("getCoverArt", {id, size}) shape */
		vEvents.publish({event: 'songchange', data: WITHCOVER});
		await tick();
		var coverImg = vinylBox.querySelector('.ui6-np-cover img');
		step('vinyl-coverart-shown-no-record-path-unchanged',
			!vinylBox.querySelector('.ui6-vinyl') && !!coverImg &&
			coverImg.getAttribute('src') === vSubsonic.getUrl('getCoverArt', {id: '900', size: 220}) &&
			vinylBox.querySelector('.ui6-np-cover').getAttribute('data-cover') === '1',
			'record=' + !!vinylBox.querySelector('.ui6-vinyl') + ' src=' + (coverImg && coverImg.getAttribute('src')));

		/* no current track (mpd says the sid is not in the queue) => box stays empty */
		queuePayload = [];
		vEvents.publish({event: 'playerEnqueued'});
		await tick(); await tick();
		vEvents.publish({event: 'mpdstatus', data: {state: 2, currentsongid: 7, elapsedTime: 1, totalTime: 0, volume: 50, queueLength: 0}});
		await tick();
		var idleRec = vinylBox.querySelector('.ui6-vinyl');
		step('vinyl-no-current-track-shows-static-record-no-badge-text',
			!!idleRec && idleRec.getAttribute('data-spin') === '0' &&
			idleRec.getAttribute('data-size') === '220' &&
			vinylBox.querySelector('.ui6-np-cover').getAttribute('data-cover') === '0' &&
			!vinylBox.querySelector('.ui6-np-cover-tags'),
			'record=' + !!idleRec + ' spin=' + (idleRec && idleRec.getAttribute('data-spin')) +
			' tags=' + !!vinylBox.querySelector('.ui6-np-cover-tags'));

		/* bottom bar (shared bus, PlaybackBar mounted at the top of this file):
		 * the old .ui6-pb-cover-ph placeholder becomes the same record at 44px
		 * (.ui6-pb-cover box), spin follows the play state; with no current track the
		 * placeholder is back. */
		queuePayload = [NOCOVER];
		events.publish({event: 'playerEnqueued'});
		await tick(); await tick(); await tick();
		events.publish({event: 'mpdstatus', data: {state: 2, currentsongid: 7, elapsedTime: 13, totalTime: 100, volume: 63, queueLength: 1}});
		await tick();
		var pbBox = container.querySelector('.ui6-pb-cover');
		var pbRec = pbBox ? pbBox.querySelector('.ui6-vinyl') : null;
		step('vinyl-playbar-placeholder-replaced-by-record-44',
			!!pbBox && !!pbRec && pbRec.getAttribute('data-size') === '44' &&
			pbRec.getAttribute('data-spin') === '1' && !pbBox.querySelector('.ui6-pb-cover-ph') &&
			pbRec.style.getPropertyValue('--ui6-vinyl-size') === '44px',
			'record=' + !!pbRec + ' size=' + (pbRec && pbRec.getAttribute('data-size')) +
			' spin=' + (pbRec && pbRec.getAttribute('data-spin')) +
			' var=' + (pbRec && pbRec.style.getPropertyValue('--ui6-vinyl-size')) +
			' ph=' + (pbBox && !!pbBox.querySelector('.ui6-pb-cover-ph')));

		events.publish({event: 'songchange', data: WITHCOVER});
		await tick();
		step('vinyl-playbar-coverart-shown-no-record',
			!!pbBox && !pbBox.querySelector('.ui6-vinyl') && !!pbBox.querySelector('img'),
			'record=' + !!pbBox.querySelector('.ui6-vinyl') + ' img=' + !!pbBox.querySelector('img'));

		events.publish({event: 'songchange', data: null});
		await tick();
		var pbIdle = pbBox ? pbBox.querySelector('.ui6-vinyl') : null;
		step('vinyl-playbar-no-track-shows-static-record-44',
			!!pbIdle && pbIdle.getAttribute('data-spin') === '0' &&
			pbIdle.getAttribute('data-size') === '44' &&
			!pbBox.querySelector('.ui6-pb-cover-ph') &&
			pbBox.getAttribute('data-has-track') === '0',
			'record=' + !!pbIdle + ' spin=' + (pbIdle && pbIdle.getAttribute('data-spin')) +
			' track=' + (pbBox && pbBox.getAttribute('data-has-track')));

		/* fetch call sites of the touched files, byte-counted like the sources.test.js
		 * lock: vinyl.js 0 (new), player.js 5 and nowplaying.js 2 (both = HEAD baseline) */
		var vinylSrc = fs.readFileSync(path.join(JSX_DIR, 'vinyl.js'), 'utf8');
		var fetchVinyl = (vinylSrc.match(/fetch\(/g) || []).length;
		var fetchNp = (fs.readFileSync(NOWPLAYING_PATH, 'utf8').match(/fetch\(/g) || []).length;
		var fetchPb = (fs.readFileSync(PLAYER_PATH, 'utf8').match(/fetch\(/g) || []).length;
		step('vinyl-new-code-adds-zero-fetch-call-sites',
			fetchVinyl === 0 && fetchNp === 2 && fetchPb === 3,
			'vinyl=' + fetchVinyl + ' nowplaying=' + fetchNp + ' player=' + fetchPb);

		/* CSS side, read-file assertions like the ones above: the keyframes, the two
		 * rotating layers, the pause-in-place rule, the reduced-motion fallback and
		 * the size coming from the component variable only (no fixed px for the disc). */
		var cssSrc = fs.readFileSync(path.join(AURIAL, 'css', 'default.css'), 'utf8');
		var kfAt = cssSrc.indexOf('@keyframes ui6-vinyl-spin');
		var kfBlock = kfAt < 0 ? '' : cssSrc.slice(kfAt, kfAt + 200);
		step('vinyl-css-keyframes-spin-to-360deg',
			kfAt >= 0 && /rotate\(0deg\)/.test(kfBlock) && /rotate\(360deg\)/.test(kfBlock),
			'at=' + kfAt);
		var spinRule = cssSrc.match(/\.ui6-vinyl-fig\s*\{[^}]*\}/);
		step('vinyl-css-fig-spins-20s-linear-infinite-like-netease',
			!!spinRule && /animation:\s*ui6-vinyl-spin\s+20s\s+linear\s+infinite/.test(spinRule[0]) &&
			!/1\.8s\s+linear/.test(spinRule[0]),
			spinRule ? spinRule[0].replace(/\s+/g, ' ').slice(0, 110) : 'no rule');
		step('vinyl-css-fig-background-is-community-svg',
			!!spinRule && /background:\s*url\(vinyl-record\.svg\)\s+center\s*\/\s*contain\s+no-repeat/.test(spinRule[0]),
			spinRule ? spinRule[0].replace(/\s+/g, ' ').slice(0, 110) : 'no rule');
		var pauseRule = cssSrc.match(/\.ui6-vinyl\[data-spin="0"\][^}]*\{[^}]*\}/);
		step('vinyl-css-spin0-pauses-in-place',
			!!pauseRule && /animation-play-state:\s*paused/.test(pauseRule[0]),
			pauseRule ? pauseRule[0].replace(/\s+/g, ' ').slice(0, 80) : 'no rule');
		var rmAt = cssSrc.indexOf('prefers-reduced-motion');
		var rmBlock = rmAt < 0 ? '' : cssSrc.slice(rmAt, rmAt + 500);
		step('vinyl-css-reduced-motion-kills-animation',
			rmAt >= 0 && /animation:\s*none/.test(rmBlock), 'at=' + rmAt);
		step('vinyl-css-reduced-motion-fixed-45deg-angle',
			/animation:\s*none;\s*transform:\s*rotate\(45deg\)/.test(rmBlock.replace(/\n\t*/g, ' ')),
			rmBlock.replace(/\s+/g, ' ').slice(0, 110));
		step('vinyl-css-size-from-component-variable',
			/\.ui6-vinyl\s*\{[^}]*width:\s*var\(--ui6-vinyl-size/.test(cssSrc) &&
			/\.ui6-vinyl\s*\{[^}]*height:\s*var\(--ui6-vinyl-size/.test(cssSrc) &&
			/\.ui6-vinyl-fig\s*\{[^}]*width:\s*100%/.test(cssSrc) &&
			/\.ui6-vinyl-fig\s*\{[^}]*height:\s*100%/.test(cssSrc) &&
			/--ui6-vinyl-size/.test(vinylSrc),
			'varInCss=' + /var\(--ui6-vinyl-size/.test(cssSrc) + ' varInJs=' + /--ui6-vinyl-size/.test(vinylSrc));

		/* ---- 4g) occlusion fix: the record must not paint over the badge row, and
		 * the badge row must not sit on the rim of the disc (three rules) ---- */
		step('vinyl-css-cover-box-has-own-stacking-context',
			/\.ui6-vinyl\s*\{[^}]*z-index:\s*0/.test(cssSrc), 'no z-index:0 on .ui6-vinyl');
		var tagsRule = cssSrc.match(/\.ui6-np-cover-tags\s*\{[^}]*\}/);
		step('vinyl-css-cover-tags-moved-out-of-cover-box',
			!!tagsRule && !/position:\s*absolute/.test(tagsRule[0]) &&
			/width:\s*100%/.test(tagsRule[0]),
			tagsRule ? tagsRule[0].replace(/\s+/g, ' ').slice(0, 90) : 'no rule');
		step('vinyl-css-cover-box-has-no-tag-padding',
			/\.ui6-np-cover\s*\{[^}]*padding:\s*0/.test(cssSrc) &&
			/\.ui6-np-cover\[data-cover="0"\]\s*\{[^}]*background:\s*transparent/.test(cssSrc),
			'padding/background');

		/* ---- 4h) 2.0.0: no tonearm at all; badges above, disc below ---- */
		step('vinyl-css-no-tonearm-rules-left',
			!/\.ui6-vinyl-arm/.test(cssSrc) && !/ui6-vinyl-arm/.test(vinylSrc) &&
			!/ui6-vinyl-progress/.test(cssSrc),
			'armInCss=' + /\.ui6-vinyl-arm/.test(cssSrc) + ' armInJs=' + /ui6-vinyl-arm/.test(vinylSrc));
		step('vinyl-css-cover-box-only-holds-disc-clean-background',
			!/\.ui6-np-cover\[data-cover="0"\]\s*\{[^}]*flex-direction:\s*column/.test(cssSrc) &&
			!/\.ui6-np-cover\[data-cover="0"\]\s*\.ui6-np-cover-tags/.test(cssSrc) &&
			/\.ui6-np-cover\[data-cover="0"\]\s*\{[^}]*background:\s*transparent/.test(cssSrc),
			'cover box still has old column/tags rules');
		var npSrcForIcons = fs.readFileSync(NOWPLAYING_PATH, 'utf8');
		step('nowplaying-source-icon-glyph-exists-and-state-pill-styled',
			/hdd outline icon/.test(npSrcForIcons) && !/\bhdd icon\b/.test(npSrcForIcons) &&
			/\.ui6-np-cover-tags \.ui6-state\s*\{/.test(cssSrc) &&
			/\.ui6-np-cover-tags \.icon\s*\{/.test(cssSrc),
			'hdd=' + /hdd outline icon/.test(npSrcForIcons) + ' state=' + /\.ui6-state\s*\{/.test(cssSrc));
		step('vinyl-css-mobile-cover-follows-viewport',
			/\.ui6-np-cover\s*\{[^}]*width:\s*min\(220px,\s*64vw\)/.test(cssSrc) &&
			/\.ui6-np-cover\s*\{[^}]*aspect-ratio:\s*1\s*\/\s*1/.test(cssSrc) &&
			!/width:\s*84px/.test(cssSrc) && /!\.ui6-np-cover-tags/.test(cssSrc) === false,
			'mobile cover not viewport-sized');
		/* 2.0.0: the shipped community image exists in src/css and its hash is in the record */
		var vinylAssetPath = path.join(AURIAL, 'css', 'vinyl-record.svg');
		var vinylAsset = fs.existsSync(vinylAssetPath) ? fs.readFileSync(vinylAssetPath) : null;
		var vinylAssetSha = vinylAsset ? crypto.createHash('sha256').update(vinylAsset).digest('hex') : '';
		step('vinyl-community-asset-exists-in-src-css',
			!!vinylAsset && vinylAsset.length > 1000 &&
			vinylAsset.toString('utf8', 0, 300).indexOf('<svg') >= 0 &&
			vinylAssetSha.length === 64,
			'bytes=' + (vinylAsset ? vinylAsset.length : 0) + ' sha=' + vinylAssetSha);
		step('vinyl-css-points-at-the-community-svg-asset',
			/url\(vinyl-record\.svg\)/.test(cssSrc) &&
			!/vinyl_record\.svg|pinhead/i.test(cssSrc) && !/pinhead/i.test(vinylSrc),
			'css url(vinyl-record.svg) only');
		/* the hand-drawn CSS record layers are gone (selector sweep, both sides) */
		step('vinyl-css_hand_drawn_disc_layers_are_deleted',
			!/ui6-vinyl-disc|ui6-vinyl-sheen|ui6-vinyl-label|ui6-vinyl-spindle|ui6-vinyl-print/.test(cssSrc) &&
			!/ui6-vinyl-arm-bar|ui6-vinyl-arm-pivot/.test(cssSrc) &&
			!/ui6-vinyl-disc|ui6-vinyl-sheen|ui6-vinyl-label|ui6-vinyl-spindle|ui6-vinyl-print/.test(vinylSrc) &&
			!/ui6-vinyl-arm-bar|ui6-vinyl-arm-pivot/.test(vinylSrc),
			'old css-drawn layer selector still present');
		/* 2.0.0: the image carries its own colours -> the old theme colour hooks are gone */
		step('vinyl-colour-variables-removed-with-svg-figures',
			!/--ui6-vinyl-color/.test(cssSrc) && !/--ui6-vinyl-arm-color/.test(cssSrc) &&
			!/--ui6-vinyl-color/.test(vinylSrc) && !/--ui6-vinyl-arm-color/.test(vinylSrc),
			'old colour vars gone');

		/* ---- 4j) 2.0.0: the image layer is in both covers, no arm anywhere; the
		 * progress value stays as a data attribute only ---- */
		step('vinyl-image-layer-in-both-covers-no-arm-anywhere',
			!!rec1 && !!rec1.querySelector('.ui6-vinyl-fig') &&
			!!pbRec && !!pbRec.querySelector('.ui6-vinyl-fig') &&
			!rec1.querySelector('.ui6-vinyl-arm') && !pbRec.querySelector('.ui6-vinyl-arm') &&
			rec1.querySelectorAll('svg').length === 0 && pbRec.querySelectorAll('svg').length === 0,
			'bigFig=' + (!!rec1 && !!rec1.querySelector('.ui6-vinyl-fig')) +
			' smallFig=' + (!!pbRec && !!pbRec.querySelector('.ui6-vinyl-fig')));
		step('vinyl-image-layer-is-a-div-not-svg',
			!!rec1 && rec1.querySelector('.ui6-vinyl-fig').tagName === 'DIV' &&
			!rec1.querySelector('.ui6-vinyl-fig').children.length &&
			!pbRec.querySelector('.ui6-vinyl-arm'),
			'tag=' + (rec1 && rec1.querySelector('.ui6-vinyl-fig') && rec1.querySelector('.ui6-vinyl-fig').tagName));
		var progAttr = rec1 ? rec1.getAttribute('data-progress') : null;
		step('vinyl-progress-kept-as-data-attribute-not-css-var',
			progAttr !== null && Number(progAttr) >= 0 && Number(progAttr) <= 100 &&
			rec1.style.getPropertyValue('--ui6-vinyl-progress') === '' &&
			/vinyl = <VinylCover size=\{220\} spin=\{haveTrack && stateCode == 2\} progress=\{haveTrack \? Math\.round\(percent\) : 0\}/
				.test(fs.readFileSync(NOWPLAYING_PATH, 'utf8')),
			'attr=' + progAttr);

		/* ---- 4l) licence record for the community vinyl image ---- */
		var licPath = path.join(AURIAL, '..', 'LICENSES-ICONS.md');
		var licSrc = fs.existsSync(licPath) ? fs.readFileSync(licPath, 'utf8') : '';
		step('vinyl-license-record-has-cc0-freesvg-77328-date-sha',
			licSrc.length > 200 && /CC0/.test(licSrc) && /Public Domain/.test(licSrc) &&
			/freesvg\.org\/lp-vinyl-record/.test(licSrc) && /77328/.test(licSrc) &&
			licSrc.indexOf('2027-01-01') >= 0 &&
			vinylAssetSha.length === 64 && licSrc.indexOf(vinylAssetSha) >= 0,
			'lic=' + licSrc.length + 'B sha=' + vinylAssetSha);

		/* ---- 4k) Volume bar: the measuring baseline must be the visible TRACK, not
		 * the root. Real-browser measurement (2027-01-01): root 160.000 / track
		 * 113.203 / text 40.797 / gap 6.000 => track is 0.70752 of the root, so a
		 * pointer at the right end of the track used to publish 70.8%. ---- */
		var playerSrc = fs.readFileSync(PLAYER_PATH, 'utf8');
		/* PlayerProgress has a ratioFromEvent of its own (the one this fix copies);
		 * scope the slice to the PlayerVolume class so the assertion is about volume */
		var volClsAt = playerSrc.indexOf('class PlayerVolume extends Component');
		var volFnAt = volClsAt < 0 ? -1 : playerSrc.slice(volClsAt).indexOf('ratioFromEvent(event) {');
		var volFnBlock = (volClsAt < 0 || volFnAt < 0) ? '' :
			playerSrc.slice(volClsAt + volFnAt, volClsAt + volFnAt + 420);
		step('volume-ratio-measures-the-track-ref-not-the-root',
			volClsAt >= 0 && volFnAt >= 0 && /var el = this\.trackRef;/.test(volFnBlock) &&
			/if \(rect\.width <= 0\) return -1;/.test(volFnBlock) &&
			!/document\.querySelector\("\.ui6-volume"\)/.test(playerSrc),
			'clsAt=' + volClsAt + ' fnAt=' + volFnAt);
		step('volume-pct-attribute-shares-the-track-baseline',
			/data-vol-pct=\{Math\.round\(pct\)\}/.test(playerSrc) &&
			/ref=\{\(r\) => \{ this\.trackRef = r; \}\}/.test(playerSrc) &&
			/className="ui6-vol-track"/.test(playerSrc),
			'data-vol-pct/trackRef missing');

		function volRectStub() {
			/* root: left 0 width 160.000; track: left 0 width 113.203 (the measured pair) */
			w.Element.prototype.getBoundingClientRect = function () {
				var cls = (this && this.className) ? String(this.className) : '';
				var isTrack = cls.indexOf('ui6-vol-track') >= 0;
				var width = isTrack ? 113.203 : 160;
				return {x: 0, y: 0, top: 0, left: 0, right: width, bottom: 6,
					width: width, height: 6};
			};
		}
		var origGetRect = w.Element.prototype.getBoundingClientRect;
		var volRec = {got: [], receive: function (ev) { if (ev.event === 'playerVolume') this.got.push(ev.data); }};
		events.subscribe({subscriber: volRec, event: ['playerVolume']});
		volRectStub();
		var volBox = container.querySelector('.ui6-volume');
		var volTrack = volBox ? volBox.querySelector('.ui6-vol-track') : null;
		step('volume-track-node-exists-for-the-ratio', !!volBox && !!volTrack,
			'box=' + !!volBox + ' track=' + !!volTrack);
		if (volTrack) {
			volRec.got = [];
			volTrack.dispatchEvent(new w.MouseEvent('pointerdown', {bubbles: true, clientX: 113.203, clientY: 3}));
			await tick();
			var atRight = volRec.got.length ? volRec.got[volRec.got.length - 1] : -1;
			step('volume-pointer-at-track-right-end-publishes-100pct',
				Math.abs(Number(atRight) - 1) < 0.001,
				'published=' + atRight + ' (root baseline would give 0.70752)');
			volRec.got = [];
			volTrack.dispatchEvent(new w.MouseEvent('pointermove', {bubbles: true, clientX: 56.6, clientY: 3}));
			await tick();
			var atMid = volRec.got.length ? volRec.got[volRec.got.length - 1] : -1;
			step('volume-pointer-at-track-mid-publishes-50pct',
				Math.abs(Number(atMid) - 0.5) < 0.01, 'published=' + atMid);
		} else {
			step('volume-pointer-at-track-right-end-publishes-100pct', false, 'no track node');
			step('volume-pointer-at-track-mid-publishes-50pct', false, 'no track node');
		}
		/* zero-width track (hidden / not laid out) => guard, no command */
		w.Element.prototype.getBoundingClientRect = function () {
			return {x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0};
		};
		if (volTrack) {
			volRec.got = [];
			volTrack.dispatchEvent(new w.MouseEvent('pointermove', {bubbles: true, clientX: 30, clientY: 3}));
			await tick();
			step('volume-zero-width-track-guard-publishes-nothing', volRec.got.length === 0,
				'published=' + volRec.got.join(','));
		} else {
			step('volume-zero-width-track-guard-publishes-nothing', false, 'no track node');
		}
		w.Element.prototype.getBoundingClientRect = origGetRect;
		/* release the drag (pointerdown set PlaybackBar.volDrag, which is what keeps
		 * the server broadcast from overwriting the local volume) */
		if (volTrack) volTrack.dispatchEvent(new w.MouseEvent('pointerup', {bubbles: true, clientX: 56.6, clientY: 3}));
		await tick();
		events.unsubscribe({subscriber: volRec, event: ['playerVolume']});

		/* ---- 4l) volume -1 (output with no volume control): grey + text, drag keeps
		 * working (the drag test above still published while data-vol-na was 0; here
		 * the -1 broadcast only changes the display attributes) ---- */
		sendState({state: 2, elapsedTime: 12, totalTime: 200, currentsongid: 7, queueLength: 3, volume: -1, random: 0});
		await tick();
		var volBox2 = container.querySelector('.ui6-volume');
		var naText = i18nT('volume.uncontrollable');
		var pctText2 = volBox2 && volBox2.querySelector('.ui6-vol-pct') ? volBox2.querySelector('.ui6-vol-pct').textContent : '';
		step('volume-minus1-sets-na-attribute-and-not-controllable-text',
			!!volBox2 && volBox2.getAttribute('data-vol-na') === '1' &&
			pctText2 === naText && !/^\s*\d+%\s*$/.test(pctText2),
			'na=' + (volBox2 && volBox2.getAttribute('data-vol-na')) +
			' text=' + pctText2 + ' want=' + naText);
		step('volume-minus1-state-flag-on-playbackbar', bar.state.volumeNa === true,
			'volumeNa=' + bar.state.volumeNa);
		sendState({state: 2, elapsedTime: 12, totalTime: 200, currentsongid: 7, queueLength: 3, volume: 45, random: 0});
		await tick();
		var volBox3 = container.querySelector('.ui6-volume');
		step('volume-back-to-number-clears-na-and-shows-percent',
			!!volBox3 && volBox3.getAttribute('data-vol-na') === '0' &&
			volBox3.getAttribute('data-vol-pct') === '45' &&
			(volBox3.textContent || '').indexOf('45%') >= 0,
			'na=' + (volBox3 && volBox3.getAttribute('data-vol-na')) +
			' pct=' + (volBox3 && volBox3.getAttribute('data-vol-pct')));
		var i18nVolSrc = fs.readFileSync(path.join(JSX_DIR, '..', 'i18n.js'), 'utf8');
		var enVol = i18nVolSrc.slice(i18nVolSrc.indexOf('const en = {'), i18nVolSrc.indexOf('const zhCN = {'));
		var zhVol = i18nVolSrc.slice(i18nVolSrc.indexOf('const zhCN = {'), i18nVolSrc.indexOf('const dictionaries = {'));
		step('volume-uncontrollable-i18n-key-paired-en-zh',
			enVol.indexOf("'volume.uncontrollable'") >= 0 && zhVol.indexOf("'volume.uncontrollable'") >= 0,
			'en=' + (enVol.indexOf("'volume.uncontrollable'") >= 0) + ' zh=' + (zhVol.indexOf("'volume.uncontrollable'") >= 0));
		step('volume-na-css-desaturates-and-cursor-not-allowed',
			/\.ui6-volume\[data-vol-na="1"\]\s*\{[^}]*cursor:\s*not-allowed/.test(cssSrc) &&
			/\.ui6-volume\[data-vol-na="1"\]\s*\.ui6-vol-track[^}]*\{[^}]*filter:\s*saturate/.test(cssSrc),
			'css missing');

		/* ---- 4m) Loop / single display and what the loop button sends.
		 * Server truth: state broadcast carries repeat = mpd repeat level (0 off /
		 * 1 whole queue / 2 single) and single (mpd <0.19 style). "循环" must read as ON
		 * for repeat>=1 (with the old code repeat==2 displayed as "不循环"), and "单曲"
		 * must read as ON for single==1 OR repeat==2. The loop button sends only 1/0.
		 * Buttons come from the now-playing card mounted on vEvents in 4f). ---- */
		var modeSubs = (vEvents.subscribers['mpdstatus'] || []).filter(function (i) { return classify(i) === 'PlayerModeButton'; });
		var modeByParam = {};
		modeSubs.forEach(function (i) { if (i.props && i.props.param) modeByParam[i.props.param] = i; });
		step('mode-buttons-mounted-repeat-single-consume',
			!!modeByParam.repeat && !!modeByParam.single && !!modeByParam.consume,
			'params=' + Object.keys(modeByParam).join(','));
		function sendModeState(repeat, single) {
			vEvents.publish({event: 'mpdstatus', data: {
				state: 2, currentsongid: 7, elapsedTime: 5, totalTime: 100, volume: 50,
				queueLength: 1, repeat: repeat, single: single, consume: 0, random: 0
			}});
		}
		sendModeState(0, 0); await tick();
		var modeDomOff = vinylBox.querySelector('.ui6-np-modes');
		step('mode-repeat-off-when-repeat-0',
			modeByParam.repeat && modeByParam.repeat.state.active === false &&
			!!modeDomOff && modeDomOff.querySelectorAll('i.red').length === 0,
			'active=' + (modeByParam.repeat && modeByParam.repeat.state.active));
		sendModeState(2, 1); await tick();
		var modeDom2 = vinylBox.querySelector('.ui6-np-modes');
		step('mode-repeat-on-and-single-on-when-repeat-2',
			modeByParam.repeat.state.active === true && modeByParam.single.state.active === true &&
			!!modeDom2 && modeDom2.querySelectorAll('i.red').length === 2,
			'repeat=' + modeByParam.repeat.state.active + ' single=' + modeByParam.single.state.active +
			' red=' + (modeDom2 ? modeDom2.querySelectorAll('i.red').length : -1));
		sendModeState(2, 0); await tick();
		step('mode-single-on-from-repeat-2-alone',
			modeByParam.repeat.state.active === true && modeByParam.single.state.active === true,
			'repeat=' + modeByParam.repeat.state.active + ' single=' + modeByParam.single.state.active);
		sendModeState(1, 0); await tick();
		step('mode-repeat-on-single-off-when-repeat-1',
			modeByParam.repeat.state.active === true && modeByParam.single.state.active === false,
			'repeat=' + modeByParam.repeat.state.active + ' single=' + modeByParam.single.state.active);
		/* loop button, on => off: the ONLY values it may send are 1 and 0 (never 2,
		 * and it never touches single) */
		var sentBefore = sent.length;
		modeByParam.repeat.onClick();
		await tick();
		var loopSent = sent.slice(sentBefore).join('|');
		step('mode-loop-click-from-on-sends-repeat-0-only',
			loopSent === 'MPD_API_TOGGLE_REPEAT,0', 'sent=' + loopSent);
		sendModeState(0, 0); await tick();
		sentBefore = sent.length;
		modeByParam.repeat.onClick();
		await tick();
		loopSent = sent.slice(sentBefore).join('|');
		step('mode-loop-click-from-off-sends-repeat-1-only',
			loopSent === 'MPD_API_TOGGLE_REPEAT,1', 'sent=' + loopSent);
		var modeClsAt = playerSrc.indexOf('export class PlayerModeButton');
		var modeCls = modeClsAt < 0 ? '' : playerSrc.slice(modeClsAt, modeClsAt + 1600);
		step('mode-loop-never-sends-repeat-2-and-never-touches-single',
			modeClsAt >= 0 && !/,2/.test(modeCls) && !/MPD_API_TOGGLE_SINGLE/.test(modeCls) &&
			/sendCommand\(this\.props\.command \+ "," \+ \(this\.state\.active \? 0 : 1\)\);/.test(modeCls) &&
			!/MPD_API_TOGGLE_REPEAT,2/.test(sent.join('|')),
			'clsAt=' + modeClsAt + ' repeatSent=' + sent.filter(function (s) { return /REPEAT/.test(s); }).join('|'));
		step('mode-single-button-stays-independent-toggle-single',
			/command=\{EVENTS\.MPD_API_TOGGLE_SINGLE\} param="single"/.test(
				fs.readFileSync(path.join(JSX_DIR, 'nowplaying.js'), 'utf8')),
			'single wiring missing');
		step('mode-random-untouched-1-and-0',
			/sendCommand\(EVENTS\.MPD_API_TOGGLE_RANDOM \+ ',1'\)/.test(playerSrc) &&
			/sendCommand\(EVENTS\.MPD_API_TOGGLE_RANDOM \+ ',0'\)/.test(playerSrc),
			'random send shape changed');

		/* ---- 4n) Favorites: scroll rule must hit the real nesting, list is paged
		 * in the front end (20 per page + keyboard-reachable "Load more"), the default
		 * folder gets a rename entry, the queue page picks the target folder. ---- */
		var favLayoutRule = cssSrc.match(/\.ui6-fav-card > \.ui6-fav-layout\s*\{[^}]*\}/g) || [];
		var favMainRule = cssSrc.match(/\.ui6-fav-card \.ui6-fav-main\s*\{[^}]*\}/) || [''];
		step('fav-css-scroll-hits-real-nesting',
			favLayoutRule.length >= 1 && favLayoutRule.some(function (r) { return /grid-template-rows:\s*minmax\(0, 1fr\)/.test(r); }) &&
			/overflow:\s*auto/.test(favMainRule[0]) && /min-height:\s*0/.test(favMainRule[0]) &&
			!/\.ui6-fav-card > \.ui6-fav-list\s*\{/.test(cssSrc),
			'layoutRules=' + favLayoutRule.length + ' main=' + favMainRule[0].replace(/\s+/g, ' ').slice(0, 60) +
			' oldSelector=' + (/\.ui6-fav-card > \.ui6-fav-list\s*\{/.test(cssSrc)));
		step('fav-css-base-scroller-on-fav-main',
			/\.ui6-fav-main\s*\{[^}]*min-height:\s*0;[^}]*overflow:\s*auto/.test(cssSrc) &&
			/\.ui6-fav-more\s*\{/.test(cssSrc),
			'base .ui6-fav-main overflow/load-more block');
		step('fav-list-pagination-20-per-page-and-loadmore-button',
			/const FAV_PAGE_SIZE = 20;/.test(appSrc) &&
			/items\.slice\(0, page \* FAV_PAGE_SIZE\)/.test(appSrc) &&
			/data-fav-loadmore="1"/.test(appSrc) &&
			/onClick=\{this\.loadMore\}/.test(appSrc) &&
			/loadMore\(\)\s*\{/.test(appSrc) &&
			/<button className="ui basic button ui6-fav-loadmore" type="button"/.test(appSrc),
			'page size/slice/button/loadMore');
		step('fav-list-data-attributes-for-page-and-shown',
			/data-page=\{page\} data-shown=\{shown\.length\} data-pagesize=\{FAV_PAGE_SIZE\}/.test(appSrc),
			'data attrs missing');
		var opsGuarded = /String\(f\.id\) !== 'default'\s*\?\s*\(\s*<span className="ui6-fav-folder-ops">/.test(appSrc);
		var deleteGuarded = /String\(f\.id\) !== 'default'\s*\?\s*\(\s*<button className="ui mini basic red button"/.test(appSrc);
		step('fav-default-folder-gets-rename-only',
			!opsGuarded && deleteGuarded &&
			/<span className="ui6-fav-folder-ops">/.test(appSrc) &&
			/self\.startRename\(f\)/.test(appSrc),
			'opsGuarded=' + opsGuarded + ' deleteGuarded=' + deleteGuarded);
		step('fav-loadmore-i18n-key-paired-en-zh',
			enVol.indexOf("'fav.loadMore'") >= 0 && zhVol.indexOf("'fav.loadMore'") >= 0 &&
			/t\('fav\.loadMore'\)/.test(appSrc),
			'en=' + (enVol.indexOf("'fav.loadMore'") >= 0) + ' zh=' + (zhVol.indexOf("'fav.loadMore'") >= 0));
		var queueSrc = fs.readFileSync(path.join(JSX_DIR, 'queue.js'), 'utf8');
		step('fav-queue-page-folder-picker-passes-folder-to-store',
			/data-fav-folder-select="1"/.test(queueSrc) &&
			/onChange=\{this\.onFavFolderSelect\}/.test(queueSrc) &&
			/toggleFavorite\(item, folder\)/.test(queueSrc) &&
			/isFavorite\(favItemOf\(track\), favFolder\)/.test(queueSrc) &&
			/subscribeFolders\(this\.onFolders\)/.test(queueSrc) &&
			/getFolders, subscribeFolders/.test(queueSrc),
			'queue picker wiring');
		step('fav-queue-picker-reuses-search-page-classes',
			/ui6-res-batch ui6-q-favbar/.test(queueSrc) && /ui6-res-favfolder ui6-q-favfolder/.test(queueSrc) &&
			/\.ui6-q-favbar\s*\{/.test(cssSrc),
			'class reuse missing');

		/* ---- 4z) S3b（2027-01-02）：队列卡的 stale 行标记 A/B/C + 换链命令串逐字形状 ----
		 * 队列数据由 fakeFetch 的 queuePayload 给；换链请求由 queue.js 发给常驻 Sources 实例
		 * （本测不挂 Sources），取链结果由这里喂回去；标记与命令串都从真实挂载的 DOM/WS 桶里读。 */
		var queueBox = w.document.createElement('div');
		queueBox.id = 'queue-box';
		w.document.body.appendChild(queueBox);
		queuePayload = [STALE_ROW, NOMINT_ROW, CLEAN_ROW];
		MINT.resetLedger();
		MINT.mintWrite({title: 'Cold Day', artist: 'Jay', duration: 245, provider: 'kuwo', mid: '19534406', key: 'kuwo'});
		var mintRefetchEvents = [];
		var mintRefetchSub = {event: ['mintRefetch'], subscriber: {receive: function (e) { mintRefetchEvents.push(e.data); }}};
		events.subscribe(mintRefetchSub);
		var sentBeforeQueueMount = sent.length;
		render(h(PlayerQueue, {events: events, subsonic: subsonic, filter: ''}), queueBox);
		var sentAtQueueMount = sent.slice(sentBeforeQueueMount);
		for (var t3 = 0; t3 < 5; t3++) { await tick(); }
		var srow7 = queueBox.querySelector('[data-queue-sid="7"]');
		var srow8 = queueBox.querySelector('[data-queue-sid="8"]');
		var srow9 = queueBox.querySelector('[data-queue-sid="9"]');
		step('stale-row-renders-refetching-marker-B',
			!!srow7 && srow7.getAttribute('data-stale') === '1' &&
			srow7.getAttribute('data-stale-state') === 'refetching' &&
			!!srow7.querySelector('.ui6-q-stale-refetching'),
			srow7 ? ('stale=' + srow7.getAttribute('data-stale') + ' state=' + srow7.getAttribute('data-stale-state')) : 'row7 missing');
		step('stale-nomint-row-renders-manual-marker-C',
			!!srow8 && srow8.getAttribute('data-stale-state') === 'manual' &&
			!!srow8.querySelector('.ui6-q-stale-manual'),
			srow8 ? ('state=' + srow8.getAttribute('data-stale-state')) : 'row8 missing');
		step('fresh-row-renders-no-stale-badge',
			!!srow9 && srow9.getAttribute('data-stale') === '0' && srow9.querySelectorAll('.ui6-q-stale').length === 0,
			srow9 ? ('stale=' + srow9.getAttribute('data-stale') + ' badges=' + srow9.querySelectorAll('.ui6-q-stale').length) : 'row9 missing');
		var noteEl = queueBox.querySelector('[data-stale-note="1"]');
		/* 一行提示只有一条：两条过期行里后处理的（记账本没记的那条）把前一条的提示顶掉，
		 * 这里只要求"有可见提示"，带歌名的提示在 ack 那一步验。 */
		step('stale-note-line-visible-in-queue-card',
			!!noteEl && noteEl.textContent.length > 0,
			'note=' + (noteEl ? noteEl.textContent : 'none'));
		step('refetch-request-carries-the-mint-entry',
			mintRefetchEvents.length === 1 && mintRefetchEvents[0].sid === 7 &&
			!!mintRefetchEvents[0].entry && mintRefetchEvents[0].entry.mid === '19534406' &&
			mintRefetchEvents[0].entry.provider === 'kuwo',
			'events=' + JSON.stringify(mintRefetchEvents.map(function (e) { return e.sid; })));

		/* 成功半边：喂回 mintRefetchResult ⇒ queue.js 发 MPD_API_UPDATE_URL（url 里带逗号，逐字不过滤） */
		var sentBeforeSwap = sent.length;
		events.publish({event: 'mintRefetchResult', data: {sid: 7, name: 'Cold Day', ok: true, url: STALE_URL, error: ''}});
		for (var t4 = 0; t4 < 2; t4++) { await tick(); }
		var swapCmd = 'MPD_API_UPDATE_URL,7,' + STALE_URL;
		step('update-url-command-sent-verbatim-with-commas-in-url',
			sent.slice(sentBeforeSwap).indexOf(swapCmd) >= 0,
			'sent=' + JSON.stringify(sent.slice(sentBeforeSwap)));

		/* 服务端 ack（type=update_url ok=true）⇒ 行标记清掉 + 一条可见提示（文案走现成 i18n 键）。
		 * 提示走 app.js 的 Messages，本文件把 app.js 桩掉了 ⇒ 这里临时换一只记录用壳，跑完还原。 */
		var appExports = require.cache[APP_PATH].exports;
		var origToast = appExports.Messages.message;
		var toasts = [];
		appExports.Messages.message = function (ev, text, type) { toasts.push(String(text) + '|' + type); };
		events.publish({event: 'mpdMessage', data: {type: 'update_url', ok: true, queue_sid: 7}});
		queuePayload = [{queue_sid: 7, title: 'Cold Day', artist: 'Jay', duration: 245, stale: 0, url: '/clean.mp3'}];
		events.publish({event: 'playerEnqueued'});
		for (var t5 = 0; t5 < 3; t5++) { await tick(); }
		var srow7b = queueBox.querySelector('[data-queue-sid="7"]');
		var noteAfterAck = queueBox.querySelector('[data-stale-note="1"]');
		var okToast = i18nT('stale.refetchOk', {name: 'Cold Day'}) + '|success';
		step('update-url-ack-clears-row-marker-and-says-so',
			!!srow7b && srow7b.querySelectorAll('.ui6-q-stale').length === 0 &&
			srow7b.getAttribute('data-stale') === '0' && toasts.indexOf(okToast) >= 0 &&
			!!noteAfterAck && noteAfterAck.textContent.indexOf('Cold Day') >= 0,
			'state=' + (srow7b ? srow7b.getAttribute('data-stale-state') : 'gone') + ' toasts=' + JSON.stringify(toasts) +
			' note=' + (noteAfterAck ? noteAfterAck.textContent : 'none'));

		/* 失败半边：同一条取链结果回成 ok=false ⇒ 标记 C（failed）、不发命令、给可见提示 */
		var sentBeforeFail = sent.length;
		events.publish({event: 'mintRefetchResult', data: {sid: 7, name: 'Cold Day', ok: false, url: '', error: 'kw refused'}});
		for (var t6 = 0; t6 < 2; t6++) { await tick(); }
		var row7c = queueBox.querySelector('[data-queue-sid="7"]');
		var failToast = i18nT('stale.refetchFailed', {name: 'Cold Day', error: 'kw refused'}) + '|error';
		step('failed-refetch-keeps-c-marker-and-sends-no-command',
			sent.slice(sentBeforeFail).length === 0 &&
			!!row7c && row7c.getAttribute('data-stale-state') === 'failed' &&
			!!row7c.querySelector('.ui6-q-stale-failed') && toasts.indexOf(failToast) >= 0,
			'sent=' + JSON.stringify(sent.slice(sentBeforeFail)) + ' state=' + (row7c ? row7c.getAttribute('data-stale-state') : 'gone') +
			' toasts=' + JSON.stringify(toasts));
		appExports.Messages.message = origToast;

		step('queue-mount-sends-no-mpd-command-by-itself',
			sentAtQueueMount.length === 0,
			'sent=' + JSON.stringify(sentAtQueueMount));

		/* 2.0.0: stale row whose source is NOT in localStorage but IS in the server
		 * book (another browser / after clearing local storage) -> GET /api/mint-book
		 * by fingerprint, import it, then emit mintRefetch for the same sid. */
		var serverRow = {queue_sid: 10, title: 'Server Only Song', artist: 'Server Artist', duration: 123, stale: 1, url: '/api/proxy?u=zz'};
		queuePayload = [serverRow];
		stubPayloads['/api/mint-book GET'] = {
			ok: true,
			entry: {fp: 'Server Only Song\tServer Artist\t123', title: 'Server Only Song',
				artist: 'Server Artist', duration: 123, provider: 'kuwo', mid: '555555',
				key: 'kuwo', recordId: '', quality: '', headers: 'kw', use: 1767225600050}
		};
		var serverBox = w.document.createElement('div');
		w.document.body.appendChild(serverBox);
		var fetchBeforeServer = fetchCalls.length;
		var eventsBeforeServer = mintRefetchEvents.length;
		render(h(PlayerQueue, {events: events, subsonic: subsonic, filter: ''}), serverBox);
		for (var t7 = 0; t7 < 8; t7++) { await tick(); }
		var srvLookup = fetchCalls.slice(fetchBeforeServer).some(function (f) {
			return f.method === 'GET' && String(f.url).indexOf('/api/mint-book?fp=') === 0 &&
				decodeURIComponent(String(f.url).split('?fp=')[1]) === 'Server Only Song\tServer Artist\t123';
		});
		var srvEvents = mintRefetchEvents.slice(eventsBeforeServer).filter(function (e) { return e && e.sid === 10; });
		var srvLocal = MINT.mintLookup('Server Only Song', 'Server Artist', 123);
		step('stale-row-with-empty-local-book-uses-server-book-then-refetches',
			srvLookup && srvEvents.length === 1 && !!srvEvents[0].entry &&
			srvEvents[0].entry.mid === '555555' && srvEvents[0].entry.provider === 'kuwo' &&
			!!srvLocal && srvLocal.mid === '555555',
			'lookup=' + srvLookup + ' events=' + JSON.stringify(srvEvents.map(function (e) { return e.sid; })) +
			' local=' + JSON.stringify(srvLocal));

		/* ---- 5) 原型恢复 ---- */
		Object.keys(protoWrap).forEach(function (lab) {
			protoWrap[lab].ctor.prototype.setState = protoWrap[lab].orig;
		});
		var restored = Object.keys(protoWrap).every(function (lab) {
			return protoWrap[lab].ctor.prototype.setState === protoWrap[lab].orig;
		});
		step('prototype-setState-restored', restored, 'not restored');

		/* ---- 汇总 / 测量模式 ---- */
		restoreConsole();
		if (MEASURE) {
			console.log('RENDER-MEASURE compiledFiles=' + compiled +
				' Player=' + countOf('Player') + ' PlayerProgress=' + countOf('PlayerProgress') +
				' PlayToggle=' + countOf('PlayerPlayToggleButton') + ' Stop=' + countOf('PlayerStopButton') +
				' Next=' + countOf('PlayerNextButton') + ' Prior=' + countOf('PlayerPriorButton') +
				' PlaybackBar=' + countOf('PlaybackBar'));
		}
		console.log('RENDER-TEST passed=' + passed + ' failed=' + failed);
		if (failed > 0) process.exit(1);
	})();
}

if (require.main === module) {
	main().catch(function (e) {
		out('FAIL harness-threw: ' + (e && e.message));
		out((e && e.stack) ? e.stack.split('\n').slice(0, 8).join('\n') : '');
		out('RENDER-TEST passed=' + passed + ' failed=' + (failed + 1));
		process.exit(1);
	});
}
