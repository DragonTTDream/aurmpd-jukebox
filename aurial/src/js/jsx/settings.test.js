#!/usr/bin/env node
/*
 * 端口设置卡自查（2026-12-31）——离线、node 直跑、零依赖、不用 jsdom：
 *     node aurial/src/js/jsx/settings.test.js
 * 末行必须 `SETTINGS-TEST passed=<N> failed=0`；failed>0 时 exit(1)。
 *
 * 覆盖：
 *   1 settingsStore 请求形状：GET 的 URL/方法；POST 的 URL/方法/头/body 逐字 {"port":8600}
 *   2 校验规则 validatePort：1023 / 65536 / 6600 / "86xx" / 空串 ⇒ 拒绝；1024 / 8600 / 65535 ⇒ 通过
 *   3 i18n 键成对：从 i18n.js 源码切出 en 与 zhCN 两块，本次新增的每个键两边都必须在
 *   3b B1/B4（出声设备开关 + 交叉淡变开关）新增的 11 个键同样成对，且每个键都被 settings.js 引用
 *   3c wsProtocol.js 里三条命令名与两个 WS 事件名逐字节存在（名字取证 mpd_client.h:68,69,73 与 mpd_client.c:1495）
 *   4 源码不变式：app.js 不再有写死的 `const JUKEBOX_PORT = 8600`（只许带注释的回退常量出现一次）；
 *      app.js 那一行用 this.state.port；settings.js 引用 restart-needed 键
 *   5 !r.ok 走失败分支：mock 返回 400 ⇒ savePort 的 promise 必须 reject（并把服务端 error 带出来）
 *   6 fetchPort 归一化：saved=0 时 restart_needed=false；saved!=effective 时 restart_needed=true
 *
 * mock：global.fetch 记录 {url, method, rawBody, headers} 并返回可控 payload；
 *       400 场景用 httpFail 开关（ok=false, status=400, json() 给出 {"error":...}）。
 */

var fs = require('fs');
var path = require('path');
var store = require('./settingsStore');

var passed = 0;
var failed = 0;

function step(name, cond, detail) {
	if (cond) { passed++; console.log('ok ' + name); }
	else { failed++; console.log('FAIL ' + name + (detail ? ': ' + detail : '')); }
}

var calls = [];
var currentPayload = null;
var httpFail = null;

global.fetch = function (url, opts) {
	var raw = (opts && opts.body) ? String(opts.body) : null;
	calls.push({
		url: String(url),
		method: (opts && opts.method) || 'GET',
		rawBody: raw,
		headers: (opts && opts.headers) || {}
	});
	if (httpFail) {
		return Promise.resolve({
			ok: false,
			status: httpFail.status,
			json: function () { return Promise.resolve(httpFail.body); }
		});
	}
	return Promise.resolve({
		ok: true,
		status: 200,
		json: function () { return Promise.resolve(currentPayload); }
	});
};

function lastCall() { return calls[calls.length - 1]; }

function block(src, startMark, endMark) {
	var a = src.indexOf(startMark);
	var b = src.indexOf(endMark, a + 1);
	if (a < 0 || b < 0) return '';
	return src.slice(a, b);
}

// B1 出声设备开关 + B4 交叉淡变开关（2026-12-31）新增的键：en 与 zhCN 必须成对，且都要被 settings.js 用到
var B14_KEYS = [
	'settings.outputs',
	'settings.outputsEmpty',
	'settings.outputOn',
	'settings.outputOff',
	'settings.outputToggle',
	'settings.crossfade',
	'settings.cfOff',
	'settings.cfSec',
	'settings.cfSetting',
	'settings.cfUnknown',
	'settings.crossfadeHint'
];

// 前端要发的三条命令 + 要消费的两个事件名（逐字节 = 服务端词表）
var B14_CMDS = [
	'MPD_API_GET_OUTPUTS',
	'MPD_API_TOGGLE_OUTPUT',
	'MPD_API_TOGGLE_CROSSFADE'
];
var B14_TYPES = ['outputnames', 'outputs'];

var NEW_KEYS = [
	'settings.portSection',
	'settings.port',
	'settings.portPlaceholder',
	'settings.portHint',
	'settings.portBadRange',
	'settings.portBadMpd',
	'settings.portRestartNeeded',
	'settings.portSavedOk',
	'settings.portLoadFailed',
	'settings.portSaveFailed',
	'settings.portEffective',
	'settings.portSavedLabel'
];

async function main() {
	/* ---- 1. 请求形状 ---- */
	currentPayload = {ok: true, saved: 8600, effective: 9100, restart_needed: true, source: 'config'};
	var got = await store.fetchPort();
	step('fetch-port-get-url-and-method',
		lastCall().url === '/api/settings/port' && lastCall().method === 'GET' && lastCall().rawBody === null,
		JSON.stringify(lastCall()));
	step('fetch-port-payload-normalized',
		got.saved === 8600 && got.effective === 9100 && got.restart_needed === true && got.source === 'config',
		JSON.stringify(got));
	currentPayload = {ok: true, saved: 9000, effective: 9000, restart_needed: true, source: 'config'};
	var gEq = await store.fetchPort();
	step('fetch-port-restart-needed-false-when-equal',
		gEq.saved === 9000 && gEq.effective === 9000 && gEq.restart_needed === false, JSON.stringify(gEq));

	currentPayload = {ok: true, saved: true, effective: 8600, restart_needed: false, source: 'config'};
	var savedRes = await store.savePort(8600);
	var c = lastCall();
	step('save-port-post-url-and-method',
		c.url === '/api/settings/port' && c.method === 'POST', JSON.stringify(c));
	step('save-port-body-verbatim', c.rawBody === '{"port":8600}', String(c.rawBody));
	step('save-port-content-type-json',
		c.headers['Content-Type'] === 'application/json', JSON.stringify(c.headers));
	step('save-port-returns-server-shape',
		savedRes && savedRes.ok === true && savedRes.saved === true && savedRes.effective === 8600,
		JSON.stringify(savedRes));

	/* ---- 2. 校验规则 ---- */
	step('validate-rejects-1023', store.validatePort('1023') !== '', 'accepted');
	step('validate-rejects-65536', store.validatePort('65536') !== '', 'accepted');
	step('validate-rejects-6600', store.validatePort('6600') !== '', 'accepted');
	step('validate-rejects-86xx', store.validatePort('86xx') !== '', 'accepted');
	step('validate-rejects-empty', store.validatePort('') !== '', 'accepted');
	step('validate-accepts-1024', store.validatePort('1024') === '', 'rejected');
	step('validate-accepts-8600', store.validatePort('8600') === '', 'rejected');
	step('validate-accepts-65535', store.validatePort('65535') === '', 'rejected');
	step('validate-6600-says-mpd-key', store.validatePort('6600') === 'settings.portBadMpd', store.validatePort('6600'));
	step('validate-range-says-range-key', store.validatePort('1023') === 'settings.portBadRange', store.validatePort('1023'));

	/* ---- 3. i18n 键成对 ---- */
	var i18nSrc = fs.readFileSync(path.join(__dirname, '..', 'i18n.js'), 'utf8');
	var enBlock = block(i18nSrc, "const en = {", "const zhCN = {");
	var zhBlock = block(i18nSrc, "const zhCN = {", "const dictionaries = {");
	step('i18n-blocks-found', enBlock.length > 100 && zhBlock.length > 100,
		'en=' + enBlock.length + ' zh=' + zhBlock.length);
	var enMissing = [], zhMissing = [];
	for (var i = 0; i < NEW_KEYS.length; i++) {
		if (enBlock.indexOf("'" + NEW_KEYS[i] + "'") < 0) enMissing.push(NEW_KEYS[i]);
		if (zhBlock.indexOf("'" + NEW_KEYS[i] + "'") < 0) zhMissing.push(NEW_KEYS[i]);
	}
	step('i18n-new-keys-paired-en-zh',
		enMissing.length === 0 && zhMissing.length === 0 && NEW_KEYS.length === 12,
		'enMissing=' + enMissing.join(',') + ' zhMissing=' + zhMissing.join(','));

	/* ---- 3b/3c. B1 出声设备 + B4 交叉淡变：键成对 / 键被引用 / 命令名逐字节 ---- */
	var sSrc = fs.readFileSync(path.join(__dirname, 'settings.js'), 'utf8');
	var b14EnMissing = [], b14ZhMissing = [], b14Unused = [];
	for (var b = 0; b < B14_KEYS.length; b++) {
		if (enBlock.indexOf("'" + B14_KEYS[b] + "'") < 0) b14EnMissing.push(B14_KEYS[b]);
		if (zhBlock.indexOf("'" + B14_KEYS[b] + "'") < 0) b14ZhMissing.push(B14_KEYS[b]);
		if (sSrc.indexOf("'" + B14_KEYS[b] + "'") < 0) b14Unused.push(B14_KEYS[b]);
	}
	step('i18n-b14-keys-paired-en-zh',
		b14EnMissing.length === 0 && b14ZhMissing.length === 0 && B14_KEYS.length === 11,
		'enMissing=' + b14EnMissing.join(',') + ' zhMissing=' + b14ZhMissing.join(','));
	step('i18n-b14-keys-all-referenced-by-settings',
		b14Unused.length === 0, 'unused=' + b14Unused.join(','));

	var wsSrc = fs.readFileSync(path.join(__dirname, '..', 'wsProtocol.js'), 'utf8');
	var wsMissing = [];
	for (var w2 = 0; w2 < B14_CMDS.length; w2++) {
		if (wsSrc.indexOf("'" + B14_CMDS[w2] + "'") < 0) wsMissing.push('cmd ' + B14_CMDS[w2]);
	}
	for (var t2 = 0; t2 < B14_TYPES.length; t2++) {
		if (wsSrc.indexOf("'" + B14_TYPES[t2] + "'") < 0) wsMissing.push('type ' + B14_TYPES[t2]);
	}
	step('wsprotocol-declares-b14-cmds-and-types', wsMissing.length === 0, 'missing=' + wsMissing.join(','));

	var sendMissing = [];
	for (var s2 = 0; s2 < B14_CMDS.length; s2++) {
		if (sSrc.indexOf('EVENTS.' + B14_CMDS[s2]) < 0) sendMissing.push(B14_CMDS[s2]);
	}
	step('settings-js-sends-all-three-b14-commands',
		sendMissing.length === 0, 'missing=' + sendMissing.join(','));
	step('settings-js-output-flip-carries-id-and-0-or-1',
		/MPD_API_TOGGLE_OUTPUT \+ ',' \+ o\.id \+ ',' \+ next/.test(sSrc) &&
		/var next = \(o\.enabled \? 0 : 1\);/.test(sSrc),
		'flip shape not found');
	step('settings-js-crossfade-presets-are-0-2000-5000-10000',
		/const CROSSFADE_PRESETS = \[0, 2000, 5000, 10000\];/.test(sSrc) &&
		/MPD_API_TOGGLE_CROSSFADE \+ ',' \+ ms/.test(sSrc),
		'presets/set-value shape not found');
	step('settings-js-reads-crossfade-from-state-broadcast',
		sSrc.indexOf('EVENTS.STATE') >= 0 && /msg\.data\.crossfade/.test(sSrc),
		'no crossfade consumer');
	var fetchSites = (sSrc.match(/fetch\(/g) || []).length;
	step('settings-js-fetch-call-sites-stay-zero', fetchSites === 0, 'fetch( count=' + fetchSites);

	/* ---- 4. 源码不变式 ---- */
	var appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
	var settingsSrc = fs.readFileSync(path.join(__dirname, 'settings.js'), 'utf8');
	step('app-js-has-no-hardcoded-JUKEBOX_PORT-8600',
		!/const\s+JUKEBOX_PORT\s*=\s*8600/.test(appSrc), 'found hardcoded const');
	var fb = appSrc.match(/const\s+JUKEBOX_PORT_FALLBACK\s*=\s*8600;/g) || [];
	step('app-js-fallback-constant-appears-once', fb.length === 1, 'count=' + fb.length);
	step('app-js-fallback-constant-has-comment',
		/\/\/[^\n]*(回退|fallback)[^\n]*\n[\s\S]{0,400}?JUKEBOX_PORT_FALLBACK\s*=\s*8600/.test(appSrc),
		'no comment before the fallback const');
	step('app-js-port-line-uses-state',
		/t\('panel\.output\.http',\s*\{\s*port:\s*this\.state\.port\s*\}\)/.test(appSrc), 'not using state.port');
	step('app-js-fetches-effective-port',
		/fetchPort\(\)/.test(appSrc) && /p\.effective/.test(appSrc), 'no fetchPort effective usage');
	step('settings-js-references-restart-needed-key',
		settingsSrc.indexOf('settings.portRestartNeeded') >= 0, 'key reference missing');
	step('settings-js-uses-text-input-not-number',
		/name="portInput"[^>]*type="text"/.test(settingsSrc.replace(/\s+/g, ' ')) &&
		settingsSrc.indexOf('type="number"') < 0, 'input shape');
	step('settings-js-guards-request-on-validation',
		/validatePort\(/.test(settingsSrc) && /savePort\(/.test(settingsSrc), 'validate/save missing');

	/* ---- 5. !r.ok 走失败分支 ---- */
	httpFail = {status: 400, body: {ok: false, error: 'port must be 1024-65535 and must not be 6600 (mpd\'s own port)'}};
	var rejected = false, reason = '';
	await store.savePort(6600).then(function () {
		rejected = false;
	}, function (err) {
		rejected = true;
		reason = err && err.message ? err.message : String(err);
	});
	httpFail = null;
	step('save-port-400-rejects-promise', rejected === true, 'promise resolved');
	step('save-port-400-carries-server-error',
		reason.indexOf('6600') >= 0, reason);

	var getRejected = false;
	httpFail = {status: 500, body: {}};
	await store.fetchPort().then(function () { getRejected = false; }, function () { getRejected = true; });
	httpFail = null;
	step('fetch-port-non-ok-rejects-promise', getRejected === true, 'promise resolved');

	/* ---- 6. 归一化细节 ---- */
	currentPayload = {ok: true, saved: 0, effective: 8600, restart_needed: false, source: 'default'};
	var g2 = await store.fetchPort();
	step('fetch-port-no-saved-value-means-default-source',
		g2.saved === 0 && g2.effective === 8600 && g2.restart_needed === false && g2.source === 'default',
		JSON.stringify(g2));
	currentPayload = {ok: true, saved: 9100, effective: 8600, restart_needed: true, source: 'config'};
	var g3 = await store.fetchPort();
	step('fetch-port-restart-needed-true-when-differs',
		g3.saved === 9100 && g3.effective === 8600 && g3.restart_needed === true, JSON.stringify(g3));

	/* 非浏览器（无 fetch）时不炸 */
	var savedFetch = global.fetch;
	global.fetch = undefined;
	var g4 = await store.fetchPort();
	var r4 = null;
	await store.savePort(8600).then(function () { r4 = 'resolved'; }, function () { r4 = 'rejected'; });
	global.fetch = savedFetch;
	step('no-fetch-fetchport-resolves-with-default', g4.effective === 8600 && g4.saved === 0, JSON.stringify(g4));
	step('no-fetch-saveport-rejects', r4 === 'rejected', String(r4));

	/* ---- 7. B8/B5/B6（2027-01-01）：契约表逐字节 + 三个新 store 的请求形状 ---- */
	var capStore = require('./capabilityStore');
	var bmStore = require('./bookmarkStore');
	var lyStore = require('./localLyricStore');
	var API = require('../api.js').API;

	var pathsSrc = fs.readFileSync(path.resolve(__dirname, '../../../../src/api_paths.h'), 'utf8');
	var pairRe = /constexpr const char \*([A-Z0-9_]+)\s*=\s*"([^"]*)"/g;
	/* 两个带 '*' 的常量在前端是前缀（末尾 '*' 写作 '/'，后端按 mg_match 的 '*' 通配匹配）：
	   这是既有约定（api.js:28,30 的注释），其余常量必须逐字节相等。 */
	var STAR_PAIRS = {API_QUEUE_ADD_STAR: 'QUEUE_ADD', API_QUEUE_REPLACE_STAR: 'QUEUE_REPLACE'};
	var pair, pairs = 0, apiMiss = [];
	while ((pair = pairRe.exec(pathsSrc)) !== null) {
		pairs++;
		var key = STAR_PAIRS[pair[1]] || pair[1].replace(/^API_/, '');
		var expect = pair[2];
		if (STAR_PAIRS[pair[1]]) {
			/* 后端常量以 '*' 结尾（mg_match 通配），前端是通配之前的前缀：逐字节 = 去掉末尾 '*' */
			if (expect.charAt(expect.length - 1) !== '*') { apiMiss.push(pair[1] + ' backend suffix is not *'); continue; }
			expect = expect.substring(0, expect.length - 1);
		}
		if (API[key] !== expect) apiMiss.push(pair[1] + '->' + key + '=' + JSON.stringify(API[key]) + ' vs ' + JSON.stringify(expect));
	}
	/* 计数锁 20 -> 21 -> 22 -> 23：2027-01-02 服务端新增 API_SETTINGS_CACHE，
	   2.0.0 服务端新增 API_SETTINGS_LOCAL_LIBRARY、API_FS_DIRS、API_MINT_BOOK（src/api_paths.h），
	   逐字节对拍一条不减，只把"常量条数"跟着契约表走；少一条依旧红。 */
	step('api-paths-h-constants-all-match-api-js-byte-for-byte',
		pairs === 24 && apiMiss.length === 0, 'constants=' + pairs + ' mismatch=' + apiMiss.join(','));
	step('cache-endpoint-in-server-route-table',
		API.SETTINGS_CACHE === '/api/settings/cache' &&
		pathsSrc.indexOf('API_SETTINGS_CACHE') >= 0 &&
		fs.readFileSync(path.resolve(__dirname, '../../../../src/http_server.cpp'), 'utf8')
			.indexOf('{API_SETTINGS_CACHE,') >= 0,
		JSON.stringify([API.SETTINGS_CACHE, 'api_paths.h=' + (pathsSrc.indexOf('API_SETTINGS_CACHE') >= 0)]));
	step('three-new-endpoints-are-in-the-contract-table',
		API.CAPABILITIES === '/api/capabilities' && API.LYRICS_LOCAL === '/api/lyrics/local' && API.BOOKMARK === '/api/bookmark',
		JSON.stringify([API.CAPABILITIES, API.LYRICS_LOCAL, API.BOOKMARK]));
	var httpSrcEarly = fs.readFileSync(path.resolve(__dirname, '../../../../src/http_server.cpp'), 'utf8');
	step('local-library-endpoint-in-contract-and-route-table',
		API.SETTINGS_LOCAL_LIBRARY === '/api/settings/local-library' &&
		pathsSrc.indexOf('API_SETTINGS_LOCAL_LIBRARY') >= 0 &&
		httpSrcEarly.indexOf('{API_SETTINGS_LOCAL_LIBRARY,') >= 0 &&
		httpSrcEarly.indexOf('mg_str(API_SETTINGS_LOCAL_LIBRARY)') >= 0,
		JSON.stringify([API.SETTINGS_LOCAL_LIBRARY]));
	var llStore = require('./localLibraryStore');
	step('local-library-store-fetches-and-saves-dir',
		typeof llStore.fetchLocalLibrary === 'function' && typeof llStore.saveLocalLibrary === 'function' &&
		llStore.fetchLocalLibrary.toString().indexOf('SETTINGS_LOCAL_LIBRARY') >= 0 &&
		llStore.saveLocalLibrary.toString().indexOf('SETTINGS_LOCAL_LIBRARY') >= 0,
		'fetch/save present');
	step('local-library-settings-ui-block-exists',
		fs.readFileSync(path.resolve(__dirname, './settings.js'), 'utf8').indexOf('ui6-local-library-block') >= 0 &&
		fs.readFileSync(path.resolve(__dirname, './settings.js'), 'utf8').indexOf('saveLocalLibClick') >= 0,
		'settings block present');
	step('local-library-dir-picker-endpoint-and-store',
		API.FS_DIRS === '/api/fs/dirs' &&
		typeof llStore.fetchDirs === 'function' &&
		llStore.fetchDirs.toString().indexOf('FS_DIRS') >= 0 &&
		httpSrcEarly.indexOf('{API_FS_DIRS,') >= 0 && httpSrcEarly.indexOf('mg_str(API_FS_DIRS)') >= 0,
		JSON.stringify([API.FS_DIRS]));
	step('local-library-dir-picker-ui-exists',
		fs.readFileSync(path.resolve(__dirname, './settings.js'), 'utf8').indexOf('ui6-dirbrowser') >= 0 &&
		fs.readFileSync(path.resolve(__dirname, './settings.js'), 'utf8').indexOf('openDirBrowser') >= 0 &&
		fs.readFileSync(path.resolve(__dirname, './settings.js'), 'utf8').indexOf('dirBrowserChoose') >= 0,
		'picker ui present');

	var httpSrc = fs.readFileSync(path.resolve(__dirname, '../../../../src/http_server.cpp'), 'utf8');
	step('server-route-table-lists-the-three-new-endpoints',
		httpSrc.indexOf('{API_CAPABILITIES,') >= 0 && httpSrc.indexOf('{API_LYRICS_LOCAL,') >= 0 &&
		httpSrc.indexOf('{API_BOOKMARK,') >= 0, 'kApiRoutes entries missing');
	step('server-dispatch-branches-match-the-contract-table',
		httpSrc.indexOf('mg_str(API_CAPABILITIES)') >= 0 && httpSrc.indexOf('mg_str(API_LYRICS_LOCAL)') >= 0 &&
		httpSrc.indexOf('mg_str(API_BOOKMARK)') >= 0, 'dispatch branches missing');

	currentPayload = {ok: true, version: '1.1.0', endpoints: [
		{method: 'GET', path: '/api/hello', pattern: false},
		{method: 'POST', path: '/api/queue/add/*', pattern: true}
	], ws_commands: ['MPD_API_SET_PLAY', 'MPD_API_GET_OUTPUTS']};
	var cap = await capStore.fetchCapabilities();
	step('capabilities-get-url-method-and-accept-header',
		lastCall().url === '/api/capabilities' && lastCall().method === 'GET' &&
		lastCall().rawBody === null && lastCall().headers.Accept === 'application/json',
		JSON.stringify(lastCall()));
	step('capabilities-normalizes-endpoints-and-ws-commands',
		cap.version === '1.1.0' && cap.endpoints.length === 2 && cap.endpoints[1].pattern === true &&
		cap.wsCommands.length === 2 && cap.wsCommands[1] === 'MPD_API_GET_OUTPUTS',
		JSON.stringify(cap));
	step('capabilities-rows-are-label-method-path-with-pattern-star',
		capStore.capabilityRows(cap)[1].label === 'POST /api/queue/add/* *' &&
		capStore.capabilityRows(cap)[0].key === 'GET /api/hello',
		JSON.stringify(capStore.capabilityRows(cap)));
	step('capabilities-normalize-drops-garbage-items',
		capStore.normalizeCapabilities({endpoints: [null, 7, {method: 'GET', path: '/x'}], ws_commands: ['A', 3]}).endpoints.length === 1 &&
		capStore.normalizeCapabilities(null).endpoints.length === 0,
		'normalize shape');

	currentPayload = {ok: true, version: 1, items: [
		{id: 'b1', title: 'T1', artist: 'A1', album: 'B1', url: 'x/a.mp3', source: 'local', duration: 213}
	]};
	var bms = await bmStore.fetchBookmarks();
	step('bookmark-list-get-url-and-method',
		lastCall().url === '/api/bookmark' && lastCall().method === 'GET' && lastCall().rawBody === null,
		JSON.stringify(lastCall()));
	step('bookmark-list-normalizes-rows',
		bms.length === 1 && bms[0].id === 'b1' && bms[0].url === 'x/a.mp3' && bms[0].duration === 213,
		JSON.stringify(bms));
	await bmStore.addBookmark({title: 'T1', artist: 'A1', album: 'B1', url: 'x/a.mp3', source: 'local', duration: 213});
	step('bookmark-add-post-body-is-verbatim-action-add-item',
		lastCall().url === '/api/bookmark' && lastCall().method === 'POST' &&
		lastCall().rawBody === JSON.stringify({action: 'add', item: {
			title: 'T1', artist: 'A1', album: 'B1', url: 'x/a.mp3', source: 'local', duration: 213
		}}) && lastCall().headers['Content-Type'] === 'application/json',
		JSON.stringify(lastCall()));
	await bmStore.deleteBookmark('b1');
	step('bookmark-delete-post-body-is-verbatim-action-delete-id',
		lastCall().method === 'POST' && lastCall().rawBody === JSON.stringify({action: 'delete', id: 'b1'}),
		JSON.stringify(lastCall()));
	step('bookmark-add-title-falls-back-to-url-when-empty',
		bmStore.makeBookmarkItem({url: 'x/a.mp3'}).title === 'x/a.mp3' &&
		bmStore.makeBookmarkItem(null).url === '',
		JSON.stringify(bmStore.makeBookmarkItem({url: 'x/a.mp3'})));
	step('bookmark-normalize-empty-doc-is-empty-array',
		bmStore.normalizeBookmarks({items: []}).length === 0 && bmStore.normalizeBookmarks(null).length === 0,
		'normalize shape');

	step('local-lyric-path-rejects-online-absolute-and-drive',
		lyStore.localLyricPath({url: 'x/a.mp3'}) === 'x/a.mp3' &&
		lyStore.localLyricPath({url: 'http://h/a.mp3'}) === '' &&
		lyStore.localLyricPath({url: 'https://h/a.mp3'}) === '' &&
		lyStore.localLyricPath({url: '/etc/passwd'}) === '' &&
		lyStore.localLyricPath({url: 'C:/music/a.mp3'}) === '' &&
		lyStore.localLyricPath({url: 'a\\b.mp3'}) === '' &&
		lyStore.localLyricPath({url: ''}) === '' &&
		lyStore.localLyricPath(null) === '',
		'path rules');
	step('local-lyric-url-encodes-the-path-parameter',
		lyStore.localLyricUrl('x/赵.mp3') === '/api/lyrics/local?path=' + encodeURIComponent('x/赵.mp3') &&
		lyStore.localLyricUrl('..') === '/api/lyrics/local?path=..',
		lyStore.localLyricUrl('x/赵.mp3'));

	var textPayload = '[00:00.10]line one\n[00:04.20]line two\n';
	var savedFetch = global.fetch;
	global.fetch = function (url, opts) {
		calls.push({
			url: String(url), method: (opts && opts.method) || 'GET',
			rawBody: (opts && opts.body) ? String(opts.body) : null,
			headers: (opts && opts.headers) || {}
		});
		if (httpFail) {
			return Promise.resolve({
				ok: false, status: httpFail.status,
				json: function () { return Promise.resolve(httpFail.body); },
				text: function () { return Promise.resolve(''); }
			});
		}
		return Promise.resolve({
			ok: true, status: 200,
			json: function () { return Promise.resolve(currentPayload); },
			text: function () { return Promise.resolve(textPayload); }
		});
	};

	currentPayload = {ok: true, version: 1, items: []};
	var bmEmpty = await bmStore.fetchBookmarks();
	step('bookmark-list-empty-doc-renders-empty-array',
		bmEmpty.length === 0 && lastCall().url === '/api/bookmark', JSON.stringify(bmEmpty));

	var lrcText = await lyStore.fetchLocalLyric('x/a.mp3');
	step('local-lyric-get-asks-with-encoded-path-and-reads-plain-text',
		lastCall().url === '/api/lyrics/local?path=' + encodeURIComponent('x/a.mp3') &&
		lastCall().method === 'GET' && lrcText === textPayload,
		JSON.stringify(lastCall()));
	var lyErr = '';
	await lyStore.fetchLocalLyric('').then(function () { lyErr = 'resolved'; }, function (e) { lyErr = e.message; });
	step('local-lyric-empty-path-asks-nothing', lyErr === 'no local file for this entry', lyErr);

	httpFail = {status: 404, body: {ok: false, error: 'local lyric file not found'}};
	var l404 = '';
	await lyStore.fetchLocalLyric('x/b.mp3').then(function () { l404 = 'resolved'; }, function (e) { l404 = e.message; });
	httpFail = null;
	step('local-lyric-404-rejects-with-server-error-text', l404 === 'local lyric file not found', l404);

	httpFail = {status: 400, body: {ok: false, error: 'path must be relative to mpd music_directory: no \'..\' and no absolute path'}};
	var esc400 = '';
	await lyStore.fetchLocalLyric('a/../../etc/passwd').then(function () { esc400 = 'resolved'; }, function (e) { esc400 = e.message; });
	httpFail = null;
	step('local-lyric-escape-path-400-carries-server-reason',
		esc400.indexOf('no \'..\'') >= 0, esc400);

	httpFail = {status: 400, body: {ok: false, error: 'item.url is required (a bookmark must be playable)'}};
	var addErr = '';
	await bmStore.addBookmark({title: 'no url'}).then(function () { addErr = 'resolved'; }, function (e) { addErr = e.message; });
	httpFail = null;
	step('bookmark-add-without-url-carries-server-reason',
		addErr.indexOf('item.url is required') >= 0, addErr);

	httpFail = {status: 404, body: {ok: false, error: 'bookmark id not found'}};
	var delErr = '';
	await bmStore.deleteBookmark('b9').then(function () { delErr = 'resolved'; }, function (e) { delErr = e.message; });
	httpFail = null;
	step('bookmark-delete-missing-id-carries-server-reason', delErr === 'bookmark id not found', delErr);

	httpFail = {status: 500, body: {ok: false, error: 'cannot read capabilities'}};
	var capErr = '';
	await capStore.fetchCapabilities().then(function () { capErr = 'resolved'; }, function (e) { capErr = e.message; });
	httpFail = null;
	step('capabilities-nonok-rejects-with-server-error', capErr === 'cannot read capabilities', capErr);

	global.fetch = savedFetch;

	/* i18n：本轮新增键必须成对，且都被引用（B8/B6 在 settings.js，B5 在 nowplaying.js） */
	var i18nSrc2 = fs.readFileSync(path.resolve(__dirname, '../i18n.js'), 'utf8');
	var enBlock2 = block(i18nSrc2, "const en = {", "const zhCN = {");
	var zhBlock2 = block(i18nSrc2, "const zhCN = {", "const dictionaries");
	var NEW568_KEYS = [
		'settings.capabilitiesHeader', 'settings.capabilitiesLoading', 'settings.capabilitiesVersion',
		'settings.capabilitiesEmpty', 'settings.capabilitiesFailed', 'settings.capabilitiesHint',
		'settings.capEndpoints', 'settings.capWsCommands',
		'settings.bookmarksHeader', 'settings.bookmarksHint', 'settings.bookmarksEmpty',
		'settings.bookmarksSaveCurrent', 'settings.bookmarksDelete', 'settings.bookmarksFailed',
		'settings.bookmarkSaveNone', 'settings.bookmarkSaved', 'settings.bookmarkDeleted',
		'settings.bookmarkSaveFailed', 'settings.bookmarkDeleteFailed',
		'lyric.local', 'lyric.localTitle', 'lyric.localLoading', 'lyric.localOnlineSkip',
		'lyric.localNone', 'lyric.localOk'
	];
	var enMiss = [], zhMiss = [];
	for (var k568 = 0; k568 < NEW568_KEYS.length; k568++) {
		if (enBlock2.indexOf("'" + NEW568_KEYS[k568] + "'") < 0) enMiss.push(NEW568_KEYS[k568]);
		if (zhBlock2.indexOf("'" + NEW568_KEYS[k568] + "'") < 0) zhMiss.push(NEW568_KEYS[k568]);
	}
	step('b568-i18n-keys-are-paired-in-en-and-zh', enMiss.length === 0 && zhMiss.length === 0,
		'en missing=' + enMiss.join(',') + ' zh missing=' + zhMiss.join(','));

	var nowSrc = fs.readFileSync(path.join(__dirname, 'nowplaying.js'), 'utf8');
	var refMiss = [];
	for (var r568 = 0; r568 < NEW568_KEYS.length; r568++) {
		var key = NEW568_KEYS[r568];
		if (key.indexOf('settings.') === 0 && settingsSrc.indexOf("'" + key + "'") < 0) refMiss.push(key);
		if (key.indexOf('lyric.') === 0 && nowSrc.indexOf("'" + key + "'") < 0) refMiss.push(key);
	}
	step('b568-i18n-keys-are-all-referenced', refMiss.length === 0, 'unreferenced=' + refMiss.join(','));
	step('b568-settings-js-still-has-no-fetch-call-site',
		(settingsSrc.match(/fetch\(/g) || []).length === 0 &&
		(fs.readFileSync(path.join(__dirname, 'settingsStore.js'), 'utf8').match(/fetch\(/g) || []).length === 2,
		'settings.js fetch sites=' + (settingsSrc.match(/fetch\(/g) || []).length);
	/* 本轮新增的取数封装只在 store 模块里出现 fetch 调用点：
	   nowplaying.js 的计数 2 = 1 个真调用点（fetch(API.QUEUE)）+ 1 处注释里提到（源码第 23 行），
	   本轮没有给它增加调用点（基线 2，动手前后一致） */
	step('b568-new-fetch-sites-are-in-store-modules-only',
		(fs.readFileSync(path.join(__dirname, 'capabilityStore.js'), 'utf8').match(/fetch\(/g) || []).length === 1 &&
		(fs.readFileSync(path.join(__dirname, 'bookmarkStore.js'), 'utf8').match(/fetch\(/g) || []).length === 2 &&
		(fs.readFileSync(path.join(__dirname, 'localLyricStore.js'), 'utf8').match(/fetch\(/g) || []).length === 1 &&
		(nowSrc.match(/fetch\(/g) || []).length === 2,
		'cap/bm/ly/nowplaying counts');

	/* ---- 8. 缓存上限块（2027-01-01，前端半边；cacheStore.js 独占 fetch 调用点） ---- */
	var cacheStore = require('./cacheStore');
	step('cache-endpoint-is-in-the-contract-table',
		API.SETTINGS_CACHE === '/api/settings/cache', JSON.stringify(API.SETTINGS_CACHE));
	step('cache-store-owns-exactly-two-fetch-sites',
		(fs.readFileSync(path.join(__dirname, 'cacheStore.js'), 'utf8').match(/fetch\(/g) || []).length === 2,
		'cacheStore fetch sites=' + (fs.readFileSync(path.join(__dirname, 'cacheStore.js'), 'utf8').match(/fetch\(/g) || []).length);
	step('cache-js-fetch-sites-stay-zero',
		(settingsSrc.match(/fetch\(/g) || []).length === 0 &&
		(settingsSrc.indexOf('fetchCache()') >= 0 || settingsSrc.indexOf('fetchCache.') >= 0),
		'settings.js fetch( count=' + (settingsSrc.match(/fetch\(/g) || []).length);

	currentPayload = {ok: true, max: 40};
	var cg = await cacheStore.fetchCache();
	step('cache-get-url-method-and-supported-true',
		lastCall().url === '/api/settings/cache' && lastCall().method === 'GET' &&
		lastCall().rawBody === null && cg.supported === true && cg.max === 40,
		JSON.stringify(lastCall()) + ' || ' + JSON.stringify(cg));

	httpFail = {status: 404, body: {ok: false, error: 'not found'}};
	var cg404 = await cacheStore.fetchCache();
	httpFail = null;
	step('cache-404-hides-block-no-throw',
		cg404.supported === false && cg404.max === 0, JSON.stringify(cg404));
	httpFail = {status: 500, body: {ok: false, error: 'boom'}};
	var cg500 = await cacheStore.fetchCache();
	httpFail = null;
	step('cache-500-also-hides-block-no-throw',
		cg500.supported === false, JSON.stringify(cg500));

	var savedCacheRes = await cacheStore.saveCache(40);
	var cc = lastCall();
	step('cache-save-post-url-method-body-verbatim',
		cc.url === '/api/settings/cache' && cc.method === 'POST' && cc.rawBody === '{"max":40}' &&
		cc.headers['Content-Type'] === 'application/json' && savedCacheRes && savedCacheRes.ok === true,
		JSON.stringify(cc));
	step('cache-store-refuses-out-of-range-before-fetch',
		(await cacheStore.saveCache(9).then(function () { return 'resolved'; }, function () { return 'rejected'; })) === 'rejected' &&
		(await cacheStore.saveCache(201).then(function () { return 'resolved'; }, function () { return 'rejected'; })) === 'rejected',
		'range guard');

	step('cache-validate-range-10-to-200',
		cacheStore.validateCache('10') === '' && cacheStore.validateCache('200') === '' &&
		cacheStore.validateCache('9') === 'settings.cacheBadRange' &&
		cacheStore.validateCache('201') === 'settings.cacheBadRange' &&
		cacheStore.validateCache('1x') === 'settings.cacheBadRange' &&
		cacheStore.validateCache('') === 'settings.cacheBadRange' &&
		cacheStore.CACHE_MIN === 10 && cacheStore.CACHE_MAX === 200,
		'validate shape');

	var CACHE_KEYS = ['settings.cacheSection', 'settings.cacheMax', 'settings.cacheHint',
		'settings.cacheCurrent', 'settings.cacheBadRange', 'settings.cacheSaveFailed'];
	var cacheStoreSrc = fs.readFileSync(path.join(__dirname, 'cacheStore.js'), 'utf8');
	var ckEnMissing = [], ckZhMissing = [];
	for (var ck = 0; ck < CACHE_KEYS.length; ck++) {
		if (enBlock.indexOf("'" + CACHE_KEYS[ck] + "'") < 0) ckEnMissing.push(CACHE_KEYS[ck]);
		if (zhBlock.indexOf("'" + CACHE_KEYS[ck] + "'") < 0) ckZhMissing.push(CACHE_KEYS[ck]);
		/* 键的引用点：settings.js 直接 t(key)，校验键由 cacheStore.validateCache 返回后 t(bad) 显示 */
		if (settingsSrc.indexOf("'" + CACHE_KEYS[ck] + "'") < 0 &&
			cacheStoreSrc.indexOf("'" + CACHE_KEYS[ck] + "'") < 0) ckEnMissing.push('unused:' + CACHE_KEYS[ck]);
	}
	step('i18n-cache-keys-paired-en-zh-and-used',
		ckEnMissing.length === 0 && ckZhMissing.length === 0 && CACHE_KEYS.length === 6,
		'en=' + ckEnMissing.join(',') + ' zh=' + ckZhMissing.join(','));
	step('cache-block-renders-only-when-endpoint-known',
		/\{this\.state\.cacheKnown \? \(/.test(settingsSrc) &&
		/data-cache-max=\{this\.state\.cacheMax\}/.test(settingsSrc) &&
		/this\.saveCacheClick/.test(settingsSrc) && /onCacheInput/.test(settingsSrc) &&
		/validateCache\(this\.state\.cacheInput\)/.test(settingsSrc) &&
		settingsSrc.indexOf('cacheKnown: false') >= 0,
		'render/save wiring');
	step('cache-input-is-text-with-server-constant-range',
		/<input className="cache-input"[^>]*type="text"/.test(settingsSrc.replace(/\s+/g, ' ')) &&
		/settings\.cacheHint', \{min: CACHE_MIN, max: CACHE_MAX\}/.test(settingsSrc.replace(/\s+/g, ' ')),
		'input/hint shape');
	/* 2027-01-02: 这一条原本是"服务端 CACHE_MAX_FILES = 10 常量不许动"的死锁。
	   上限已运行化（GET/POST /api/settings/cache 可改、持久化键 cache-max-files），
	   常量本身按要求被删掉，所以锁改成"端点契约"：前端读写的形状、服务端必须提供的
	   键与夹紧校验，逐条钉在这里。断言只增不减。 */
	var serverSrc = fs.readFileSync(path.resolve(__dirname, '../../../../src/http_server.cpp'), 'utf8');
	var storeHdr = fs.readFileSync(path.resolve(__dirname, '../../../../src/settings_store.h'), 'utf8');
	step('cache-limit-served-by-endpoint-contract',
		serverSrc.indexOf('mg_str(API_SETTINGS_CACHE)') >= 0 &&               /* 端点已派发（API_SETTINGS_CACHE 见 src/api_paths.h） */
		API.SETTINGS_CACHE === '/api/settings/cache' &&
		serverSrc.indexOf('replySettingsCache') >= 0 &&                       /* GET 处理器存在 */
		serverSrc.indexOf('saveSettingsCache') >= 0 &&                        /* POST 处理器存在 */
		/"cache_max_files"/.test(serverSrc) && /"max_allowed"/.test(serverSrc) &&
		/"min"/.test(serverSrc) && /"default"/.test(serverSrc) && /"source"/.test(serverSrc) &&
		serverSrc.indexOf('settings_cache_max_valid') >= 0 &&                 /* POST 越界先夹紧校验，不落盘 */
		(serverSrc.match(/cacheLimitGet\(\)/g) || []).length >= 5 &&           /* 淘汰/预取/统计都读运行值 */
		!/CACHE_MAX_FILES\s*=\s*10/.test(serverSrc),                          /* 旧常量锁的反面：常量确实已运行化 */
		'endpoint+shape+runtime readers; server constant gone');
	step('cache-limit-server-range-matches-frontend',
		/#define\s+SETTINGS_CACHE_KEY\s+"cache-max-files"/.test(storeHdr) &&
		/settings_cache_max_valid/.test(storeHdr) &&
		parseInt((storeHdr.match(/#define\s+SETTINGS_CACHE_MIN\s+(\d+)/) || [])[1], 10) === cacheStore.CACHE_MIN &&
		parseInt((storeHdr.match(/#define\s+SETTINGS_CACHE_MAX\s+(\d+)/) || [])[1], 10) === cacheStore.CACHE_MAX,
		'server min/max == CACHE_MIN/CACHE_MAX (' + cacheStore.CACHE_MIN + '/' + cacheStore.CACHE_MAX + ')');

	console.log('SETTINGS-TEST passed=' + passed + ' failed=' + failed);
	if (failed > 0) process.exit(1);
}

main().catch(function (err) {
	console.log('FAIL unexpected: ' + (err && err.stack ? err.stack : String(err)));
	console.log('SETTINGS-TEST passed=' + passed + ' failed=' + (failed + 1));
	process.exit(1);
});
