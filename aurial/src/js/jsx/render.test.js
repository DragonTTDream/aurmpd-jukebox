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
