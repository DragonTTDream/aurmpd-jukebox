import { h, Component } from 'preact';
import {UniqueID} from '../util'
import {t} from '../i18n'
import {LxHost, parseScriptHeader, MAX_SCRIPT_LENGTH} from './lxhost'

/*
 * 音源管理界面（G2a）。
 *
 * - 脚本只存在浏览器 localStorage（键 lxSources / lxSourcesUi，与 Subsonic 的
 *   url/username/token/salt 等现成键不冲突），仓库与后端都不存放脚本正文。
 * - 导入路径两条：在线导入（HTTP 链接取回）与本地导入（选 .js 文件读文本）。
 * - 数量（20）、体积（9000000 字符）、逐字节去重、头部注释块，都在界面层校验并
 *   写进导入日志；宿主侧的取链校验在 lxhost.js（规范逐字数值）。
 * - “在线取链播放”最小闭环：调用方给定 musicInfo（name/title/singer/source 四个
 *   字段）→ 启用源的 musicUrl → 校验通过的 URL 按现成 /api/queue/add/play 形状
 *   （player.js:238，端点与请求体形状逐字保留）交给点歌链路。
 * - 取链失败/超时：一行红字写明原因，不静默；取链成功但播放失败：写明“需代流（G3）”。
 * - G3 同源代流：每个源一份“站点主页 + 注入头 JSON + 走代流开关”，播放前把取到的
 *   直链改写成 `<代流基址>?u=<encodeURIComponent(直链)>&h=<base64(头 JSON)>` 再交给
 *   上面的点歌链路（基址存 localStorage，键 lxRelayBase，由设置页编辑；代码逻辑里
 *   不写死地址，只有设置页默认值字符串）。关掉走代流就是把裸 URL 直接交给点歌链路。
 *   依据：mpd 该 build 的 curl 插件没有任何 header 项，防盗链直链直连必挂。
 */

const STORAGE_KEY = 'lxSources';   // 逐条音源记录（含脚本正文，仅存浏览器本地）
const UI_KEY = 'lxSourcesUi';      // 启用状态与顺序（与记录分离，便于按 id 匹配）
/* G3：代流基址存 localStorage 的键（与 Subsonic 的 url/username/token/salt、
   lxSources/lxSourcesUi、notifications/backgroundArt/trackBuffer/lang 都不撞名）。
   逻辑只读这个键；RELAY_DEFAULT_BASE 是设置页默认值字符串，不参与任何判断。 */
export const RELAY_KEY = 'lxRelayBase';
export const RELAY_DEFAULT_BASE = 'http://192.168.1.9:8090/stream';
// 代流缺 h 时注入的固定 UA（与 work/g3/relay/jukebox-relay.py 里的常量逐字一致）
export const RELAY_DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

const MAX_SOURCES = 20;            // 产品约定：最多 20 个已导入源（界面层拦截）
const LOG_LIMIT = 50;

const ONLINE_URL_RX = /^https?:\/\//;
const RELAY_BASE_RX = /^https?:\/\//;
const TARGET_URL_RX = /^https?:\/\//;

/* ---------------- G3 代流：基址、头 JSON、URL 改写 ---------------- */

// 代流基址：运行时读 localStorage；没设过就用设置页默认值字符串
export function relayBase() {
	var stored = '';
	try { stored = localStorage.getItem(RELAY_KEY) || ''; } catch (e) { stored = ''; }
	var base = String(stored).trim();
	return RELAY_BASE_RX.test(base) ? base : RELAY_DEFAULT_BASE;
}

// 头 JSON 里有中文：先 encodeURIComponent 再 unescape 展开成 latin1 字节，btoa 才不炸
export function b64Json(obj) {
	var json = JSON.stringify(obj);
	return btoa(unescape(encodeURIComponent(json)));
}

// 目标直链的主页（取 scheme://host[:port]），站点主页为空时的兜底
function originOf(url) {
	var match = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\/?#]+)/.exec(String(url || ''));
	return match ? match[1] : '';
}

// 注入头 JSON 的默认值：{"Referer":"<站点主页>/","User-Agent":"<固定 UA>"}
export function defaultHeadersJson(homepage, url) {
	var site = String(homepage || '').trim().replace(/\/+$/, '');
	if (site === '') site = originOf(url).replace(/\/+$/, '');
	if (site === '') site = '/';
	return JSON.stringify({ 'Referer': site + '/', 'User-Agent': RELAY_DEFAULT_UA });
}

// 头 JSON 编辑框里的文本 → 代流用的 base64；文本不是合法 JSON 时回退默认头
export function headersToB64(headersJson, homepage, url) {
	var text = String(headersJson || '').trim();
	var obj = null;
	if (text !== '') {
		try { obj = JSON.parse(text); } catch (e) { obj = null; }
	}
	if (obj === null || typeof obj !== 'object' || obj instanceof Array) {
		try { obj = JSON.parse(defaultHeadersJson(homepage, url)); } catch (e) { obj = null; }
	}
	if (obj === null) obj = { 'Referer': '/', 'User-Agent': RELAY_DEFAULT_UA };
	return b64Json(obj);
}

// 改写形状：<基址>?u=<encodeURIComponent(目标URL)>&h=<base64(JSON 头)>
// 基址允许只写到 scheme://host:port（补 /stream），也允许带尾斜杠或尾部的 ?
export function relayTargetUrl(url, homepage, headersJson) {
	var target = String(url || '');
	if (!TARGET_URL_RX.test(target)) return target;   // 非 http(s) 直链不改写
	var endpoint = String(relayBase()).trim().replace(/\?+$/, '').replace(/\/+$/, '');
	var query = encodeURIComponent(target) + '&h=' + headersToB64(headersJson, homepage, target);
	var link = (/\/stream$/.test(endpoint) ? endpoint + '?u=' : endpoint + '/stream?u=');
	return link + query;
}

function loadRecords() {
	try {
		var raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return [];
		var arr = JSON.parse(raw);
		if (!(arr instanceof Array)) return [];
		return arr.filter(function (rec) {
			return rec && typeof rec.script == 'string' && rec.script.length > 0;
		});
	} catch (e) { return []; }
}

function loadUi() {
	try {
		var raw = localStorage.getItem(UI_KEY);
		if (!raw) return [];
		var arr = JSON.parse(raw);
		return (arr instanceof Array) ? arr : [];
	} catch (e) { return []; }
}

export default class Sources extends Component {

	state = {
		records: [],       // [{id, script, info, sources, enabled, status, lastError}]
		log: [],           // 导入日志：一行一条 {time, text}
		onlineUrl: '',
		importing: false,
		playSong: '',
		playSource: '',
		playQuality: '',
		playBusy: false,
		playError: ''      // 红字（取链失败/需代流）
	}

	constructor(props, context) {
		super(props, context);

		this.hosts = {};   // id -> LxHost（按记录脚本实例化）

		this.onOnlineUrlInput = this.onOnlineUrlInput.bind(this);
		this.importOnline = this.importOnline.bind(this);
		this.onFilePicked = this.onFilePicked.bind(this);
		this.onPlaySongInput = this.onPlaySongInput.bind(this);
		this.onPlaySourceSelect = this.onPlaySourceSelect.bind(this);
		this.onPlayQualitySelect = this.onPlayQualitySelect.bind(this);
		this.playOnline = this.playOnline.bind(this);
		this.toggleEnabled = this.toggleEnabled.bind(this);
		this.removeRecord = this.removeRecord.bind(this);
		this.testRecord = this.testRecord.bind(this);
		this.toggleRelay = this.toggleRelay.bind(this);
		this.setHomepage = this.setHomepage.bind(this);
		this.setHeadersJson = this.setHeadersJson.bind(this);

		// UI-4 取词：发起处在本文件（宿主实例 hosts 只在这里可用），结果经事件交回播放视图
		props.events.subscribe({
			subscriber: this,
			event: ["lyricRequest"]
		});
		this.receive = this.receive.bind(this);
		this.requestLyric = this.requestLyric.bind(this);
		this.onLyricRequest = this.onLyricRequest.bind(this);

		this.hydrate();
	}

	/* ---------------- UI-4 取词（spec/ui4.md §一.3，发起处 = 本文件的取链成功处） ----------------
	 *
	 * lx 规范只有三个动作：musicUrl / lyric / pic；本批用 lyric。请求形状（info 原样透传给脚本，
	 * 字段名是本批自定、逐字写进 work/ui1/RESULT-ui4.md）：
	 *   {type: null, musicInfo: {name, song, singer, source, duration, hash, strid, tmid, url, target}}
	 *     name/song = 标题；singer = 艺术家；source = 平台键；duration = 秒；
	 *     hash/strid/tmid = 本批没有上游条目 ID，一律空串；url = 交给点歌链路的播放地址；target = 取到的直链。
	 * 返回值必须过现成宿主校验（lxhost.js:107-112 与常量 63-65：主歌词 string <= 51200、
	 * tlyric/rlyric < 5120、lxlyric < 8192，不合格子项置 null；主项不合格判失败），
	 * 校验不过 ⇒ 事件里带 error ⇒ 播放视图走降级形态。
	 *
	 * 逐字事实（写进结论，不放宽宿主）：宿主白名单里只有 local 源允许声明 lyric 动作
	 * （lxhost.js:47-55），在线平台键（kw/kg/tx/wy/mg/xm）在现成宿主下必然被拒
	 * 「action not declared」⇒ 这里把原因经事件写明，界面显示降级，不静默。
	 */
	requestLyric(record, sourceKey, quality, songInfo) {
		var self = this;
		var info = songInfo || {};
		var url = String(info.url || '');

		function publish(payload) {
			if (self.props.events) self.props.events.publish({event: 'lyricResult', data: payload});
		}

		// spec §一.3 末句：本地条目不发取词请求
		if (sourceKey === 'local') {
			publish({url: url, source: sourceKey, local: true});
			return;
		}

		var src = (record && record.sources) ? record.sources[sourceKey] : null;
		if (!src || !(src.actions instanceof Array) || src.actions.indexOf('lyric') < 0) {
			publish({url: url, source: sourceKey, error: t('lyric.actionUnsupported')});
			return;
		}

		this.hostRequest(record, 'lyric', sourceKey, {
			type: null,
			musicInfo: {
				name: String(info.name || ''),
				song: String(info.song || ''),
				singer: String(info.singer || ''),
				source: sourceKey,
				duration: Number(info.duration || 0),
				hash: String(info.hash || ''),
				strid: String(info.strid || ''),
				tmid: String(info.tmid || ''),
				url: String(info.url || ''),
				target: String(info.target || '')
			}
		}).then(function (r) {
			var d = (r && r.data) ? r.data : {};
			publish({
				url: url, source: sourceKey, quality: quality,
				lyric: d.lyric, tlyric: d.tlyric, rlyric: d.rlyric, lxlyric: d.lxlyric
			});
		}, function (err) {
			publish({url: url, source: sourceKey, error: err && err.message ? err.message : String(err)});
		});
	}

	/** 播放视图的「搜词」按钮：把当前歌名/艺术家填进在线搜索输入框，再向声明了 lyric 的源要词 */
	onLyricRequest(d) {
		var self = this;
		if (!d) return;
		var song = String(d.song || '').trim();
		var singer = String(d.singer || '').trim();
		var text = [song, singer].filter(function (v) { return v !== ''; }).join(' ');
		this.setState({playSong: text});

		var picked = null;
		var key = '';
		function pick(wantKey) {
			self.usableRecords().forEach(function (rec) {
				if (picked) return;
				var s = rec.sources[wantKey];
				if (!s || s.actions.indexOf('lyric') < 0) return;
				picked = rec;
				key = wantKey;
			});
		}
		if (this.state.playSource) pick(this.state.playSource);
		if (!picked) {
			this.usableRecords().forEach(function (rec) {
				if (picked) return;
				Object.keys(rec.sources).forEach(function (k) {
					if (picked) return;
					if (rec.sources[k].actions.indexOf('lyric') >= 0) { picked = rec; key = k; }
				});
			});
		}

		var url = String(d.url || '');
		if (!picked) {
			this.logLine(t('lyric.noSource'));
			if (this.props.events) this.props.events.publish({
				event: 'lyricResult', data: {url: url, source: key, error: t('lyric.noSource')}
			});
			return;
		}
		this.logLine(t('lyric.requested', {source: key, song: text}));
		this.requestLyric(picked, key, null, {
			name: song, song: song, singer: singer,
			duration: Number(d.duration || 0), url: url
		});
	}

	receive(event) {
		if (event && event.event === 'lyricRequest') this.onLyricRequest(event.data);
	}


	/* ---------------- 持久化与恢复 ---------------- */

	hydrate() {
		var self = this;
		var records = loadRecords();
		var ui = loadUi();
		var known = {};
		records.forEach(function (rec) { known[rec.id] = rec; });
		// 顺序/启用状态：UI 记录里有的按 UI 顺序排前，其余按存储顺序排后
		var ordered = [];
		ui.forEach(function (entry) {
			var rec = known[entry.id];
			if (!rec) return;
			rec.enabled = entry.enabled !== false;
			rec.relay = entry.relay !== false;   // G3 走代流：默认开
			self.normalizeRelayFields(rec);
			ordered.push(rec);
		});
		records.forEach(function (rec) {
			var inUi = ui.some(function (entry) { return entry.id === rec.id; });
			if (!inUi) {
				rec.enabled = true;
				rec.relay = true;
				self.normalizeRelayFields(rec);
				ordered.push(rec);
			}
		});
		this.setState({ records: ordered });
		this.logLine(t('sources.restore', {count: ordered.length, max: MAX_SOURCES}));
		ordered.forEach(function (rec) { self.initRecord(rec); });
	}

	save() {
		var records = this.state.records;
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(records.map(function (rec) {
				return {
					id: rec.id, script: rec.script, info: rec.info, sources: rec.sources,
					status: rec.status, lastError: rec.lastError,
					homepage: rec.homepage, headersJson: rec.headersJson
				};
			})));
			localStorage.setItem(UI_KEY, JSON.stringify(records.map(function (rec) {
				return { id: rec.id, enabled: rec.enabled !== false, relay: rec.relay !== false };
			})));
		} catch (e) {
			this.logLine(t('sources.persistFailed', {error: e.message}));
		}
	}

	/* G3：老记录升级 —— 站点主页缺省取脚本头 @homepage，注入头缺省按主页生成，走代流默认开 */
	normalizeRelayFields(rec) {
		var info = rec.info || {};
		if (typeof rec.homepage != 'string') rec.homepage = info.homepage || '';
		if (typeof rec.headersJson != 'string' || String(rec.headersJson).trim() === '') {
			rec.headersJson = defaultHeadersJson(rec.homepage, '');
		}
		if (typeof rec.relay == 'undefined') rec.relay = true;
	}

	/* ---------------- 导入日志 ---------------- */

	logLine(text) {
		var d = new Date();
		var pad = function (n) { return (n < 10 ? '0' : '') + n; };
		var time = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
		this.setState({ log: [{time: time, text: text}].concat(this.state.log).slice(0, LOG_LIMIT) });
	}

	/* ---------------- 导入（在线 / 本地） ---------------- */

	importText(text, origin) {
		if (typeof text != 'string' || text.length === 0) {
			this.logLine(t('sources.invalidHeader'));
			return false;
		}
		if (text.length > MAX_SCRIPT_LENGTH) {
			this.logLine(t('sources.tooLarge', {max: MAX_SCRIPT_LENGTH}));
			return false;
		}
		if (this.state.records.length >= MAX_SOURCES) {
			this.logLine(t('sources.maxReached', {max: MAX_SOURCES}));
			return false;
		}
		var dup = null;
		this.state.records.forEach(function (rec) {
			if (dup == null && rec.script === text) dup = rec;
		});
		if (dup) {
			this.logLine(t('sources.dup', {name: this.displayName(dup)}));
			return false;
		}
		var info = parseScriptHeader(text);
		if (info == null) {
			this.logLine(t('sources.invalidHeader'));
			return false;
		}
		var rec = {
			id: UniqueID(), script: text, info: info, sources: null,
			enabled: true, status: 'pending', lastError: '',
			homepage: info.homepage || '', relay: true,
			headersJson: defaultHeadersJson(info.homepage, '')
		};
		this.setState({ records: this.state.records.concat([rec]) });
		this.save();
		this.logLine(t('sources.importOk', {name: this.displayName(rec), version: info.version, origin: origin}));
		this.initRecord(rec);
		return true;
	}

	displayName(rec) {
		return (rec.info && rec.info.name) ? rec.info.name : t('sources.unnamed');
	}

	importOnline() {
		var self = this;
		var url = String(this.state.onlineUrl || '').trim();
		if (!ONLINE_URL_RX.test(url)) {
			this.logLine(t('sources.badUrl'));
			return;
		}
		this.setState({importing: true});
		this.logLine(t('sources.fetchStart', {url: url}));
		fetch(url).then(function (response) {
			if (!response.ok) {
				throw new Error(t('errors.httpFailed', {status: response.status}));
			}
			return response.text();
		}).then(function (text) {
			self.setState({importing: false, onlineUrl: ''});
			self.importText(text, url);
		}).catch(function (err) {
			self.setState({importing: false});
			self.logLine(t('sources.fetchFailed', {error: err && err.message ? err.message : String(err)}));
		});
	}

	onFilePicked(e) {
		var self = this;
		var file = e.target && e.target.files && e.target.files[0];
		if (!file) return;
		var reader = new FileReader();
		reader.onload = function () {
			self.importText(String(reader.result), file.name);
		};
		reader.onerror = function () {
			self.logLine(t('sources.importFailed', {error: file.name}));
		};
		reader.readAsText(file, 'utf-8');
		e.target.value = '';
	}

	/* ---------------- 初始化（宿主执行脚本，等 inited） ---------------- */

	initRecord(rec) {
		var self = this;
		var host;
		try {
			host = new LxHost(rec.script, {});
		} catch (err) {
			rec.status = 'failed';
			rec.lastError = err.message;
			this.logLine(t('sources.initFailed', {name: this.displayName(rec), error: err.message}));
			this.save();
			this.setState({records: this.state.records});
			return;
		}
		this.hosts[rec.id] = host;
		var detach = null;
		if (typeof window != 'undefined' && typeof window.addEventListener == 'function') {
			// 脚本运行期的异步错误（inited 之前）判初始化失败；inited 之后宿主自动忽略
			var onError = function (event) {
				var msg = event && event.message ? event.message : String(event);
				host.reportScriptError(msg);
			};
			window.addEventListener('error', onError);
			detach = function () { window.removeEventListener('error', onError); };
		}
		host.init().then(function (initedInfo) {
			if (detach) detach();
			rec.status = 'ok';
			rec.sources = initedInfo.sources;
			rec.lastError = '';
			self.logLine(t('sources.initOk', {
				name: self.displayName(rec),
				sources: Object.keys(initedInfo.sources).map(function (key) {
					var qs = initedInfo.sources[key].qualitys;
					return key + (qs.length ? '(' + qs.join('/') + ')' : '');
				}).join(', ') || t('sources.noUsableSource')
			}));
			self.save();
			self.setState({records: self.state.records});
		}, function (err) {
			if (detach) detach();
			rec.status = 'failed';
			rec.lastError = err.message;
			self.logLine(t('sources.initFailed', {name: self.displayName(rec), error: err.message}));
			self.save();
			self.setState({records: self.state.records});
		});
	}

	/* ---------------- 卡片操作：启用 / 删除 / 取链测试 ---------------- */

	toggleEnabled(rec) {
		rec.enabled = rec.enabled === false;
		this.save();
		this.setState({records: this.state.records});
	}

	/* G3：走代流开关 / 站点主页 / 注入头 JSON（都随源记录一起持久化在 localStorage） */
	toggleRelay(rec) {
		rec.relay = rec.relay === false;
		this.save();
		this.setState({records: this.state.records});
	}

	setHomepage(rec, value) {
		rec.homepage = String(value);
		this.save();
		this.setState({records: this.state.records});
	}

	setHeadersJson(rec, value) {
		rec.headersJson = String(value);
		this.save();
		this.setState({records: this.state.records});
	}

	// 注入头编辑框里的文本是否是合法 JSON 对象（不合法时卡片给红字，播放时回退默认头）
	headersJsonBroken(rec) {
		var text = String(rec.headersJson || '').trim();
		if (text === '') return false;
		try {
			var parsed = JSON.parse(text);
			return parsed === null || typeof parsed != 'object' || parsed instanceof Array;
		} catch (e) { return true; }
	}

	removeRecord(rec) {
		if (typeof window != 'undefined' && window.confirm &&
			!window.confirm(t('sources.confirmDelete', {name: this.displayName(rec)}))) return;
		this.setState({
			records: this.state.records.filter(function (r) { return r.id !== rec.id; })
		});
		delete this.hosts[rec.id];
		this.logLine(t('sources.deleted', {name: this.displayName(rec)}));
		this.save();
	}

	testRecord(rec) {
		var self = this;
		var key = this.pickTestSource(rec);
		if (!key) {
			this.logLine(t('sources.noUsableSource'));
			return;
		}
		var quality = rec.sources[key].qualitys[0] || null;
		this.logLine(t('sources.testStart', {name: this.displayName(rec), source: key, quality: quality || '-'}));
		this.hostRequest(rec, 'musicUrl', key, {
			type: key === 'local' ? null : quality,
			musicInfo: {
				name: t('sources.testSong'), title: t('sources.testSong'),
				singer: '', source: key, testId: 'lx-test'
			}
		}).then(function (r) {
			self.logLine(t('sources.testOk', {url: String(r.data.url).substring(0, 80)}));
		}, function (err) {
			self.logLine(t('sources.testFailed', {error: err && err.message ? err.message : String(err)}));
		});
	}

	pickTestSource(rec) {
		if (!rec.sources) return null;
		var keys = Object.keys(rec.sources);
		for (var i = 0; i < keys.length; i++) {
			var s = rec.sources[keys[i]];
			if (s.actions.indexOf('musicUrl') >= 0) return keys[i];
		}
		return null;
	}

	/* 宿主取链：要求记录已初始化（inited），复用宿主的全部校验 */
	hostRequest(rec, action, source, info) {
		var host = this.hosts[rec.id];
		if (!host || rec.status !== 'ok') {
			return Promise.reject(new Error(t('sources.statusPending')));
		}
		return host.handleRequest(action, source, info);
	}

	/* ---------------- 在线取链播放最小闭环 ---------------- */

	onPlaySongInput(e) { this.setState({playSong: e.target.value}); }
	onPlaySourceSelect(e) {
		var key = e.target.value;
		var quality = this.qualityOptions(key)[0] || '';
		this.setState({playSource: key, playQuality: quality, playError: ''});
	}
	onPlayQualitySelect(e) { this.setState({playQuality: e.target.value, playError: ''}); }

	// 平台键 = 启用且已初始化源的声明键交集；音质 = 该键在启用源里的音质并集（白名单交集由宿主保证）
	usableRecords() {
		return this.state.records.filter(function (rec) {
			return rec.enabled !== false && rec.status === 'ok' && rec.sources;
		});
	}

	sourceOptions() {
		var keys = [];
		this.usableRecords().forEach(function (rec) {
			Object.keys(rec.sources).forEach(function (key) {
				if (rec.sources[key].actions.indexOf('musicUrl') >= 0 && keys.indexOf(key) < 0) keys.push(key);
			});
		});
		return keys;
	}

	qualityOptions(sourceKey) {
		if (!sourceKey) return [];
		var qs = [];
		this.usableRecords().forEach(function (rec) {
			var s = rec.sources[sourceKey];
			if (s && s.actions.indexOf('musicUrl') >= 0) {
				s.qualitys.forEach(function (q) { if (qs.indexOf(q) < 0) qs.push(q); });
			}
		});
		return qs;
	}

	playOnline() {
		var self = this;
		var song = String(this.state.playSong || '').trim();
		if (!song) {
			this.setState({playError: t('sources.songPlaceholder')});
			return;
		}
		var sourceKey = this.state.playSource;
		var quality = this.state.playQuality;
		if (!sourceKey) {
			this.setState({playError: t('sources.noUsableSource')});
			return;
		}
		var record = null;
		this.usableRecords().forEach(function (rec) {
			if (record) return;
			var s = rec.sources[sourceKey];
			if (!s || s.actions.indexOf('musicUrl') < 0) return;
			if (sourceKey !== 'local' && s.qualitys.indexOf(quality) < 0) return;
			record = rec;
		});
		if (!record) {
			this.setState({playError: t('sources.noUsableSource')});
			return;
		}
		this.setState({playBusy: true, playError: ''});
		// musicInfo 原样透传给脚本（本批传什么见 RESULT：name/title/singer/source）
		this.hostRequest(record, 'musicUrl', sourceKey, {
			type: sourceKey === 'local' ? null : quality,
			musicInfo: { name: song, title: song, singer: '', source: sourceKey }
		}).then(function (r) {
			var url = String(r.data.url);
			// G3 走代流：开启时先把直链改写成代流地址（关着就是裸 URL 直接进点歌链路）
			var viaRelay = record.relay !== false;
			var playUrl = viaRelay ? relayTargetUrl(url, record.homepage, record.headersJson) : url;
			// 现成点歌链路：/api/queue/add/play 端点与请求体形状逐字保留（player.js:238）
			var tracks = [{ artist: '', album: '', title: song, url: playUrl }];
			if (self.props.events) self.props.events.publish({
				event: 'lxOnlineMeta', data: {url: playUrl, target: url, source: sourceKey, quality: quality}
			});
			// UI-4 取词（spec/ui4.md §一.3）：条目由在线源给出 ⇒ 对该源发起 lyric 动作调用；
			// 本地条目（sourceKey==='local'）不发取词请求（requestLyric 里判，直接交降级形态）。
			// 现成点歌链路与代流改写（上面几行 + 下面的 fetch）逐字未动。
			self.requestLyric(record, sourceKey, quality, {
				name: song, song: song, singer: '', duration: 0,
				url: playUrl, target: url
			});
			return fetch('/api/queue/add/play', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Accept': 'application/json',
				},
				body: JSON.stringify(tracks)
			}).then(function (response) {
				self.setState({playBusy: false});
				if (!response.ok) {
					var err = new Error(t('errors.httpFailed', {status: response.status}));
					var enqueueText = t('sources.playEnqueueFailed', {error: err.message}) + ' ' + t('sources.relayHint');
					self.setState({playError: enqueueText});
					self.logLine(enqueueText);
					return;
				}
				var via = viaRelay ? t('sources.viaRelay') : t('sources.viaDirect');
				self.logLine(t('sources.playOk', {url: url.substring(0, 80), via: via}));
			});
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			// 取链失败/超时/校验不过：写明原因 + 「可尝试开启走代流」
			var failText = t('sources.playFailed', {error: msg}) + ' ' + t('sources.relayHint');
			self.setState({playBusy: false, playError: failText});
			self.logLine(failText);
		});
	}

	/* ---------------- 渲染 ---------------- */

	statusLabel(rec) {
		if (rec.status === 'ok') return t('sources.statusOk');
		if (rec.status === 'failed') return t('sources.statusFailed');
		return t('sources.statusPending');
	}

	renderCard(rec) {
		var self = this;
		var info = rec.info || {};
		var headersBroken = this.headersJsonBroken(rec);
		var chips = rec.sources ? Object.keys(rec.sources).map(function (key) {
			var s = rec.sources[key];
			return (
				<span key={rec.id + ':' + key} className="lx-chip">
					{key}: {s.qualitys.length ? s.qualitys.join('/') : 'lyric/pic'}
				</span>
			);
		}) : null;
		return (
			<div className="lx-card" key={rec.id}>
				<div className="lx-card-head">
					<span className="lx-card-name">{this.displayName(rec)}</span>
					{info.version ? <span className="lx-card-version">v{info.version}</span> : null}
					<span className={'lx-card-status ' + rec.status}>{this.statusLabel(rec)}</span>
				</div>
				{info.author ? <div className="lx-card-meta">{t('sources.author')}: {info.author}</div> : null}
				{info.description ? <div className="lx-card-meta">{t('sources.description')}: {info.description}</div> : null}
				<div className="lx-card-sources">{chips}</div>
				{rec.status === 'failed' && rec.lastError ? <div className="lx-card-error">{rec.lastError}</div> : null}
				{/* G3：站点主页 + 注入头 JSON + 走代流开关（缺省 @homepage / 默认头 / 开） */}
				<div className="lx-card-relay">
					<label className="lx-card-relay-toggle">
						<input type="checkbox" checked={rec.relay !== false}
							onClick={function () { self.toggleRelay(rec); }} />
						{t('sources.relayLabel')}
					</label>
					<input className="lx-card-homepage" type="text" placeholder={t('sources.homepagePlaceholder')}
						value={rec.homepage || ''}
						onInput={function (e) { self.setHomepage(rec, e.target.value); }} />
					<textarea className="lx-card-headers" rows="2" spellcheck="false"
						placeholder={t('sources.headersPlaceholder')}
						value={rec.headersJson || ''}
						onInput={function (e) { self.setHeadersJson(rec, e.target.value); }} />
					{headersBroken ? <div className="lx-card-error">{t('sources.headersInvalid')}</div> : null}
					{rec.relay !== false ?
						<div className="lx-card-relay-base">{t('sources.relayBaseNote', {base: relayBase()})}</div> :
						<div className="lx-card-relay-base">{t('sources.relayOffNote')}</div>}
				</div>
				<div className="lx-card-actions">
					<label className="lx-card-toggle">
						<input type="checkbox" checked={rec.enabled !== false} onClick={function () { self.toggleEnabled(rec); }} />
						{t('sources.enabledLabel')}
					</label>
					<button className="ui mini basic button" disabled={rec.status !== 'ok'}
						onClick={function () { self.testRecord(rec); }}>{t('sources.test')}</button>
					<button className="ui mini basic red button"
						onClick={function () { self.removeRecord(rec); }}>{t('sources.delete')}</button>
				</div>
			</div>
		);
	}

	render() {
		var self = this;
		var sourceKeys = this.sourceOptions();
		var qualityKeys = this.qualityOptions(this.state.playSource);

		return (
			<div className="ui basic segment lx-sources">
				<div className="lx-safety">
					<i className="shield icon"></i>
					{t('sources.safetyNote')}
				</div>

				<div className="lx-import-zone">
					<div className="lx-import-head">
						{t('sources.title')}
						<span className="lx-count">{t('sources.count', {count: this.state.records.length, max: MAX_SOURCES})}</span>
					</div>
					<div className="lx-import-row">
						<input className="lx-online-input" type="text" placeholder={t('sources.onlinePlaceholder')}
							value={this.state.onlineUrl}
							onInput={function (e) { self.setState({onlineUrl: e.target.value}); }}
							onKeydown={function (e) { if (e.key === 'Enter') self.importOnline(); }} />
						<button className="ui mini primary button" disabled={this.state.importing}
							onClick={this.importOnline}>{this.state.importing ? t('sources.importing') : t('sources.import')}</button>
						<label className="ui mini basic button lx-local-import">
							<input type="file" accept=".js,.javascript" onChange={this.onFilePicked} />
							{t('sources.localImport')}
						</label>
					</div>
				</div>

				<div className="lx-play-zone">
					<div className="lx-import-head">{t('sources.playTitle')}</div>
					<div className="lx-import-row">
						<input className="lx-play-song" type="text" placeholder={t('sources.songPlaceholder')}
							value={this.state.playSong}
							onInput={function (e) { self.setState({playSong: e.target.value}); }} />
						<select className="lx-play-source" value={this.state.playSource} onChange={this.onPlaySourceSelect}>
							<option value="">{t('common.selectOption')}</option>
							{sourceKeys.map(function (key) { return <option value={key}>{key}</option>; })}
						</select>
						<select className="lx-play-quality" value={this.state.playQuality} onChange={this.onPlayQualitySelect}>
							{qualityKeys.length === 0 && this.state.playSource === 'local' ?
								<option value="">{t('sources.qualityNone')}</option> : null}
							{qualityKeys.map(function (q) { return <option value={q}>{q}</option>; })}
						</select>
						<button className="ui mini primary button" disabled={this.state.playBusy}
							onClick={this.playOnline}>{this.state.playBusy ? t('sources.busy') : t('sources.play')}</button>
					</div>
					{this.state.playError ? <div className="lx-error">{this.state.playError}</div> : null}
				</div>

				<div className="lx-cards">
					{this.state.records.length === 0 ?
						<div className="lx-empty">{t('sources.noSources')}</div> :
						this.state.records.map(function (rec) { return self.renderCard(rec); })}
				</div>

				<div className="lx-log">
					{this.state.log.map(function (line) {
						return <div className="lx-log-line"><span className="lx-log-time">{line.time}</span> {line.text}</div>;
					})}
				</div>
			</div>
		);
	}
}
