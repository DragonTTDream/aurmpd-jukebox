#!/usr/bin/env node
/*
 * lxhost 宿主单测（G2a）—— 零依赖：只 require('./lxhost')，用 node 直接跑：
 *     node src/js/jsx/lxhost.test.js
 *
 * 许可说明：本文件里的“示意脚本”是专为单测构造的最小示例（标注“示意”），
 * 不含任何真实第三方音源逻辑；仓库不存放任何第三方音源脚本正文。
 *
 * 覆盖（spec/g2a.md 与任务单）：
 *   头部 5 键解析 + 未知键忽略 / 头部缺失判无效 / 合格 URL 通过 / ftp:// 拒 /
 *   >2048 拒 / 非 string 拒 / 未 inited 前脚本抛错判初始化失败 / 重复 inited 拒 /
 *   音质交集 / 20 秒超时判失败（测试注入 80ms 加速，宿主默认值逐字 20000）/
 *   lx.request timeout 上限 60000 / on 只接受 request / 未声明源与音质拒绝 /
 *   lyric 子项超限置 null / lyric 主项超限判失败 / lx 注入形状与 utils。
 */

var lxhost = require('./lxhost');
var LxHost = lxhost.LxHost;
var parseScriptHeader = lxhost.parseScriptHeader;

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

/* ---------- 示意脚本头部（标注“示意”） ---------- */

var HEADER = [
	'/*',
	' * @name 示意测试源',
	' * @description 单测专用示意脚本（无真实音源逻辑）',
	' * @version 1.2.3',
	' * @author lxhost-test',
	' * @homepage https://example.invalid',
	' * @unknownkey 这个键应被宿主忽略',
	' */',
	''
].join('\n');

function makeScript(body) { return HEADER + body; }
// 兼容标识名（函数名不能含非 ASCII 标识符，用别名包一层）


/* ---------- 假传输层 ---------- */

function makeTransport(behavior) {
	var calls = [];
	var transport = function (url, options, callback) {
		var rec = { url: url, options: options, cancelled: false };
		rec.cancel = function () { rec.cancelled = true; };
		calls.push(rec);
		if (typeof behavior == 'function') behavior(rec, callback);
		return rec.cancel;
	};
	transport.calls = calls;
	return transport;
}

function ticks(n) { // 让出 n 轮微任务，等待 Promise 回调落地
	var p = Promise.resolve();
	for (var i = 0; i < n; i++) p = p.then(function () {});
	return p;
}

/* ---------- 示意脚本正文 ---------- */

var GOOD_BODY = [
	'lx.on(lx.EVENT_NAMES.request, function (req) {',
	'  var info = req.info || {};',
	'  var mi = info.musicInfo || {};',
	'  if (mi.returnNumber) return Promise.resolve(42);',
	'  if (mi.name !== "示意歌名") return Promise.reject(new Error("musicInfo 未原样透传"));',
	'  if (req.action === "lyric") {',
	'    if (mi.longLyric) return Promise.resolve({ lyric: "z".repeat(51201), tlyric: null, rlyric: null, lxlyric: null });',
	'    return Promise.resolve({',
	'      lyric: "[00:00.000]示意歌词",',
	'      tlyric: "x".repeat(6000),',
	'      rlyric: "示意罗马音歌词",',
	'      lxlyric: "y".repeat(9000)',
	'    });',
	'  }',
	'  return Promise.resolve(info.testUrl || "https://example.com/song.mp3");',
	'});',
	'lx.send(lx.EVENT_NAMES.inited, {',
	'  sources: {',
	'    kw: { name: "示意-酷我", type: "music", actions: ["musicUrl", "lyric"], qualitys: ["128k", "320k", "flac", "flac24bit", "999k"] },',
	'    local: { name: "示意-本地", type: "music", actions: ["musicUrl", "lyric", "pic", "bogus"], qualitys: ["128k"] }',
	'  }',
	'});',
	''
].join('\n');

/* ---------- 依次跑各用例 ---------- */

var chain = Promise.resolve();

/* 1. 头部 5 键 + 未知键忽略 */
chain = chain.then(function () {
	var info = parseScriptHeader(HEADER + 'void 0;');
	step('header-parse-5-keys-ignores-unknown',
		info != null &&
		info.name === '示意测试源' &&
		info.description === '单测专用示意脚本（无真实音源逻辑）' &&
		info.version === '1.2.3' &&
		info.author === 'lxhost-test' &&
		info.homepage === 'https://example.invalid' &&
		!info.hasOwnProperty('unknownkey'),
		JSON.stringify(info));
});

/* 2. 头部缺失 ⇒ 无效脚本（构造抛错） */
chain = chain.then(function () {
	step('header-missing-is-invalid', parseScriptHeader('console.log(1);') === null);
	var threw = false;
	try { new LxHost('console.log(1);'); } catch (e) { threw = /header/.test(e.message); }
	step('header-missing-constructor-throws', threw);
});

/* 3. 初始化 + 音质/动作白名单交集 */
var goodHost = null;
chain = chain.then(function () {
	goodHost = new LxHost(makeScript(GOOD_BODY), { transport: makeTransport() });
	return goodHost.init();
}).then(function (info) {
	var kw = info.sources.kw;
	var local = info.sources.local;
	step('quality-action-intersection',
		kw && local &&
		kw.type === 'music' &&
		kw.actions.join(',') === 'musicUrl' &&
		kw.qualitys.join(',') === '128k,320k,flac,flac24bit' &&
		local.actions.join(',') === 'musicUrl,lyric,pic' &&
		local.qualitys.length === 0 &&
		!info.sources.kg && !info.sources.tx,
		JSON.stringify(info.sources));
});

/* 4. 合格 URL 通过（含 musicInfo 原样透传） */
chain = chain.then(function () {
	return goodHost.handleRequest('musicUrl', 'kw', {
		type: '128k',
		musicInfo: { name: '示意歌名', source: 'kw', testId: 'lx-test' },
		testUrl: 'https://example.com/stream.mp3?sign=abc'
	});
}).then(function (r) {
	step('url-valid-passes',
		r.source === 'kw' && r.action === 'musicUrl' &&
		r.data.url === 'https://example.com/stream.mp3?sign=abc' &&
		r.data.type === '128k',
		JSON.stringify(r));
});

/* 5. ftp:// 拒 */
chain = chain.then(function () {
	return goodHost.handleRequest('musicUrl', 'kw', {
		type: '320k',
		musicInfo: { name: '示意歌名' },
		testUrl: 'ftp://example.com/song.mp3'
	}).then(function () {
		step('url-ftp-rejected', false, 'ftp URL 被放行');
	}, function (err) {
		step('url-ftp-rejected', /invalid result/.test(err.message), err.message);
	});
});

/* 6. 长度 >2048 拒 */
chain = chain.then(function () {
	return goodHost.handleRequest('musicUrl', 'kw', {
		type: 'flac',
		musicInfo: { name: '示意歌名' },
		testUrl: 'https://example.com/' + new Array(2100).join('a')
	}).then(function () {
		step('url-too-long-rejected', false, '超长 URL 被放行');
	}, function (err) {
		step('url-too-long-rejected', /2048/.test(err.message), err.message);
	});
});

/* 7. 非 string 拒 */
chain = chain.then(function () {
	return goodHost.handleRequest('musicUrl', 'kw', {
		type: 'flac24bit',
		musicInfo: { name: '示意歌名', returnNumber: true }
	}).then(function () {
		step('url-nonstring-rejected', false, '数字返回值被放行');
	}, function (err) {
		step('url-nonstring-rejected', /must be a string/.test(err.message), err.message);
	});
});

/* 8. lyric 子项超限置 null（tlyric 6000>=5120 → null；lxlyric 9000>=8192 → null） */
chain = chain.then(function () {
	return goodHost.handleRequest('lyric', 'local', {
		musicInfo: { name: '示意歌名' }
	});
}).then(function (r) {
	step('lyric-overlong-subfields-nulled',
		r.data.lyric === '[00:00.000]示意歌词' &&
		r.data.tlyric === null &&
		r.data.rlyric === '示意罗马音歌词' &&
		r.data.lxlyric === null,
		JSON.stringify(r.data));
});

/* 9. lyric 主项 >51200 判失败 */
chain = chain.then(function () {
	return goodHost.handleRequest('lyric', 'local', {
		musicInfo: { name: '示意歌名', longLyric: true }
	}).then(function () {
		step('lyric-too-long-fails', false, '超长歌词被放行');
	}, function (err) {
		step('lyric-too-long-fails', /51200/.test(err.message), err.message);
	});
});

/* 10. 未声明的源 / 音质被拒 */
chain = chain.then(function () {
	return goodHost.handleRequest('musicUrl', 'tx', { type: '128k', musicInfo: { name: '示意歌名' } })
		.then(function () { return { ok: false, msg: '未声明源被放行' }; },
			function (e) { return { ok: /not declared/.test(e.message), msg: e.message }; });
}).then(function (r) {
	step('undeclared-source-rejected', r.ok, r.msg);
	return goodHost.handleRequest('musicUrl', 'kw', { type: '999k', musicInfo: { name: '示意歌名' } })
		.then(function () { return { ok: false, msg: '未声明音质被放行' }; },
			function (e) { return { ok: /quality not declared/.test(e.message), msg: e.message }; });
}).then(function (r) {
	step('quality-not-declared-rejected', r.ok, r.msg);
});

/* 11. 重复 inited 被拒 */
chain = chain.then(function () {
	var body = [
		'lx.on(lx.EVENT_NAMES.request, function () { return Promise.resolve("https://example.com/a.mp3"); });',
		'lx.send(lx.EVENT_NAMES.inited, { sources: { kw: { type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } });',
		'globalThis.__dup = "pending";',
		'lx.send(lx.EVENT_NAMES.inited, { sources: { kw: { type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } })',
		'  .then(function () { globalThis.__dup = "accepted"; },',
		'  function (e) { globalThis.__dup = "rejected:" + e.message; });',
		''
	].join('\n');
	var h = new LxHost(makeScript(body), { transport: makeTransport() });
	return h.init().then(function () { return ticks(3); }).then(function () {
		step('duplicate-inited-rejected',
			String(h.sandbox.__dup).indexOf('rejected:') === 0 &&
			/inited/.test(String(h.sandbox.__dup)),
			String(h.sandbox.__dup));
	});
});

/* 12. 未 inited 前脚本抛错 ⇒ 初始化失败 */
chain = chain.then(function () {
	var body = 'throw new Error("示意脚本在 inited 之前炸了");\nlx.send(lx.EVENT_NAMES.inited, { sources: {} });\n';
	var h = new LxHost(makeScript(body), { transport: makeTransport() });
	return h.init().then(function () {
		step('pre-inited-error-fails-init', false, '抛错脚本被判初始化成功');
	}, function (err) {
		step('pre-inited-error-fails-init',
			/script init failed/.test(err.message) && /示意脚本在 inited 之前炸了/.test(err.message),
			err.message);
	});
});

/* 13. 异步错误（inited 之前）→ reportScriptError 判初始化失败 */
chain = chain.then(function () {
	var body = 'lx.on(lx.EVENT_NAMES.request, function () { return Promise.resolve("https://example.com/a.mp3"); });\n';
	var h = new LxHost(makeScript(body), { transport: makeTransport() });
	var p = h.init();
	h.reportScriptError('示意异步错误');
	return p.then(function () {
		step('async-error-before-inited-fails-init', false, '异步错误被判初始化成功');
	}, function (err) {
		step('async-error-before-inited-fails-init', /示意异步错误/.test(err.message), err.message);
	});
});

/* 14. 取链超时判失败并取消（宿主默认超时逐字 20000ms；此处注入 80ms 加速验证机制） */
chain = chain.then(function () {
	var body = [
		'lx.on(lx.EVENT_NAMES.request, function () {',
		'  lx.request("https://example.com/never", {}, function () {});',
		'  return new Promise(function () {});',
		'});',
		'lx.send(lx.EVENT_NAMES.inited, { sources: { kw: { type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } });',
		''
	].join('\n');
	var fake = makeTransport();
	var h = new LxHost(makeScript(body), { transport: fake, requestTimeout: 80 });
	var defaultHost = new LxHost(makeScript('void 0;'), { transport: makeTransport() });
	step('request-timeout-default-is-20000', defaultHost.requestTimeout === 20000, String(defaultHost.requestTimeout));
	var p = h.init().then(function () {
		return h.handleRequest('musicUrl', 'kw', { type: '128k', musicInfo: { name: '示意歌名' } })
			.then(function () { return { ok: false, msg: '超时请求被放行' }; },
				function (e) { return { ok: /timeout/.test(e.message), msg: e.message }; });
	});
	return p.then(function (r) {
		step('request-timeout-fails-and-cancels', r.ok && fake.calls.length === 1 && fake.calls[0].cancelled === true,
			r.msg + ' cancelled=' + (fake.calls[0] && fake.calls[0].cancelled));
	});
});

/* 15. lx.request timeout 上限钳到 60000 */
chain = chain.then(function () {
	var body = [
		'lx.request("https://example.com/probe-a", { timeout: 999999 }, function () {});',
		'lx.request("https://example.com/probe-b", { timeout: 500 }, function () {});',
		'lx.request("https://example.com/probe-c", {}, function () {});',
		'lx.on(lx.EVENT_NAMES.request, function () { return Promise.resolve("https://example.com/a.mp3"); });',
		'lx.send(lx.EVENT_NAMES.inited, { sources: { kw: { type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } });',
		''
	].join('\n');
	var fake = makeTransport();
	var h = new LxHost(makeScript(body), { transport: fake });
	return h.init().then(function () {
		step('request-timeout-clamped-60000',
			fake.calls.length === 3 &&
			fake.calls[0].options.timeout === 60000 &&
			fake.calls[1].options.timeout === 500 &&
			fake.calls[2].options.timeout === 60000,
			fake.calls.map(function (c) { return c.options.timeout; }).join(','));
	});
});

/* 16. lx.on 只接受 request；其它事件名返回被拒绝的 Promise（含 not supported） */
chain = chain.then(function () {
	var body = [
		'globalThis.__onInited = "pending";',
		'lx.on(lx.EVENT_NAMES.inited, function () {}).then(',
		'  function () { globalThis.__onInited = "accepted"; },',
		'  function (e) { globalThis.__onInited = "rejected:" + e.message; });',
		'lx.on(lx.EVENT_NAMES.request, function () { return Promise.resolve("https://example.com/a.mp3"); });',
		'lx.send(lx.EVENT_NAMES.inited, { sources: { kw: { type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } });',
		''
	].join('\n');
	var h = new LxHost(makeScript(body), { transport: makeTransport() });
	return h.init().then(function () { return ticks(3); }).then(function () {
		var v = String(h.sandbox.__onInited);
		step('on-unsupported-event-rejected',
			v.indexOf('rejected:') === 0 && /not supported/.test(v), v);
	});
});

/* 17. inited 之前 handleRequest 判失败 */
chain = chain.then(function () {
	var h = new LxHost(makeScript('void 0;'), { transport: makeTransport() });
	h.init();
	return h.handleRequest('musicUrl', 'kw', { type: '128k', musicInfo: {} })
		.then(function () { step('request-before-inited-fails', false, '未初始化请求被放行'); },
			function (e) { step('request-before-inited-fails', /not inited/.test(e.message), e.message); });
});

/* 18. lx 注入形状：只有规范列出的项 + 逐字常量 */
chain = chain.then(function () {
	var h = new LxHost(makeScript('void 0;'), { transport: makeTransport() });
	var lx = h.lx;
	var keys = Object.keys(lx).sort().join(',');
	step('lx-shape-only-spec-items',
		keys === 'EVENT_NAMES,currentScriptInfo,env,on,request,send,utils,version',
		keys);
	step('lx-version-and-env-verbatim', lx.version === '2.0.0' && lx.env === 'browser');
	step('lx-event-names-verbatim',
		lx.EVENT_NAMES.request === 'request' && lx.EVENT_NAMES.inited === 'inited' && lx.EVENT_NAMES.updateAlert === 'updateAlert');
	step('lx-current-script-info',
		lx.currentScriptInfo.name === '示意测试源' &&
		lx.currentScriptInfo.version === '1.2.3' &&
		lx.currentScriptInfo.rawScript === makeScript('void 0;'));
	step('lx-utils-md5-and-buffer',
		lx.utils.crypto.md5('abc') === '900150983cd24fb0d6963f7d28e17f72' &&
		lx.utils.buffer.from('abc', 'utf8').length === 3 &&
		lx.utils.buffer.bufToString(lx.utils.buffer.from('abc', 'utf8'), 'utf8') === 'abc' &&
		lx.utils.crypto.randomBytes(16).length === 16);
	return lx.utils.zlib.deflate(lx.utils.buffer.from('示意zlib数据', 'utf8')).then(function () {
		step('lx-utils-zlib-rejected-promise', false, 'zlib 被实现成了成功路径');
	}, function (err) {
		step('lx-utils-zlib-rejected-promise', /not implemented/.test(err.message), err.message);
	});
});

/* 19. updateAlert 被宿主忽略（resolve，不产生副作用） */
chain = chain.then(function () {
	var body = [
		'globalThis.__alert = "pending";',
		'lx.send(lx.EVENT_NAMES.updateAlert, { log: "示意更新日志" }).then(',
		'  function () { globalThis.__alert = "ignored"; },',
		'  function (e) { globalThis.__alert = "rejected:" + e.message; });',
		'lx.send(lx.EVENT_NAMES.inited, { sources: { kw: { type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } });',
		''
	].join('\n');
	var h = new LxHost(makeScript(body), { transport: makeTransport() });
	return h.init().then(function () { return ticks(3); }).then(function () {
		step('update-alert-ignored', h.sandbox.__alert === 'ignored', String(h.sandbox.__alert));
	});
});

/* ---------- 汇总 ---------- */
chain.then(function () {
	console.log('# lxhost.test passed=' + passed + ' failed=' + failed);
	if (failed > 0) process.exit(1);
}).catch(function (err) {
	console.log('FAIL unexpected: ' + (err && err.message ? err.message : String(err)));
	console.log('# lxhost.test passed=' + passed + ' failed=' + (failed + 1));
	process.exit(1);
});
