/*
 * lx 音源宿主（G2a）—— clean-room 自写，GPL-2.0。
 *
 * 依据 spec/g2a.md §一 的公开规范约定实现；未复制上游（Apache-2.0）任何代码。
 *
 * 形状：CommonJS（module.exports 导出），既能被 node 直接 require 跑单测，
 * 也能被 webpack 里的 preact 组件 import（babel 把 import 编译成 require）。
 *
 * 脚本执行方式：new Function('globalThis', 'lx', rawScript)，传入一个只挂了
 * lx 的 sandbox 对象 —— 脚本里 `globalThis.lx` 与裸 `lx` 两种写法都可用，
 * 且不会污染宿主页面的全局对象。
 *
 * 浏览器环境说明：
 *   - Buffer / crypto / zlib 走 node 核心模块，在 node 里是原生实现，
 *     在 webpack 构建里由 node-libs-browser 的浏览器垫片提供（构建期依赖，
 *     本批未新增任何 npm 依赖）。
 *   - lx.request 的默认传输层用 fetch；node 单测里由测试注入 fake transport。
 */

var md5lib = require('blueimp-md5');
var NodeBuffer = require('buffer').Buffer;

/*
 * node 核心模块的取用策略（浏览器构建关键）：
 * webpack3 的 node 垫片链（crypto-browserify / browserify-zlib -> assert ->
 * object.assign -> 现代 es-shim 包）在 node:12 + webpack3 下解析失败，
 * 所以宿主只在非浏览器环境（node 单测）里经 eval 绕过静态打包地取原生
 * crypto；浏览器环境用 WebCrypto 的 getRandomValues 兜底 randomBytes，
 * aesEncrypt / rsaEncrypt / zlib 两项明确返回“本宿主未实现”的被拒绝结果。
 * 结论与选择见 work/ui1/RESULT-g2a.md（规格 §六.4）。
 */
var nodeCrypto = null;
if (typeof window == 'undefined') {
	try { nodeCrypto = eval('require')('crypto'); } catch (e) { nodeCrypto = null; }
}

/* ---------------- 规范常量（逐字数值见 spec/g2a.md §一） ---------------- */

var EVENT_NAMES = {
	request: 'request',
	inited: 'inited',
	updateAlert: 'updateAlert'
};
var EVENT_NAME_VALUES = [EVENT_NAMES.request, EVENT_NAMES.inited, EVENT_NAMES.updateAlert];

var QUALITY_WHITELIST = ['128k', '320k', 'flac', 'flac24bit'];

var ALL_SOURCES = ['kw', 'kg', 'tx', 'wy', 'mg', 'xm', 'local'];

var SUPPORT_ACTIONS = {
	kw: ['musicUrl'], kg: ['musicUrl'], tx: ['musicUrl'], wy: ['musicUrl'],
	mg: ['musicUrl'], xm: ['musicUrl'],
	local: ['musicUrl', 'lyric', 'pic']
};

var SUPPORT_QUALITYS = {
	kw: QUALITY_WHITELIST, kg: QUALITY_WHITELIST, tx: QUALITY_WHITELIST,
	wy: QUALITY_WHITELIST, mg: QUALITY_WHITELIST, xm: QUALITY_WHITELIST,
	local: []
};

var MAX_URL_LENGTH = 2048;         // musicUrl / pic 返回值长度上限
var MAX_LYRIC_LENGTH = 51200;      // lyric.lyric 上限
var MAX_LYRIC_SUB_LENGTH = 5120;   // tlyric / rlyric 上限（严格小于）
var MAX_LYRIC_LX_LENGTH = 8192;    // lxlyric 上限（严格小于）
var REQUEST_TIMEOUT = 20000;       // 单次取链超时（ms）
var MAX_REQUEST_TIMEOUT = 60000;   // lx.request timeout 上限（ms）
var MAX_SCRIPT_LENGTH = 9000000;   // 导入脚本体积上限（字符）
var MAX_NAME_LENGTH = 24;          // @name 建议长度（界面显示用，规范为“建议”）
var MAX_DESCRIPTION_LENGTH = 36;   // @description 建议长度（同上）

var LX_VERSION = '2.0.0';
var LX_ENV = 'browser';

/* ---------------- 脚本头部解析 ---------------- */

/**
 * 解析脚本头部：文件开头必须是 /* ... *\/ 注释块，块内 ` * @键 值` 形式给键；
 * 未知键忽略；头部块缺失返回 null（调用方判“无效脚本”）。
 */
function parseScriptHeader(script) {
	if (typeof script != 'string' || !script.length) return null;
	var blockRx = /^[ \t\r\n]*\/\*([\s\S]*?)\*\//;
	var block = blockRx.exec(script);
	if (!block) return null;
	var info = { name: '', description: '', version: '', author: '', homepage: '' };
	var lineRx = /@([A-Za-z_]+)[ \t]*([^\r\n]*)/g;
	var m;
	while ((m = lineRx.exec(block[1])) != null) {
		var key = m[1].toLowerCase();
		if (info.hasOwnProperty(key)) info[key] = (m[2] == null ? '' : String(m[2])).trim();
		// 未知键：忽略
	}
	return info;
}

/* ---------------- 返回值校验 ---------------- */

/** musicUrl / pic 返回值：string、<=2048、/^https?:/，否则抛错（判失败） */
function verifyUrlResult(value) {
	if (typeof value != 'string') throw new Error('invalid result: url must be a string');
	if (value.length > MAX_URL_LENGTH) throw new Error('invalid result: url longer than ' + MAX_URL_LENGTH + ' chars');
	if (!/^https?:/.test(value)) throw new Error('invalid result: url must start with http(s)');
	return value;
}

/** lyric 返回值：对象 {lyric, tlyric, rlyric, lxlyric}；主歌词硬性，子项不合格置 null */
function verifyLyricInfo(info) {
	if (!info || typeof info != 'object' || typeof info.lyric != 'string') {
		throw new Error('invalid result: lyric info malformed');
	}
	if (info.lyric.length > MAX_LYRIC_LENGTH) throw new Error('invalid result: lyric longer than ' + MAX_LYRIC_LENGTH + ' chars');
	return {
		lyric: info.lyric,
		tlyric: (typeof info.tlyric == 'string' && info.tlyric.length < MAX_LYRIC_SUB_LENGTH) ? info.tlyric : null,
		rlyric: (typeof info.rlyric == 'string' && info.rlyric.length < MAX_LYRIC_SUB_LENGTH) ? info.rlyric : null,
		lxlyric: (typeof info.lxlyric == 'string' && info.lxlyric.length < MAX_LYRIC_LX_LENGTH) ? info.lxlyric : null
	};
}

/** inited 上报的源声明 → 宿主白名单交集过滤（不可放宽） */
function buildInitedSourceInfo(data) {
	if (!data || typeof data != 'object') throw new Error('inited info missing');
	var declared = data.sources;
	if (!declared || typeof declared != 'object') throw new Error('inited info.sources missing');
	var result = {};
	for (var i = 0; i < ALL_SOURCES.length; i++) {
		var key = ALL_SOURCES[i];
		var src = declared[key];
		if (!src || typeof src != 'object') continue;
		if (src.type !== 'music') continue; // type 必须逐字为 'music'
		var actions = src.actions;
		var qualitys = src.qualitys;
		if (!(actions instanceof Array) || !(qualitys instanceof Array)) {
			throw new Error('source ' + key + ': actions/qualitys must be arrays');
		}
		result[key] = {
			type: 'music',
			actions: SUPPORT_ACTIONS[key].filter(function (a) { return actions.indexOf(a) >= 0; }),
			qualitys: SUPPORT_QUALITYS[key].filter(function (q) { return qualitys.indexOf(q) >= 0; })
		};
	}
	return { sources: result };
}

/* ---------------- 默认 HTTP 传输层（浏览器 fetch / node-fetch） ---------------- */

function getFetchImpl() {
	if (typeof fetch == 'function') return fetch;
	if (typeof window != 'undefined' && typeof window.fetch == 'function') return window.fetch;
	try { return require('node-fetch'); } catch (e) { return null; }
}

/**
 * 默认 transport(url, options, callback) -> cancel()
 * options: {method, headers, body, form, formData, timeout}
 * callback(err, resp, body)，resp 含 statusCode/statusMessage/headers/body。
 */
function fetchTransport(url, options, callback) {
	options = options || {};
	var doFetch = getFetchImpl();
	if (!doFetch) {
		if (typeof callback == 'function') callback(new Error('no fetch implementation in this environment'), null, null);
		return function () {};
	}
	var method = String(options.method || 'get').toUpperCase();
	var headers = {};
	if (options.headers && typeof options.headers == 'object') {
		for (var k in options.headers) {
			if (options.headers.hasOwnProperty(k)) headers[k] = options.headers[k];
		}
	}
	var body = options.body;
	if (body == null && options.form && typeof options.form == 'object') {
		var pairs = [];
		for (var f in options.form) {
			if (options.form.hasOwnProperty(f)) pairs.push(encodeURIComponent(f) + '=' + encodeURIComponent(options.form[f]));
		}
		body = pairs.join('&');
		if (!headers['Content-Type']) headers['Content-Type'] = 'application/x-www-form-urlencoded';
	} else if (body == null && options.formData && typeof options.formData == 'object' && typeof FormData == 'function') {
		var fd = new FormData();
		for (var g in options.formData) {
			if (options.formData.hasOwnProperty(g)) fd.append(g, options.formData[g]);
		}
		body = fd;
	}
	var controller = (typeof AbortController == 'function') ? new AbortController() : null;
	var settled = false;
	var timeout = (typeof options.timeout == 'number' && options.timeout > 0) ? options.timeout : MAX_REQUEST_TIMEOUT;
	var timer = setTimeout(function () {
		if (settled) return;
		settled = true;
		if (controller) controller.abort();
		callback(new Error('http request timeout'), null, null);
	}, timeout);
	var fetchOptions = { method: method, headers: headers };
	if (method != 'GET' && method != 'HEAD' && body != null) fetchOptions.body = body;
	if (controller) fetchOptions.signal = controller.signal;
	doFetch(url, fetchOptions).then(function (response) {
		return response.text().then(function (text) { return { response: response, text: text }; });
	}).then(function (r) {
		clearTimeout(timer);
		if (settled) return;
		settled = true;
		var respHeaders = {};
		if (r.response.headers && typeof r.response.headers.forEach == 'function') {
			r.response.headers.forEach(function (v, n) { respHeaders[n] = v; });
		}
		var parsed = r.text;
		try { parsed = JSON.parse(r.text); } catch (e) { /* 保持原文 */ }
		var resp = {
			statusCode: r.response.status,
			statusMessage: r.response.statusText,
			headers: respHeaders,
			body: parsed,
			raw: r.text
		};
		callback(null, resp, parsed);
	}).catch(function (err) {
		clearTimeout(timer);
		if (settled) return;
		settled = true;
		callback(err instanceof Error ? err : new Error(String(err)), null, null);
	});
	return function () {
		settled = true;
		clearTimeout(timer);
		if (controller) controller.abort();
	};
}

/* ---------------- 宿主 ---------------- */

/**
 * LxHost(rawScript, options)
 * options:
 *   transport      —— 注入的 HTTP 传输层（单测注入 fake；默认 fetchTransport）
 *   requestTimeout —— 单次取链超时 ms（默认 20000；单测注入小值加速，规范默认值不变）
 *   initTimeout    —— 等待脚本 inited 的超时 ms（默认 20000，可用 init(options) 覆盖）
 */
function LxHost(rawScript, options) {
	options = options || {};
	var info = parseScriptHeader(rawScript);
	if (info == null) throw new Error('invalid script: header comment block missing');
	if (rawScript.length > MAX_SCRIPT_LENGTH) throw new Error('invalid script: longer than ' + MAX_SCRIPT_LENGTH + ' chars');

	this.script = rawScript;
	this.scriptInfo = info;
	this.transport = (typeof options.transport == 'function') ? options.transport : fetchTransport;
	this.requestTimeout = (typeof options.requestTimeout == 'number' && options.requestTimeout > 0)
		? options.requestTimeout : REQUEST_TIMEOUT;
	this._initTimeoutExplicit = (typeof options.initTimeout == 'number' && options.initTimeout > 0);
	this.initTimeout = this._initTimeoutExplicit ? options.initTimeout : REQUEST_TIMEOUT;

	this.isInited = false;
	this.initedInfo = null;       // 白名单过滤后的源声明 { sources: {...} }
	this.requestHandler = null;
	this.updateAlertSent = false;
	this.sandbox = null;

	this._initState = 0;          // 0 pending / 1 inited / 2 failed
	this._initPromise = null;
	this._initResolve = null;
	this._initReject = null;
	this._initTimer = null;
	this._currentCancels = null;  // 本次 handleRequest 期间脚本发起的 HTTP 取消函数
	this.lx = this._createLx();
}

LxHost.prototype._createLx = function () {
	var self = this;
	var lx = {
		EVENT_NAMES: {
			request: EVENT_NAMES.request,
			inited: EVENT_NAMES.inited,
			updateAlert: EVENT_NAMES.updateAlert
		},
		on: function (eventName, handler) {
			if (EVENT_NAME_VALUES.indexOf(eventName) < 0) {
				return Promise.reject(new Error('The event is not supported: ' + eventName));
			}
			if (eventName !== EVENT_NAMES.request) {
				return Promise.reject(new Error('The event is not supported: ' + eventName));
			}
			if (typeof handler != 'function') return Promise.reject(new Error('handler must be a function'));
			self.requestHandler = handler;
			return Promise.resolve();
		},
		send: function (eventName, data) {
			return new Promise(function (resolve, reject) {
				if (EVENT_NAME_VALUES.indexOf(eventName) < 0) {
					return reject(new Error('The event is not supported: ' + eventName));
				}
				if (eventName === EVENT_NAMES.inited) {
					if (self.isInited) return reject(new Error('script is already inited'));
					var filtered;
					try {
						filtered = buildInitedSourceInfo(data);
					} catch (err) {
						return reject(err instanceof Error ? err : new Error(String(err)));
					}
					self.isInited = true;
					self.initedInfo = filtered;
					self._markInited();
					resolve();
					return;
				}
				if (eventName === EVENT_NAMES.updateAlert) {
					// 规范约定：宿主忽略 updateAlert（本批无更新弹窗 UI），不阻塞脚本
					self.updateAlertSent = true;
					resolve();
					return;
				}
				reject(new Error('The event is not supported: ' + eventName));
			});
		},
		request: function (url, options, callback) {
			options = options || {};
			var opts = {};
			for (var k in options) {
				if (options.hasOwnProperty(k)) opts[k] = options[k];
			}
			// timeout 上限逐字 60000 ms（宿主统一钳位，与传输层无关）
			opts.timeout = (typeof options.timeout == 'number' && options.timeout > 0)
				? Math.min(options.timeout, MAX_REQUEST_TIMEOUT) : MAX_REQUEST_TIMEOUT;
			if (typeof url != 'string' || typeof callback != 'function') {
				var err = new Error('request: url must be a string and callback must be a function');
				if (typeof callback == 'function') callback(err, null, null);
				return function () {};
			}
			var cancels = self._currentCancels;
			var cancel = self.transport(url, opts, function (e, resp, body) {
				if (cancels) {
					var idx = cancels.indexOf(cancel);
					if (idx >= 0) cancels.splice(idx, 1);
				}
				if (typeof callback != 'function') return;
				callback(e, resp, body);
			});
			if (cancels && typeof cancel == 'function') cancels.push(cancel);
			return typeof cancel == 'function' ? cancel : function () {};
		},
		utils: {
			buffer: {
				from: function () { return NodeBuffer.from.apply(NodeBuffer, arguments); },
				bufToString: function (buf, format) { return NodeBuffer.from(buf, 'binary').toString(format); }
			},
			crypto: {
				md5: function (str) { return md5lib(String(str)); },
				aesEncrypt: function (buffer, mode, key, iv) {
					if (!nodeCrypto) throw new Error('aesEncrypt is not implemented in this host (browser)');
					var cipher = nodeCrypto.createCipheriv(mode, key, iv);
					return NodeBuffer.concat([cipher.update(buffer), cipher.final()]);
				},
				randomBytes: function (size) {
					if (nodeCrypto) return nodeCrypto.randomBytes(size);
					var out = new Uint8Array(size);
					var g = (typeof crypto != 'undefined' && crypto && crypto.getRandomValues) ? crypto : (typeof window != 'undefined' && window.crypto);
					if (!g) throw new Error('randomBytes is not available in this environment');
					g.getRandomValues(out);
					return NodeBuffer.from(out);
				},
				rsaEncrypt: function (buffer, key) {
					if (!nodeCrypto) throw new Error('rsaEncrypt is not implemented in this host (browser)');
					var padded = NodeBuffer.concat([NodeBuffer.alloc(128 - buffer.length), buffer]);
					return nodeCrypto.publicEncrypt({ key: key, padding: nodeCrypto.constants.RSA_NO_PADDING }, padded);
				}
			},
			// 浏览器宿主明确不实现 zlib（垫片链在 webpack3 下不可用）：
			// 按规范允许的形态返回被拒绝的 Promise，见 RESULT §六.4
			zlib: {
				inflate: function (buf) {
					return Promise.reject(new Error('zlib.inflate is not implemented in this host (browser)'));
				},
				deflate: function (buf) {
					return Promise.reject(new Error('zlib.deflate is not implemented in this host (browser)'));
				}
			}
		},
		currentScriptInfo: {
			name: this.scriptInfo.name,
			description: this.scriptInfo.description,
			version: this.scriptInfo.version,
			author: this.scriptInfo.author,
			homepage: this.scriptInfo.homepage,
			rawScript: this.script
		},
		version: LX_VERSION,
		env: LX_ENV
	};
	return lx;
};

/**
 * 执行脚本并等待 inited。返回 Promise：
 *   resolve(过滤后的源信息)      —— 脚本 send(inited) 成功
 *   reject(初始化失败原因)        —— 脚本头部缺失（构造已抛）/ 执行中抛错 / inited 前任何错误 / 超时
 * 可用 init({timeout: ms}) 覆盖默认 20 秒的初始化超时。
 */
LxHost.prototype.init = function (options) {
	if (this._initPromise) return this._initPromise;
	options = options || {};
	var self = this;
	var timeout = this.initTimeout;
	var timeoutExplicit = this._initTimeoutExplicit;
	if (typeof options.timeout == 'number' && options.timeout > 0) {
		timeout = options.timeout;
		timeoutExplicit = true;
	} else if (typeof options.initTimeout == 'number' && options.initTimeout > 0) {
		timeout = options.initTimeout;
		timeoutExplicit = true;
	}
	this._initPromise = new Promise(function (resolve, reject) {
		self._initResolve = resolve;
		self._initReject = reject;
	});
	this._initTimer = setTimeout(function () {
		if (self._initState !== 0) return;
		self._initState = 2;
		self._initTimer = null;
		self._initReject(new Error('script init timeout after ' + timeout + 'ms'));
	}, timeout);
	// 默认 20 秒超时在 Node 下不吊住进程（老单测有故意不 await init 的）；
	// 显式注入小超时用于验证超时机制时保留 ref，确保测试能观察到 reject。
	if (this._initTimer && !timeoutExplicit && typeof this._initTimer.unref == 'function')
		this._initTimer.unref();
	var sandbox = { lx: this.lx };
	sandbox.globalThis = sandbox;
	this.sandbox = sandbox;
	try {
		var fn = new Function('globalThis', 'lx', this.script);
		fn.call(sandbox, sandbox, this.lx);
	} catch (err) {
		this.reportScriptError(err && err.message ? err.message : String(err));
	}
	return this._initPromise;
};

LxHost.prototype._markInited = function () {
	if (this._initState !== 0) return;
	if (this._initTimer) {
		clearTimeout(this._initTimer);
		this._initTimer = null;
	}
	this._initState = 1;
	this._initResolve(this.initedInfo);
};

/** 浏览器侧把脚本运行期（inited 之前）的异步错误反馈给宿主；inited 之后忽略 */
LxHost.prototype.reportScriptError = function (message) {
	if (this.isInited || this._initState !== 0) return;
	if (this._initTimer) {
		clearTimeout(this._initTimer);
		this._initTimer = null;
	}
	this._initState = 2;
	this._initReject(new Error('script init failed: ' + String(message).substring(0, 1024)));
};

/**
 * 宿主 → 脚本请求：调用脚本注册的 request 回调并校验返回值。
 * 超时 requestTimeout（默认 20000ms）判失败并取消脚本在途的 HTTP 请求。
 */
LxHost.prototype.handleRequest = function (action, source, info) {
	var self = this;
	if (!this.isInited) return Promise.reject(new Error('script not inited'));
	if (typeof this.requestHandler != 'function') return Promise.reject(new Error('Request event is not defined'));

	var src = this.initedInfo.sources[source];
	if (!src) return Promise.reject(new Error('source not declared by script: ' + source));
	if (src.actions.indexOf(action) < 0) return Promise.reject(new Error('action not declared: ' + source + '.' + action));
	if (action === 'musicUrl') {
		var quality = info && info.type;
		if (source === 'local') {
			if (quality != null) return Promise.reject(new Error('local source requires type=null'));
		} else {
			if (quality == null || src.qualitys.indexOf(quality) < 0) {
				return Promise.reject(new Error('quality not declared: ' + source + '.' + quality));
			}
		}
	}

	var timeout = this.requestTimeout;
	return new Promise(function (resolve, reject) {
		var settled = false;
		var cancels = [];
		function finish(reject, err) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			self._currentCancels = null;
			reject(err instanceof Error ? err : new Error(String(err)));
		}
		var timer = setTimeout(function () {
			if (settled) return;
			settled = true;
			// 超时判失败并取消脚本在途请求
			for (var i = 0; i < cancels.length; i++) {
				try { cancels[i](); } catch (e) { /* 取消失败不影响判失败 */ }
			}
			self._currentCancels = null;
			reject(new Error('request timeout after ' + timeout + 'ms'));
		}, timeout);

		var resultPromise;
		self._currentCancels = cancels;
		try {
			resultPromise = self.requestHandler.call(self.lx, { source: source, action: action, info: info });
		} catch (err) {
			self._currentCancels = null;
			finish(reject, new Error('handler error: ' + (err && err.message ? err.message : String(err))));
			return;
		}
		if (!resultPromise || typeof resultPromise.then != 'function') {
			self._currentCancels = null;
			finish(reject, new Error('handler must return a Promise'));
			return;
		}
		resultPromise.then(function (response) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			self._currentCancels = null;
			var verified;
			try {
				switch (action) {
					case 'musicUrl':
						verified = {
							source: source, action: action,
							data: { type: info && info.type, url: verifyUrlResult(response) }
						};
						break;
					case 'pic':
						verified = { source: source, action: action, data: verifyUrlResult(response) };
						break;
					case 'lyric':
						verified = { source: source, action: action, data: verifyLyricInfo(response) };
						break;
					default:
						throw new Error('unsupported action: ' + action);
				}
			} catch (err) {
				reject(err instanceof Error ? err : new Error(String(err)));
				return;
			}
			resolve(verified);
		}, function (err) {
			finish(reject, err);
		});
	});
};

module.exports = {
	LxHost: LxHost,
	parseScriptHeader: parseScriptHeader,
	verifyUrlResult: verifyUrlResult,
	verifyLyricInfo: verifyLyricInfo,
	buildInitedSourceInfo: buildInitedSourceInfo,
	fetchTransport: fetchTransport,
	EVENT_NAMES: EVENT_NAMES,
	ALL_SOURCES: ALL_SOURCES,
	QUALITY_WHITELIST: QUALITY_WHITELIST,
	MAX_URL_LENGTH: MAX_URL_LENGTH,
	MAX_LYRIC_LENGTH: MAX_LYRIC_LENGTH,
	MAX_LYRIC_SUB_LENGTH: MAX_LYRIC_SUB_LENGTH,
	MAX_LYRIC_LX_LENGTH: MAX_LYRIC_LX_LENGTH,
	REQUEST_TIMEOUT: REQUEST_TIMEOUT,
	MAX_REQUEST_TIMEOUT: MAX_REQUEST_TIMEOUT,
	MAX_SCRIPT_LENGTH: MAX_SCRIPT_LENGTH,
	MAX_NAME_LENGTH: MAX_NAME_LENGTH,
	MAX_DESCRIPTION_LENGTH: MAX_DESCRIPTION_LENGTH,
	LX_VERSION: LX_VERSION,
	LX_ENV: LX_ENV
};
