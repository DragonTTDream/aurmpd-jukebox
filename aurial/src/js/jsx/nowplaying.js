import { h, Component } from 'preact';
import {SecondsToTime} from '../util'
import {t} from '../i18n'
import {CoverArt} from './common'
import {VinylCover} from './vinyl'
import {PlayerStopButton, PlayerShuffleButton, PlayerModeButton, PlayerPriorButton, PlayerPlayToggleButton, PlayerNextButton} from './player'
import {parseLrc, parseLxLyric, findIndex, shiftLines, shiftKtv, currentLines, pickTranslation, splitWords, formatTime} from './lrc'
import {API} from '../api.js'
import {EVENTS} from '../wsProtocol.js'
// B5 本地歌词（2027-01-01）：取数封装在 localLyricStore.js（照 settingsStore.js 形状），
// 本文件不新增 fetch 调用点 —— 唯一的 fetch 仍是下面那一条 API.QUEUE
import {localLyricPath, fetchLocalLyric} from './localLyricStore'

const fetch = require('node-fetch');

/*
 * 主播放视图（UI-1）：现在播放 + 队列缩略列表 + 音量。
 *
 * 数据来源（全部是现成状态，不新增任何请求）：
 *   - "mpdstatus" 事件：player.js:59 把 WS 广播的 mpd state 转发到事件总线；
 *     字段来自后端 src/mpd_client.c:1180-1183（state/volume/repeat/single/
 *     crossfade/consume/random/songpos/elapsedTime/totalTime/currentsongid/
 *     queueLength/queueVersion）。音量当前值就是这里的 volume（0..100 整数）。
 *   - 队列：与 queue.js:29 完全相同的一次 fetch(API.QUEUE)（URL、请求形状逐字
 *     保留），起手式也与 queue.js:13 一样——mount 时广播一次 "playerEnqueued"。
 *   - 当前播放曲目：队列条目里 queue_sid == state.currentsongid 的那一条；
 *     tracklist.js:38 广播的 "songchange" 同样接受，作为队列还没拉出来时的补充。
 *   - 设置音量：沿用现成事件 "playerVolume"（player.js:165-173 负责换算并下发
 *     MPD_API_SET_VOLUME），本组件只发事件，不碰 WS 命令格式。
 *
 * 音质徽标：/api/queue 的曲目 JSON 只有 artist/title/album/url/track/year/
 * duration/queue_sid（src/song.cpp:78-87），没有码率与采样率，所以只能按 URI
 * 后缀分「无损 / 有损 / 未知」三档，不为此新增任何请求。
 *
 * 歌词区域（UI-4，class 含 nowplaying-lyric）：
 *   - 歌词数据来自取词链路：sources.js 在在线取链成功后（lxOnlineMeta 同一处）对该源
 *     发起 `lyric` 动作，返回值过 lxhost 的现成校验后经事件 `lyricResult` 交回本组件；
 *     解析与行定位全部在 lrc.js（纯函数）。**歌词正文只存在于本组件 state 内存里**
 *     （spec §一.5：不写浏览器本地存储、不写文件、不发网络），换曲即丢弃。
 *   - 播放进度只用现成 mpdstate 的 elapsedTime（player.js:59 转发的 WS 推送），
 *     本组件不自起计时器估位置（spec §一.1）：当前行 = findIndex(平移后的行, elapsed)。
 *   - 滚动 = 以当前行为中心的 5 行窗口随进度滑动（桌面 CSS 隐藏最外两行 = 3 行，
 *     竖屏 media query 全显 = 5 行），当前行大字高亮、上一行淡、下一行常规。
 *   - 逐字（KTV）：lxlyric 可解析时按字推进（已过字实色、未到字淡色）；解析不了就整行
 *     高亮，并在界面写明「lxlyric 不可解析 ⇒ 整行模式」（spec §一.7：不许静默）。
 *   - 无歌词降级形态（大字歌名 + 艺术家 + 「搜词」按钮 + 粘贴歌词框 + 应用按钮）：
 *     本地条目不发取词请求，也走这条降级形态，绝不留空面板（spec §一.4）。
 *   - 校准控件（偏移 -0.6/0/+0.6 秒、字号 3 档、显示时间戳、显示翻译行）属**用户偏好**，
 *     存 localStorage 键 lxLyricPrefs（只存偏好，绝不存歌词正文）。
 */

const LOSSLESS = ['flac', 'wav', 'ape', 'aif', 'aiff', 'alac', 'dsf', 'dff', 'wv'];
const LOSSY = ['mp3', 'm4a', 'm4b', 'aac', 'ogg', 'opus', 'wma', 'mp4', 'mka', 'm4r'];

// 队列缩略列表最多显示条数（spec UI-1 目标 3：前 6 条）
const QUEUE_THUMBS = 6;

/* ---------------- UI-4 歌词面板常量与用户偏好（spec §一.6 逐字数值） ---------------- */

// 校准偏移三档（秒）：加到每行时间戳上 ⇒ 正值让歌词延后出现、负值提前（约定见 RESULT-ui4）
const LYRIC_OFFSETS = [-0.6, 0, 0.6];
// 字号三档（class 后缀 font-s / font-m / font-l）
const LYRIC_FONTS = ['s', 'm', 'l'];
// 当前行上下各 2 行：竖屏 5 行全显，桌面 CSS 隐藏最外两行 = 3 行
const LYRIC_WINDOW = 2;
// 用户偏好持久化键（校准/字号/两个显示开关）—— 只存偏好，歌词正文不落盘
const LYRIC_PREF_KEY = 'lxLyricPrefs';

function defaultLyricPrefs() {
	return { offset: 0, font: 1, ts: false, trans: true };
}

/** 读偏好：只认三个合法偏移档与三档字号，其它值一律回默认 */
function loadLyricPrefs() {
	var out = defaultLyricPrefs();
	try {
		var raw = localStorage.getItem(LYRIC_PREF_KEY);
		if (!raw) return out;
		var obj = JSON.parse(raw);
		if (!obj || typeof obj !== 'object') return out;
		if (LYRIC_OFFSETS.indexOf(Number(obj.offset)) >= 0) out.offset = Number(obj.offset);
		var f = Number(obj.font);
		if (f === 0 || f === 1 || f === 2) out.font = f;
		if (typeof obj.ts === 'boolean') out.ts = obj.ts;
		if (typeof obj.trans === 'boolean') out.trans = obj.trans;
	} catch (e) {
		return defaultLyricPrefs();
	}
	return out;
}

function saveLyricPrefs(prefs) {
	try { localStorage.setItem(LYRIC_PREF_KEY, JSON.stringify(prefs)); } catch (e) { /* 偏好写不进不影响显示 */ }
}

export function uriOf(track) {
	if (!track) return '';
	return String(track.url || track.id || '');
}

/** 来源标记：http(s):// 开头的 URI 是在线（Subsonic 流），其它是本地文件 */
export function isOnline(track) {
	var uri = uriOf(track);
	return uri.indexOf('http://') === 0 || uri.indexOf('https://') === 0;
}

function extensionOf(uri) {
	var clean = String(uri).split('#')[0].split('?')[0];
	var slash = clean.lastIndexOf('/');
	var dot = clean.lastIndexOf('.');
	if (dot < 0 || dot < slash || clean.length - dot > 6) return '';
	return clean.substring(dot + 1).toLowerCase();
}

export function qualityKey(track) {
	var ext = extensionOf(uriOf(track));
	if (LOSSLESS.indexOf(ext) >= 0) return 'nowplaying.qualityLossless';
	if (LOSSY.indexOf(ext) >= 0) return 'nowplaying.qualityLossy';
	return 'nowplaying.qualityUnknown';
}

/* P3：真实平台名（i18n 成对键），未知平台/无来源时按在线/本地回落 */
const PLATFORM_KEYS = {
	kuwo: 'source.kuwo', kw: 'source.kw', kg: 'source.kg', tx: 'source.tx',
	wy: 'source.wy', mg: 'source.mg', local: 'source.local'
};

/** 播放项的真实平台：优先 playing.source，其次 lxOnlineMeta 的 source（按 url 对号） */
function platformOf(track, meta) {
	var direct = (track && track.source != null) ? String(track.source).trim() : '';
	if (direct !== '') return direct;
	if (meta && meta.source && String(meta.url) === uriOf(track)) return String(meta.source).trim();
	return '';
}

function sourceKey(track, meta) {
	var platform = platformOf(track, meta);
	if (platform !== '' && PLATFORM_KEYS[platform]) return PLATFORM_KEYS[platform];
	return isOnline(track) ? 'nowplaying.sourceOnline' : 'nowplaying.sourceLocal';
}

function statusKey(code) {
	if (code == 2) return 'nowplaying.statusPlaying';
	if (code == 3) return 'nowplaying.statusPaused';
	return 'nowplaying.statusStopped';
}

export default class NowPlaying extends Component {
	_queueReq = 0;
	state = {
		mpdstate: null,  // 最近一次 mpd status（player.js 从 WS 转发）
		playing: null,   // 当前播放曲目（队列条目）
		queue: null,
		lxmeta: null,    // G2a: 在线取链时音源侧附带的 {url, source, quality}
		volume: 1.0,     // 0..1，与 player.js:25 的 state.volume 同单位
		lyric: null,     // UI-4 歌词数据（只在内存里）：{key,status,raw,offset,ktvRaw,tlines,ktvUnparsed,message}
		lyricCache: {},  // UI-4 按键歌词缓存（只在内存里，不落盘）：取词结果比播放早到时先存这里，切到那一首时启用
		prefs: loadLyricPrefs(),  // UI-4 校准/字号/显示开关（用户偏好，可持久化）
		lyricOpen: false,  // UI-6：歌词面板默认折叠，标题行显示当前行文本
		paste: ''        // 降级形态里的粘贴歌词文本框（内存，切换曲目即清）
	}

	constructor(props, context) {
		super(props, context);

		this._eventSub = {
			subscriber: this,
			event: ["mpdstatus", "songchange", "playerEnqueued", "playerVolume", "lxOnlineMeta", "lyricResult"]
		};
		props.events.subscribe(this._eventSub);

		this.fetchQueue = this.fetchQueue.bind(this);
		this.mpdstatus = this.mpdstatus.bind(this);
		this.setPlaying = this.setPlaying.bind(this);
		this.applyLyricResult = this.applyLyricResult.bind(this);
		this.onSearchLyric = this.onSearchLyric.bind(this);
		this.onLocalLyric = this.onLocalLyric.bind(this);
		this.onApplyPaste = this.onApplyPaste.bind(this);
		this.onOffsetPick = this.onOffsetPick.bind(this);
		this.onFontPick = this.onFontPick.bind(this);
		this.onToggleTs = this.onToggleTs.bind(this);
		this.onToggleTrans = this.onToggleTrans.bind(this);
		this.toggleLyric = this.toggleLyric.bind(this);
	}

	componentDidMount() {
		// 与 queue.js:13 同一起手式：广播一次入队事件，把队列拉出来
		this.props.events.publish({event: "playerEnqueued"});
	}

	componentWillUnmount() {
		this._queueReq++;
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus": this.mpdstatus(event.data); break;
			case "songchange": this.setPlaying(event.data); break;
			case "playerEnqueued": this.fetchQueue(); break;
			// 音量是本地拖动的即时值：先按事件更新显示，服务端 volume 到了再校准
			case "playerVolume": this.setState({volume: event.data}); break;
			// G2a: 音源取链成功后附带在线元数据（url -> 平台键 + 音质），徽标据此显示
			case "lxOnlineMeta":
				// UI-4：同一次取链随后就发 lyric 取词请求（sources.js），这里先把「等结果」的
				// 条目键记下来，取词返回按 url 对号，过期/别人的结果一律丢弃
				this.setState({
					lxmeta: event.data,
					lyric: {
						key: String(event.data && event.data.url ? event.data.url : ''),
						status: 'loading', raw: [], offset: 0, ktvRaw: null, tlines: [],
						hasLx: false, ktvUnparsed: false, message: t('lyric.loading')
					}
				});
				break;
			// UI-4: 取词返回（已过 lxhost 的现成校验，见 lxhost.js:107-112），不合格走降级
			case "lyricResult": this.applyLyricResult(event.data); break;
		}
	}

	fetchQueue() {
		var reqId = ++this._queueReq;
		fetch(API.QUEUE)
		.then(response => {
			if (!response.ok) {
				throw new Error(t('errors.httpFailed', {status: response.status}));
			}
			return response.json();
		})
		.then((data) => {
			if (reqId !== this._queueReq) return;  // 并发请求只接受最新一次响应
			var next = {queue: data, playing: this.currentTrack(data, this.state.mpdstate)};
			// 换曲（含队列拉出来后才知道的换曲）：缓存里有这一首的结果就用它，没有才丢弃歌词正文。
			// G10（T-41 残留红的根因）：currentTrack 在队列里找不到 currentsongid 时返回 null（见 :224），
			// 队列拉取与 mpd 帧之间的抖动窗口会 momentarily 把键变成空串——那一刻清空歌词就再也回不来了。
			// 所以只有「换到另一首非空曲目」才算换曲。
			var nextUri = uriOf(next.playing);
			if (nextUri !== '' && nextUri !== uriOf(this.state.playing)) {
				var hit = this.takeCachedLyric(nextUri);
				next.paste = '';
				if (hit) { next.lyric = hit.lyric; next.lyricCache = hit.lyricCache; }
				else if (this.state.lyric && this.state.lyric.key === nextUri) { /* 已经是这一首的歌词，保留 */ }
				else next.lyric = null;
			}
			this.setState(next);
		})
		.catch(error => {
			if (reqId !== this._queueReq) return;
			console.error('request error:', error.message);
			if (this.props.events) {
				this.props.events.publish({
					event: 'message',
					data: {text: t('player.queueUpdateFailed', {error: error.message}), type: 'error', icon: 'warning sign'}
				});
			}
		});
	}

	/** 当前播放条目 = 队列里 queue_sid 等于 state.currentsongid 的那一条 */
	badgeQuality(track) {
		var meta = this.state.lxmeta;
		if (isOnline(track) && meta && String(meta.url) === uriOf(track)) {
			var platform = platformOf(track, meta);
			var label = (platform !== '' && PLATFORM_KEYS[platform]) ? t(PLATFORM_KEYS[platform]) : t('nowplaying.sourceOnline');
			return label + ' · ' + String(meta.quality || t('nowplaying.qualityUnknown'));
		}
		return t(qualityKey(track));
	}

	currentTrack(queue, mpds) {
		if (!queue || !queue.length || !mpds) return null;
		for (var i = 0; i < queue.length; i++) {
			if (queue[i].queue_sid != null && queue[i].queue_sid == mpds.currentsongid) {
				return queue[i];
			}
		}
		return null;
	}

	mpdstatus(mpds) {
		if (!mpds) return;

		var next = {mpdstate: mpds};
		var current = this.currentTrack(this.state.queue, mpds);
		if (current || (mpds.currentsongid != null && mpds.currentsongid >= 0)) {
			next.playing = current;
		}
		// 换曲：歌词只在内存里，条目键一变就丢（spec §一.5）；缓存里已有这一首的结果则启用它
		if (next.playing != null && uriOf(next.playing) !== uriOf(this.state.playing)) {
			var nextKey = uriOf(next.playing);
			var hit = this.takeCachedLyric(nextKey);
			next.paste = '';
			if (hit) { next.lyric = hit.lyric; next.lyricCache = hit.lyricCache; }
			else if (this.state.lyric && this.state.lyric.key === nextKey) { /* 已经是这一首的歌词，保留 */ }
			else next.lyric = null;
		}
		// 音量当前值：mpd state 里的 volume 是 0..100 整数，换算成 0..1
		if (mpds.volume != null && !this.drag) {
			next.volume = Math.min(1, Math.max(0, Number(mpds.volume) / 100));
		}
		this.setState(next);
	}

	/* ---------------- UI-4 歌词：换曲丢弃 / 取词返回落地 / 降级控件 / 校准偏好 ---------------- */

	/** 当前播放条目的键 = 它的 URI（与 lxOnlineMeta 的 url、lyricResult 的 url 同一把键） */
	setPlaying(track) {
		var next = {playing: track};
		if (uriOf(track) !== '' && uriOf(track) !== uriOf(this.state.playing)) {
			// 换曲：缓存里有这一首的结果就用它（取走），没有才照旧丢弃。
			// 键为空（条目查不到，状态抖动）时不清，见 :200 处同条纪律（G10）。
			var hitKey = uriOf(track);
			var hit = this.takeCachedLyric(hitKey);
			next.paste = '';
			if (hit) { next.lyric = hit.lyric; next.lyricCache = hit.lyricCache; }
			else if (this.state.lyric && this.state.lyric.key === hitKey) { /* 已经是这一首的歌词，保留 */ }
			else next.lyric = null;
		}
		this.setState(next);
	}

	/**
	 * 取词返回落地（形状 = lxhost 校验后的 {lyric, tlyric, rlyric, lxlyric}，见 lxhost.js:107-112）。
	 * 只接两种结果：与当前播放条目同键，或与自己正在等的那次取词同键；其它（过期/别人的）一律丢。
	 * 解析不出任何时间戳 / 取词失败 / 源没声明 lyric ⇒ status 非 'ok' ⇒ 渲染走降级形态。
	 */
	applyLyricResult(data) {
		if (!data) return;
		var self = this;
		var key = String(data.url != null ? data.url : (data.target != null ? data.target : ''));
		var cur = this.state.lyric;
		var playingKey = uriOf(this.state.playing);
		var waiting = !!(cur && cur.key === key && cur.status === 'loading');
		// 自动取词在入队成功那一刻就发起（sources.js:450），结果常常比 mpd 首帧早到：
		// 那时 state.playing 还是上一首 ⇒ 不再直接丢弃，先按键存进 lyricCache（内存），
		// 由「切到那一首」的换曲处启用（见 takeCachedLyric）；正在等的那次（loading）照旧直接落地
		var cacheOnly = (key !== playingKey) && !waiting;
		if (cur && cur.key === key && cur.status !== 'loading') return;  // 已有结果，不重复落地

		function shell(status, extra) {
			var base = {
				key: key, status: status, raw: [], offset: 0, ktvRaw: null, tlines: [],
				hasLx: false, ktvUnparsed: false, message: ''
			};
			if (extra) Object.keys(extra).forEach(function (k) { base[k] = extra[k]; });
			return base;
		}

		/** 落地：对号成功进 state.lyric；早到只进按键缓存，缓存里那份不会被别的歌渲染 */
		function land(result) {
			if (!cacheOnly) { self.setState({lyric: result}); return result; }
			var cache = {};
			var old = self.state.lyricCache || {};
			Object.keys(old).forEach(function (k) { cache[k] = old[k]; });
			cache[key] = result;
			self.setState({lyricCache: cache});
			return result;
		}

		if (data.error) {
			return land(shell('error', {message: t('lyric.fetchFailed', {error: String(data.error)})}));
		}
		// 本地条目不发取词请求（spec §一.3 末句）：sources.js 直接回 local 标记 ⇒ 降级形态
		if (data.local) {
			return land(shell('none', {message: t('lyric.localNote')}));
		}

		var parsed = parseLrc(data.lyric);
		if (!parsed.valid || parsed.lines.length === 0) {
			return land(shell('none', {message: t('lyric.none')}));
		}

		var hasLx = (typeof data.lxlyric === 'string' && data.lxlyric.length > 0);
		var lx = hasLx ? parseLxLyric(data.lxlyric) : null;
		var ktvRaw = (lx && lx.ktv) ? lx.lines : null;
		// spec §一.7：上游给了 lxlyric 而解析不了 ⇒ 整行模式，并写明（不许静默）
		var ktvUnparsed = hasLx && !ktvRaw;

		var tl = (typeof data.tlyric === 'string' && data.tlyric.length > 0) ? parseLrc(data.tlyric) : null;
		var tlines = (tl && tl.valid) ? shiftLines(tl.lines, tl.offset) : [];

		return land(shell('ok', {
			raw: parsed.lines, offset: parsed.offset, ktvRaw: ktvRaw, tlines: tlines,
			hasLx: hasLx, ktvUnparsed: ktvUnparsed
		}));
	}

	/** 按键取缓存（纯函数式取走）：命中返回 {lyric, lyricCache}，没有返回 null */
	takeCachedLyric(key) {
		var cache = this.state.lyricCache || {};
		var hit = key ? cache[key] : null;
		if (!hit) return null;
		var rest = {};
		Object.keys(cache).forEach(function (k) { if (k !== key) rest[k] = cache[k]; });
		return {lyric: hit, lyricCache: rest};
	}

	/** 「搜词」：把当前歌名/艺术家填进在线搜索输入框（sources.js 收 lyricRequest 后填），并向音源要词 */
	onSearchLyric() {
		var playing = this.state.playing;
		if (!playing) return;
		var key = uriOf(playing);
		var meta = this.state.lxmeta;
		var source = (meta && String(meta.url) === key) ? String(meta.source || '') : '';
		if (this.props.events) {
			this.props.events.publish({
				event: 'lyricRequest',
				data: {
					song: String(playing.title || playing.url || ''),
					singer: String(playing.artist || ''),
					duration: Number(playing.duration || 0),
					url: key,
					source: source
				}
			});
		}
		this.setState({lyric: {
			key: key, status: 'loading', raw: [], offset: 0, ktvRaw: null, tlines: [],
			hasLx: false, ktvUnparsed: false, message: t('lyric.loading')
		}});
	}

	/** B5 本地歌词：向服务端要当前条目同名的 .lrc（服务端自己解析曲库根，UI 不碰文件系统路径）。
	 *  在线直链没有本地文件 ⇒ 直说，不发请求（localLyricPath 对 http(s) URI 回空串）。 */
	onLocalLyric() {
		var playing = this.state.playing;
		if (!playing) return;
		var key = uriOf(playing);
		var self = this;
		var path = localLyricPath(playing);
		if (path === '') {
			this.setState({lyric: {
				key: key, status: 'none', raw: [], offset: 0, ktvRaw: null, tlines: [],
				hasLx: false, ktvUnparsed: false, message: t('lyric.localOnlineSkip')
			}});
			return;
		}
		this.setState({lyric: {
			key: key, status: 'loading', raw: [], offset: 0, ktvRaw: null, tlines: [],
			hasLx: false, ktvUnparsed: false, message: t('lyric.localLoading')
		}});
		fetchLocalLyric(path).then(function (text) {
			var landed = self.applyLyricResult({url: key, lyric: text});
			var count = (landed && landed.raw) ? landed.raw.length : 0;
			if (self.props.events) self.props.events.publish({
				event: 'message',
				data: {text: t('lyric.localOk', {count: count}), type: 'success', icon: 'music'}
			});
		}, function (err) {
			var detail = (err && err.message) ? err.message : String(err);
			self.setState({lyric: {
				key: key, status: 'none', raw: [], offset: 0, ktvRaw: null, tlines: [],
				hasLx: false, ktvUnparsed: false, message: t('lyric.localNone', {error: detail})
			}});
		});
	}

	/** 粘贴歌词：只在内存里解析、显示（spec §一.5：不写浏览器本地存储、不写文件、不发网络） */
	onApplyPaste() {
		if (this.state.playing == null) return;
		var parsed = parseLrc(this.state.paste);
		var key = uriOf(this.state.playing);
		if (!parsed.valid || parsed.lines.length === 0) {
			this.setState({lyric: {
				key: key, status: 'none', raw: [], offset: 0, ktvRaw: null, tlines: [],
				hasLx: false, ktvUnparsed: false, message: t('lyric.pasteEmpty')
			}});
			return;
		}
		this.setState({lyric: {
			key: key, status: 'ok', raw: parsed.lines, offset: parsed.offset, ktvRaw: null,
			tlines: [], hasLx: false, ktvUnparsed: false, message: '', pasted: true
		}});
		if (this.props.events) this.props.events.publish({
			event: 'message',
			data: {text: t('lyric.pasteOk', {count: parsed.lines.length}), type: 'success', icon: 'music'}
		});
	}

	/** 校准偏好（偏移三档 / 字号三档 / 两个显示开关）：写 localStorage 的只是偏好，不含歌词正文 */
	setLyricPrefs(part) {
		var next = {
			offset: this.state.prefs.offset, font: this.state.prefs.font,
			ts: this.state.prefs.ts, trans: this.state.prefs.trans
		};
		Object.keys(part).forEach(function (k) { next[k] = part[k]; });
		saveLyricPrefs(next);
		this.setState({prefs: next});
	}

	onOffsetPick(value) { this.setLyricPrefs({offset: Number(value)}); }
	onFontPick(index) { this.setLyricPrefs({font: Number(index)}); }
	onToggleTs() { this.setLyricPrefs({ts: !this.state.prefs.ts}); }
	onToggleTrans() { this.setLyricPrefs({trans: !this.state.prefs.trans}); }

	/** 歌词面板折叠开关（默认折叠；偏好形状不变，折叠状态不写本地存储） */
	toggleLyric() {
		this.setState({lyricOpen: !this.state.lyricOpen});
	}

	render() {
		var mpds = this.state.mpdstate;
		var playing = this.state.playing;
		var stateCode = mpds ? mpds.state : 1; // 1=stop 2=play 3=pause
		var elapsed = (mpds && mpds.elapsedTime) ? mpds.elapsedTime : 0;
		// 与 player.js:446-450 同口径：state 的 totalTime 为 0 时优先曲目自身时长
		var total = (mpds && mpds.totalTime) ? mpds.totalTime
			: ((playing && playing.duration) ? playing.duration : 0);
		var percent = total > 0 ? Math.min(100, (elapsed / total) * 100) : 0;

		/* ---- UI-4 歌词行定位：只用现成 elapsed（spec §一.1，不自起计时器），偏移=文件级+校准 ---- */
		var prefs = this.state.prefs;
		var lyric = this.state.lyric;
		var playingKey = uriOf(playing);
		var lyricOk = !!(playing != null && lyric && lyric.status === 'ok' && lyric.key === playingKey && lyric.raw.length > 0);
		var lyricLines = [], lyricIndex = -1, lyricRows = [], lyricKtv = null, lyricTrans = null;
		if (lyricOk) {
			var delta = (lyric.offset || 0) + prefs.offset;
			lyricLines = shiftLines(lyric.raw, delta);
			lyricIndex = findIndex(lyricLines, elapsed);
			lyricRows = currentLines(lyricLines, lyricIndex, LYRIC_WINDOW);
			if (lyric.ktvRaw && lyric.ktvRaw.length) lyricKtv = shiftKtv(lyric.ktvRaw, delta);
			if (prefs.trans && lyricIndex >= 0 && lyric.tlines.length > 0) {
				lyricTrans = pickTranslation(lyric.tlines, lyricLines[lyricIndex].time);
			}
		}
		var lyricWords = null;
		if (lyricKtv && lyricIndex >= 0) {
			var ktvIdx = findIndex(lyricKtv, lyricLines[lyricIndex].time);
			if (ktvIdx >= 0 && Math.abs(lyricKtv[ktvIdx].time - lyricLines[lyricIndex].time) < 0.05) {
				var split = splitWords(lyricKtv[ktvIdx], elapsed);
				if (!split.whole) lyricWords = split.words;
			}
		}
		var lyricTitle = playing != null ? (playing.title || t('player.nothingPlaying')) : t('player.nothingPlaying');
		var lyricNote = t('player.nothingPlaying');
		if (lyricOk) lyricNote = '';
		else if (playing != null) {
			if (lyric && lyric.key === playingKey && lyric.status === 'loading') lyricNote = t('lyric.loading');
			else if (lyric && lyric.key === playingKey && lyric.message) lyricNote = lyric.message;
			else if (!isOnline(playing)) lyricNote = t('lyric.localNote');
			else lyricNote = t('lyric.none');
		}

		/* 折叠态标题行里的「当前行文本」（spec §二：标题行显示当前行文本） */
		var currentLine = t('panel.lyricIdle');
		if (lyricOk && lyricIndex >= 0 && lyricLines[lyricIndex] && lyricLines[lyricIndex].text) {
			currentLine = lyricLines[lyricIndex].text;
		}
		/* 3b：默认只显示当前句 + 下一句（展开后才是全文/校准控件） */
		var nextLine = '';
		if (lyricOk && lyricIndex >= 0 && lyricLines[lyricIndex + 1] && lyricLines[lyricIndex + 1].text) {
			nextLine = lyricLines[lyricIndex + 1].text;
		}

		/* 以当前行为中心的窗口：上一行淡、当前行大字高亮、下一行常规；空文本行不高亮（lrc.js 判 blank） */
		var lyricRowEls = lyricRows.map((r, i) => {
			var edge = (lyricRows.length > 3 && (i === 0 || i === lyricRows.length - 1));
			var cls = "nowplaying-lyric-row " + r.role + (r.blank ? " blank" : "") + (edge ? " edge" : "");
			var isCur = (r.role === "current");
			var words = (isCur && lyricWords) ? lyricWords : null;
			return (
				<div key={r.index} className={cls}
					data-lyric-index={r.index} data-role={r.role}
					data-highlight={r.highlight ? "1" : "0"} data-blank={r.blank ? "1" : "0"}>
					{prefs.ts ? <span className="nowplaying-lyric-ts">{formatTime(r.time)}</span> : null}
					<span className="nowplaying-lyric-text">
						{words ? words.map((w, j) => (
							<span key={j} className={"nowplaying-lyric-word " + (w.on ? "on" : "off")}>{w.text}</span>
						)) : (r.text.length > 0 ? r.text : " ")}
					</span>
					{isCur && lyricTrans && lyricTrans.text ? <span className="nowplaying-lyric-trans">{lyricTrans.text}</span> : null}
				</div>
			);
		});

		/* ---- 现在播放卡（3b 右卡）：大封面（角标在封面区）+ 歌名/歌手·专辑 + 时间 + 走带 + 5 模式 ----
		* 控件唯一化硬约束：交互式进度条/音量条仍只有底部条一份（这里只放纯展示的细线与时间文本，
		* class 名不带 progress/seek/volume）；走带按钮复用 player.js 导出的三个按钮组件。 */
		var cover = null;
		/* No cover art (or no current track) => the CSS vinyl record (vinyl.js, pure
		 * display, no fetch). It is STATIC when nothing is playing (spin=false) so the
		 * idle card shows a clean record instead of an empty box / stray badge text.
		 * With a track, spin follows stateCode == 2 (playing). progress is exported as
		 * a data attribute only. */
		var haveTrack = playing != null;
		var haveCover = haveTrack && !!playing.coverArt;
		var vinyl = null;
		if (haveCover) {
			cover = <CoverArt subsonic={this.props.subsonic} id={playing.coverArt} size={220} events={this.props.events} />;
		} else {
			vinyl = <VinylCover size={220} spin={haveTrack && stateCode == 2} progress={haveTrack ? Math.round(percent) : 0} />;
		}
		var nowPlayingCard = (
			<div className="ui6-card ui6-nowplaying-card" data-ui6="nowplaying"
				data-state={stateCode} data-percent={Math.round(percent)}>
				<div className="ui6-card-head">{t('panel.nowplaying')}</div>
				<div className="ui6-np-body">
					<div className="ui6-np-cover" data-cover={haveCover ? "1" : "0"}>
						{cover != null ? cover : vinyl}
					</div>
					<div className="ui6-np-info">
						{haveTrack ? (
							<div className="ui6-np-cover-tags">
								<span className={"ui6-state " + (stateCode == 2 ? "playing" : (stateCode == 3 ? "paused" : "stopped"))}>
									<i className={stateCode == 2 ? "play icon" : (stateCode == 3 ? "pause icon" : "stop icon")}></i>
									{t(statusKey(stateCode))}
								</span>
								<span className={"ui6-badge " + (isOnline(playing) ? "online" : "local")}>
									<i className={isOnline(playing) ? "cloud icon" : "hdd outline icon"}></i>
									{t('panel.badgeSource', {source: t(sourceKey(playing, this.state.lxmeta))})}
								</span>
								<span className="ui6-badge quality">
									<i className="certificate icon"></i>
									{t('panel.badgeQuality', {quality: this.badgeQuality(playing)})}
								</span>
							</div>
						) : null}
						<div className="ui6-np-title">{lyricTitle}</div>
						{playing != null ? (
							<div className="ui6-np-artist">
								{playing.artist}{playing.album ? " · " + playing.album : ""}
							</div>
						) : null}
						<div className="ui6-np-badges">
							<span className={"ui6-badge lyric" + (lyricOk ? " on" : "")}>
								{t('panel.badgeLyric')}{lyricOk ? " ●" : " ○"}
							</span>
							{percent > 50 ? (
								<span className="ui6-badge half">{t('panel.badgeHalf')}</span>
							) : null}
						</div>
						<div className="ui6-np-line" data-percent={Math.round(percent)}>
							<i className="ui6-np-line-fill" style={{width: Math.round(percent) + "%"}}></i>
						</div>
						<div className="ui6-np-time" data-elapsed={elapsed} data-total={total} data-percent={Math.round(percent)}>
							{SecondsToTime(elapsed)} / {SecondsToTime(total)}
						</div>
						{/* D5（spec/ui6b.md §一 D5，证据 nowplaying.js:498-499）：三条帮助文案从界面删除（i18n 键一并删） */}
					</div>
				</div>
				<div className="ui6-np-transport" data-ui6="np-transport">
					<PlayerPriorButton key="prior" events={this.props.events} label={t('nowplaying.previous')} />
					<PlayerPlayToggleButton key="play" events={this.props.events}
						label={t(stateCode == 2 ? 'nowplaying.pause' : 'nowplaying.play')} />
					<PlayerNextButton key="next" events={this.props.events} label={t('nowplaying.next')} />
				</div>
				{/* 方案C（2026-12-30）：播放模式控制从「设置→输出与状态」挪到主页现在播放卡里 */}
				<div className="ui6-np-modes" data-ui6="np-modes">
					<span className="ui6-np-mode"><PlayerStopButton key="stop" events={this.props.events} /><span className="ui6-np-mode-label">{t('npMode.stop')}</span></span>
					<span className="ui6-np-mode"><PlayerShuffleButton key="shuffle" events={this.props.events} /><span className="ui6-np-mode-label">{t('npMode.random')}</span></span>
					<span className="ui6-np-mode"><PlayerModeButton key="repeat" events={this.props.events} command={EVENTS.MPD_API_TOGGLE_REPEAT} param="repeat" icon="repeat" title={t('player.repeatQueue')} /><span className="ui6-np-mode-label">{t('npMode.repeat')}</span></span>
					<span className="ui6-np-mode"><PlayerModeButton key="single" events={this.props.events} command={EVENTS.MPD_API_TOGGLE_SINGLE} param="single" icon="record" title={t('player.repeatSingle')} /><span className="ui6-np-mode-label">{t('npMode.single')}</span></span>
					<span className="ui6-np-mode"><PlayerModeButton key="consume" events={this.props.events} command={EVENTS.MPD_API_TOGGLE_CONSUME} param="consume" icon="eraser" title={t('player.consume')} /><span className="ui6-np-mode-label">{t('npMode.consume')}</span></span>
				</div>
			</div>
		);

		/* ---- 歌词折叠卡（spec §二「歌词＝默认折叠面板」+ 面板 4 的校准控件口径）----
		* 标题行显示当前行文本；展开后才显示歌词与校准控件，**每行最多 4 个控件**；
		* 粘贴 LRC 只在展开后的抽屉里，textarea 3 行、width:100%，不越卡片边界。 */
		var open = this.state.lyricOpen;
		var lyricCard = (
			<div className={"ui6-card ui6-lyric-card " + (lyricOk ? "has-lyric" : "no-lyric")}
				data-ui6="lyric" data-open={open ? "1" : "0"} data-lyric-status={lyricOk ? "ok" : (lyric && lyric.key === playingKey ? lyric.status : "none")}
				data-lyric-offset={prefs.offset} data-lyric-font={prefs.font}>
				<div className="ui6-card-head ui6-lyr-head">
					<span className="ui6-lyr-name">{t('panel.lyric')}</span>
					<button className="ui6-lyr-toggle" data-open={open ? "1" : "0"} onClick={this.toggleLyric}>
						{open ? t('panel.lyricCollapse') : t('panel.lyricExpand')}
					</button>
				</div>
				{!open ? (
					<div className="ui6-lyr-preview">
						<div className="ui6-lyr-current">{currentLine}</div>
						<div className="ui6-lyr-next">{nextLine}</div>
					</div>
				) : null}
				{open ? (
					<div className="ui6-lyr-body">
						{lyricOk ? (
							<div className={"nowplaying-lyric font-" + LYRIC_FONTS[prefs.font]}
								data-lyric-status="ok"
								data-lyric-index={lyricIndex}
								data-lyric-count={lyricLines.length}
								data-ktv={lyricWords ? "word" : "line"}
								data-offset={prefs.offset}>
								{lyricRowEls}
							</div>
						) : (
							<div className="nowplaying-lyric-fallback">
								<div className="nowplaying-lyric-fb-title">{lyricTitle}</div>
								{playing != null ? (
									<div className="nowplaying-lyric-fb-artist">{playing.artist}</div>
								) : null}
								<div className="nowplaying-lyric-fb-note">{lyricNote}</div>
							</div>
						)}
						{lyricOk && lyric.ktvUnparsed ? (
							<div className="nowplaying-lyric-note ktv" data-lyric-ktv="unparsed">{t('lyric.ktvUnparsed')}</div>
						) : null}

						{/* 校准控件（spec §一.8：一行八个挤成一条 ⇒ 改成分行，每行最多 4 个） */}
						<div className="ui6-lyr-controls">
							<span className="ui6-lyr-row" data-controls="3">
								<span className="ui6-lyr-cap"><i className="clock icon"></i>{t('lyric.offset')}</span>
								{LYRIC_OFFSETS.map((v) => (
									<button key={v} className={"ui6-mini" + (prefs.offset === v ? " active" : "")}
										data-lyric-offset-value={v} onClick={() => this.onOffsetPick(v)}>
										{v > 0 ? "+" + v.toFixed(1) : v.toFixed(1)}
									</button>
								))}
							</span>
							<span className="ui6-lyr-row" data-controls="3">
								<span className="ui6-lyr-cap"><i className="text height icon"></i>{t('lyric.font')}</span>
								{LYRIC_FONTS.map((f, i) => (
									<button key={f} className={"ui6-mini" + (prefs.font === i ? " active" : "")}
										data-lyric-font-value={i} onClick={() => this.onFontPick(i)}>
										{t('lyric.font' + f.toUpperCase())}
									</button>
								))}
							</span>
							<span className="ui6-lyr-row" data-controls="2">
								<label className="ui6-mini ui6-mini-toggle">
									<input type="checkbox" checked={prefs.ts} onChange={this.onToggleTs} />
									{t('lyric.showTs')}
								</label>
								<label className="ui6-mini ui6-mini-toggle">
									<input type="checkbox" checked={prefs.trans} onChange={this.onToggleTrans} />
									{t('lyric.showTrans')}
								</label>
							</span>
						</div>

						{/* 粘贴 LRC 抽屉（只在展开后可见；3 行高、100% 宽，不越卡片边界） */}
						<div className="ui6-lyr-drawer">
							<button className={"ui6-mini" + (playing != null ? "" : " disabled")}
								title={t('lyric.searchTitle')} onClick={this.onSearchLyric}>
								<i className="search icon"></i>{t('lyric.search')}
							</button>
							{/* B5：本地歌词 = 向服务端要同名 .lrc（GET /api/lyrics/local?path=） */}
							<button className={"ui6-mini ui6-lyr-local" + (playing != null ? "" : " disabled")}
								title={t('lyric.localTitle')} onClick={this.onLocalLyric}>
								<i className="file text outline icon"></i>{t('lyric.local')}
							</button>
							<textarea className="ui6-lyr-paste" rows="3"
								placeholder={t('lyric.pastePlaceholder')} value={this.state.paste}
								onInput={(e) => this.setState({paste: e.target.value})} />
							<button className="ui6-mini ui6-lyr-apply" onClick={this.onApplyPaste}>
								{t('lyric.apply')}
							</button>
						</div>
					</div>
				) : null}
			</div>
		);

		// 两张卡片直接作为 .ui6-main 的栅格子元素（preact: render 返回数组 = 父节点的直接子节点）
		return [nowPlayingCard, lyricCard];
	}
}
