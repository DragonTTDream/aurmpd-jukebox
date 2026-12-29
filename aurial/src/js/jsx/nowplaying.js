import { h, Component } from 'preact';
import {SecondsToTime} from '../util'
import {t} from '../i18n'
import {parseLrc, parseLxLyric, findIndex, shiftLines, shiftKtv, currentLines, pickTranslation, splitWords, formatTime} from './lrc'

const fetch = require('node-fetch');

/*
 * 主播放视图（UI-1）：现在播放 + 队列缩略列表 + 音量。
 *
 * 数据来源（全部是现成状态，不新增任何请求）：
 *   - "mpdstatus" 事件：player.js:59 把 WS 广播的 mpd state 转发到事件总线；
 *     字段来自后端 src/mpd_client.c:1180-1183（state/volume/repeat/single/
 *     crossfade/consume/random/songpos/elapsedTime/totalTime/currentsongid/
 *     queueLength/queueVersion）。音量当前值就是这里的 volume（0..100 整数）。
 *   - 队列：与 queue.js:29 完全相同的一次 fetch("/api/queue")（URL、请求形状逐字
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

function sourceKey(track) {
	return isOnline(track) ? 'nowplaying.sourceOnline' : 'nowplaying.sourceLocal';
}

function statusKey(code) {
	if (code == 2) return 'nowplaying.statusPlaying';
	if (code == 3) return 'nowplaying.statusPaused';
	return 'nowplaying.statusStopped';
}

export default class NowPlaying extends Component {
	state = {
		mpdstate: null,  // 最近一次 mpd status（player.js 从 WS 转发）
		playing: null,   // 当前播放曲目（队列条目）
		queue: null,
		lxmeta: null,    // G2a: 在线取链时音源侧附带的 {url, source, quality}
		volume: 1.0,     // 0..1，与 player.js:25 的 state.volume 同单位
		lyric: null,     // UI-4 歌词数据（只在内存里）：{key,status,raw,offset,ktvRaw,tlines,ktvUnparsed,message}
		prefs: loadLyricPrefs(),  // UI-4 校准/字号/显示开关（用户偏好，可持久化）
		paste: ''        // 降级形态里的粘贴歌词文本框（内存，切换曲目即清）
	}

	constructor(props, context) {
		super(props, context);

		props.events.subscribe({
			subscriber: this,
			event: ["mpdstatus", "songchange", "playerEnqueued", "playerVolume", "lxOnlineMeta", "lyricResult"]
		});

		this.fetchQueue = this.fetchQueue.bind(this);
		this.mpdstatus = this.mpdstatus.bind(this);
		this.onVolumeDown = this.onVolumeDown.bind(this);
		this.onVolumeMove = this.onVolumeMove.bind(this);
		this.onVolumeUp = this.onVolumeUp.bind(this);
		this.onRowClick = this.onRowClick.bind(this);
		this.setPlaying = this.setPlaying.bind(this);
		this.applyLyricResult = this.applyLyricResult.bind(this);
		this.onSearchLyric = this.onSearchLyric.bind(this);
		this.onApplyPaste = this.onApplyPaste.bind(this);
		this.onOffsetPick = this.onOffsetPick.bind(this);
		this.onFontPick = this.onFontPick.bind(this);
		this.onToggleTs = this.onToggleTs.bind(this);
		this.onToggleTrans = this.onToggleTrans.bind(this);
	}

	componentDidMount() {
		// 与 queue.js:13 同一起手式：广播一次入队事件，把队列拉出来
		this.props.events.publish({event: "playerEnqueued"});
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
		fetch("/api/queue")
		.then(response => {
			if (!response.ok) {
				throw new Error(t('errors.httpFailed', {status: response.status}));
			}
			return response.json();
		})
		.then((data) => {
			var next = {queue: data, playing: this.currentTrack(data, this.state.mpdstate)};
			// 换曲（含队列拉出来后才知道的换曲）：歌词正文立即丢弃，不跨曲保留
			if (uriOf(next.playing) !== uriOf(this.state.playing)) { next.lyric = null; next.paste = ''; }
			this.setState(next);
		})
		.catch(error => {
			console.error('request error:', error.message);
		});
	}

	/** 当前播放条目 = 队列里 queue_sid 等于 state.currentsongid 的那一条 */
	badgeQuality(track) {
		var meta = this.state.lxmeta;
		if (isOnline(track) && meta && String(meta.url) === uriOf(track)) {
			return t('nowplaying.sourceOnline') + ' · ' + String(meta.source) + ' · ' + String(meta.quality || t('nowplaying.qualityUnknown'));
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
		// 换曲：歌词只在内存里，条目键一变就丢（spec §一.5）
		if (next.playing != null && uriOf(next.playing) !== uriOf(this.state.playing)) {
			next.lyric = null;
			next.paste = '';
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
		if (uriOf(track) !== uriOf(this.state.playing)) { next.lyric = null; next.paste = ''; }
		this.setState(next);
	}

	/**
	 * 取词返回落地（形状 = lxhost 校验后的 {lyric, tlyric, rlyric, lxlyric}，见 lxhost.js:107-112）。
	 * 只接两种结果：与当前播放条目同键，或与自己正在等的那次取词同键；其它（过期/别人的）一律丢。
	 * 解析不出任何时间戳 / 取词失败 / 源没声明 lyric ⇒ status 非 'ok' ⇒ 渲染走降级形态。
	 */
	applyLyricResult(data) {
		if (!data) return;
		var key = String(data.url != null ? data.url : (data.target != null ? data.target : ''));
		var cur = this.state.lyric;
		var playingKey = uriOf(this.state.playing);
		if (key !== playingKey && !(cur && cur.key === key && cur.status === 'loading')) return;
		if (cur && cur.key === key && cur.status !== 'loading') return;  // 已有结果，不重复落地

		function shell(status, extra) {
			var base = {
				key: key, status: status, raw: [], offset: 0, ktvRaw: null, tlines: [],
				hasLx: false, ktvUnparsed: false, message: ''
			};
			if (extra) Object.keys(extra).forEach(function (k) { base[k] = extra[k]; });
			return base;
		}

		if (data.error) {
			this.setState({lyric: shell('error', {message: t('lyric.fetchFailed', {error: String(data.error)})})});
			return;
		}
		// 本地条目不发取词请求（spec §一.3 末句）：sources.js 直接回 local 标记 ⇒ 降级形态
		if (data.local) {
			this.setState({lyric: shell('none', {message: t('lyric.localNote')})});
			return;
		}

		var parsed = parseLrc(data.lyric);
		if (!parsed.valid || parsed.lines.length === 0) {
			this.setState({lyric: shell('none', {message: t('lyric.none')})});
			return;
		}

		var hasLx = (typeof data.lxlyric === 'string' && data.lxlyric.length > 0);
		var lx = hasLx ? parseLxLyric(data.lxlyric) : null;
		var ktvRaw = (lx && lx.ktv) ? lx.lines : null;
		// spec §一.7：上游给了 lxlyric 而解析不了 ⇒ 整行模式，并写明（不许静默）
		var ktvUnparsed = hasLx && !ktvRaw;

		var tl = (typeof data.tlyric === 'string' && data.tlyric.length > 0) ? parseLrc(data.tlyric) : null;
		var tlines = (tl && tl.valid) ? shiftLines(tl.lines, tl.offset) : [];

		this.setState({lyric: shell('ok', {
			raw: parsed.lines, offset: parsed.offset, ktvRaw: ktvRaw, tlines: tlines,
			hasLx: hasLx, ktvUnparsed: ktvUnparsed
		})});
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

	/** 粘贴歌词：只在内存里解析、显示（spec §一.5：不写浏览器本地存储、不写文件、不发网络） */
	onApplyPaste() {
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

	/* 音量条：与 player.js:556-612 的 PlayerVolume 同一套 Pointer Events 写法，
	*  但用独立的类名（nowplaying-volume），避免与 .player-volume 的几何互相干扰 */
	ratioFromEvent(event) {
		var el = this.rootRef;
		if (!el) return 0;
		var rect = el.getBoundingClientRect();
		if (rect.width <= 0) return 0;
		return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
	}

	onVolumeDown(event) {
		event.preventDefault();
		this.drag = true;
		if (event.currentTarget.setPointerCapture) {
			try { event.currentTarget.setPointerCapture(event.pointerId); } catch (e) {}
		}
		this.onVolumeMove(event);
	}

	onVolumeMove(event) {
		if (!this.drag) return;
		event.preventDefault();
		var volume = this.ratioFromEvent(event);
		this.setState({volume: volume});
		this.props.events.publish({event: "playerVolume", data: volume});
	}

	onVolumeUp(event) {
		if (!this.drag) return;
		this.drag = false;
	}

	onRowClick(track) {
		if (!track || track.queue_sid == null) return;
		// player.js:109 现成分支：MPD_API_PLAY_TRACK,<queue_sid>
		this.props.events.publish({event: "playtrack", data: {queue_sid: track.queue_sid}});
	}

	togglePlay() {
		this.props.events.publish({event: "playerToggle"});
	}

	stop() {
		this.props.events.publish({event: "playerStop"});
	}

	previous() {
		this.props.events.publish({event: "playerPrevious"});
	}

	next() {
		this.props.events.publish({event: "playerNext"});
	}

	render() {
		var mpds = this.state.mpdstate;
		var playing = this.state.playing;
		var queue = this.state.queue;
		var stateCode = mpds ? mpds.state : 1; // 1=stop 2=play 3=pause
		var elapsed = (mpds && mpds.elapsedTime) ? mpds.elapsedTime : 0;
		// 与 player.js:446-450 同口径：state 的 totalTime 为 0 时优先曲目自身时长
		var total = (mpds && mpds.totalTime) ? mpds.totalTime
			: ((playing && playing.duration) ? playing.duration : 0);
		var percent = total > 0 ? Math.min(100, (elapsed / total) * 100) : 0;
		var volume = this.state.volume;

		/* ---- UI-4 歌词行定位：只用现成 elapsed（spec §一.1，不自起计时器），偏移=文件级+校准 ---- */
		var prefs = this.state.prefs;
		var lyric = this.state.lyric;
		var playingKey = uriOf(playing);
		var lyricOk = !!(lyric && lyric.status === 'ok' && lyric.key === playingKey && lyric.raw.length > 0);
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

		var rows = (queue || []).slice(0, QUEUE_THUMBS).map((track, i) => {
			var current = !!mpds && track.queue_sid != null && track.queue_sid == mpds.currentsongid;
			return (
				<div key={track.queue_sid != null ? track.queue_sid : i}
					className={"nowplaying-queue-item" + (current ? " current" : "")}
					data-queue-sid={track.queue_sid}
					onClick={() => this.onRowClick(track)}>
					<span className="nowplaying-queue-idx">
						<i className={current ? "play icon" : "music icon"}></i>
					</span>
					<span className="nowplaying-queue-title-text">{track.title || track.url}</span>
					<span className="nowplaying-queue-artist">{track.artist}</span>
					<span className={"nowplaying-queue-source " + (isOnline(track) ? "online" : "local")}>
						{t(sourceKey(track))}
					</span>
				</div>
			);
		});

		return (
			<div className="ui basic segment nowplaying">
				<div className="nowplaying-main">
					<div className="nowplaying-head">
						<span className={"nowplaying-state " + (stateCode == 2 ? "playing" : (stateCode == 3 ? "paused" : "stopped"))}>
							<i className={stateCode == 2 ? "play icon" : (stateCode == 3 ? "pause icon" : "stop icon")}></i>
							{t(statusKey(stateCode))}
						</span>
						{playing != null ? (
							<span className={"nowplaying-badge " + (isOnline(playing) ? "online" : "local")}>
								<i className={isOnline(playing) ? "cloud icon" : "hdd icon"}></i>
								{t(sourceKey(playing))}
							</span>
						) : null}
						{playing != null ? (
							<span className="nowplaying-badge quality">
								<i className="certificate icon"></i>
								{this.badgeQuality(playing)}
							</span>
						) : null}
					</div>

					<div className="nowplaying-lyrics">
						<div className="nowplaying-title">
							{lyricTitle}
						</div>
						{playing != null ? (
							<div className="nowplaying-artist">
								{playing.artist}{playing.album ? " — " + playing.album : ""}
							</div>
						) : null}

					</div>

					<div className="nowplaying-progress"
						data-elapsed={elapsed}
						data-total={total}
						data-percent={Math.round(percent)}>
						<div className="ui red progress">
							<i className="clock icon"></i>
							<div className="track bar" style={{width: percent + "%"}}></div>
						</div>
						<span className="nowplaying-time">
							{SecondsToTime(elapsed)} / {SecondsToTime(total)}
						</span>
					</div>

					{/* UI-4 歌词区（class 含 nowplaying-lyric，进度区下方，spec §一.1）：有词 = 以当前行为中心的窗口随进度
					    滚动（桌面 3 行：最外两行由 CSS 隐藏；竖屏 media query 5 行全显）；无词 = 降级形态
					    （大字歌名/艺术家 + 搜词 + 粘贴歌词），任何情况下都不留空面板（spec §一.4）。 */}
					<div className={"nowplaying-lyric-panel " + (lyricOk ? "has-lyric" : "no-lyric")}>
						{lyricOk ? (
							<div className={"nowplaying-lyric font-" + LYRIC_FONTS[prefs.font]}
								data-lyric-status="ok"
								data-lyric-index={lyricIndex}
								data-lyric-count={lyricLines.length}
								data-ktv={lyricWords ? "word" : "line"}
								data-offset={prefs.offset}>
								{lyricRowEls}
							</div>
						) : null}

						{lyricOk && lyric.ktvUnparsed ? (
							<div className="nowplaying-lyric-note ktv" data-lyric-ktv="unparsed">{t('lyric.ktvUnparsed')}</div>
						) : null}

						{lyricOk ? null : (
							<div className="nowplaying-lyric-fallback"
								data-lyric-status={(lyric && lyric.key === playingKey) ? lyric.status : 'none'}>
								<div className="nowplaying-lyric-fb-title">{lyricTitle}</div>
								{playing != null ? (
									<div className="nowplaying-lyric-fb-artist">{playing.artist}</div>
								) : null}
								<div className="nowplaying-lyric-fb-note">{lyricNote}</div>
								<div className="nowplaying-lyric-fb-actions">
									<button className={"ui mini basic button" + (playing != null ? "" : " disabled")}
										title={t('lyric.searchTitle')} onClick={this.onSearchLyric}>
										<i className="search icon"></i>{t('lyric.search')}
									</button>
									<textarea className="nowplaying-lyric-paste" rows="2"
										placeholder={t('lyric.pastePlaceholder')} value={this.state.paste}
										onInput={(e) => this.setState({paste: e.target.value})} />
									<button className="ui mini basic green button" onClick={this.onApplyPaste}>
										{t('lyric.apply')}
									</button>
								</div>
							</div>
						)}

						{/* 校准控件（spec §一.6）：偏移 -0.6/0/+0.6 秒三档、字号 3 档、显示时间戳、显示翻译行；
						    这些是用户偏好（可持久化），歌词正文永不进 localStorage（spec §一.5） */}
						<div className="nowplaying-lyric-bar" data-lyric-offset={prefs.offset} data-lyric-font={prefs.font}>
							<span className="nowplaying-lyric-group">
								<i className="clock icon"></i>{t('lyric.offset')}
								{LYRIC_OFFSETS.map((v) => (
									<button key={v} className={"ui mini basic button " + (prefs.offset === v ? "red active" : "")}
										data-lyric-offset-value={v} onClick={() => this.onOffsetPick(v)}>
										{v > 0 ? "+" + v.toFixed(1) : v.toFixed(1)}
									</button>
								))}
							</span>
							<span className="nowplaying-lyric-group">
								<i className="text height icon"></i>{t('lyric.font')}
								{LYRIC_FONTS.map((f, i) => (
									<button key={f} className={"ui mini basic button " + (prefs.font === i ? "blue active" : "")}
										data-lyric-font-value={i} onClick={() => this.onFontPick(i)}>
										{t('lyric.font' + f.toUpperCase())}
									</button>
								))}
							</span>
							<label className="nowplaying-lyric-toggle">
								<input type="checkbox" checked={prefs.ts} onChange={this.onToggleTs} />
								{t('lyric.showTs')}
							</label>
							<label className="nowplaying-lyric-toggle">
								<input type="checkbox" checked={prefs.trans} onChange={this.onToggleTrans} />
								{t('lyric.showTrans')}
							</label>
						</div>
					</div>

					<div className="nowplaying-controls">
						<div className="ui black icon buttons">
							<button className={"ui icon button " + (queue && queue.length ? "" : "disabled")}
								title={t('nowplaying.previous')} onClick={this.previous}>
								<i className="fast backward icon"></i>
							</button>
							<button className={"ui icon button " + (queue && queue.length ? "" : "disabled")}
								title={stateCode == 2 ? t('nowplaying.pause') : t('nowplaying.play')} onClick={this.togglePlay}>
								<i className={stateCode == 2 ? "pause icon" : "play icon"}></i>
							</button>
							<button className={"ui icon button " + (stateCode == 1 ? "disabled" : "")}
								title={t('nowplaying.stop')} onClick={this.stop}>
								<i className="stop icon"></i>
							</button>
							<button className={"ui icon button " + (queue && queue.length ? "" : "disabled")}
								title={t('nowplaying.next')} onClick={this.next}>
								<i className="fast forward icon"></i>
							</button>
						</div>
					</div>

					<div className="nowplaying-volume"
						ref={(r) => { this.rootRef = r; }}
						title={t('nowplaying.volume')}
						data-volume={Math.round(volume * 100)}
						onPointerDown={this.onVolumeDown}
						onPointerMove={this.onVolumeMove}
						onPointerUp={this.onVolumeUp}
						onPointerCancel={this.onVolumeUp}>
						<div className="ui blue progress">
							<i className="volume up icon"></i>
							<div className="bar" style={{width: (volume * 100) + "%"}}></div>
						</div>
						<span className="nowplaying-volume-value">{Math.round(volume * 100) + "%"}</span>
					</div>
				</div>

				<div className="nowplaying-queue">
					<div className="nowplaying-queue-head">
						<i className="list icon"></i>
						{t('nowplaying.queueTitle', {count: queue ? queue.length : 0})}
					</div>
					{rows.length > 0 ? rows : (
						<div className="nowplaying-queue-empty">{t('nowplaying.queueEmpty')}</div>
					)}
				</div>
			</div>
		);
	}
}
