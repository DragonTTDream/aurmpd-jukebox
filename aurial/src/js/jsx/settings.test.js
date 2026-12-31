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

	console.log('SETTINGS-TEST passed=' + passed + ' failed=' + failed);
	if (failed > 0) process.exit(1);
}

main().catch(function (err) {
	console.log('FAIL unexpected: ' + (err && err.stack ? err.stack : String(err)));
	console.log('SETTINGS-TEST passed=' + passed + ' failed=' + (failed + 1));
	process.exit(1);
});
