import { h, Component } from 'preact';
import {SecondsToTime} from '../util'
import {t} from '../i18n'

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
 * 歌词区域（nowplaying-lyrics）：取词属后续批次，本批无歌词数据 —— 该区域
 * 渲染歌名/艺术家大字，任何情况下都有内容，不会出现空面板。
 */

const LOSSLESS = ['flac', 'wav', 'ape', 'aif', 'aiff', 'alac', 'dsf', 'dff', 'wv'];
const LOSSY = ['mp3', 'm4a', 'm4b', 'aac', 'ogg', 'opus', 'wma', 'mp4', 'mka', 'm4r'];

// 队列缩略列表最多显示条数（spec UI-1 目标 3：前 6 条）
const QUEUE_THUMBS = 6;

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
		volume: 1.0      // 0..1，与 player.js:25 的 state.volume 同单位
	}

	constructor(props, context) {
		super(props, context);

		props.events.subscribe({
			subscriber: this,
			event: ["mpdstatus", "songchange", "playerEnqueued", "playerVolume", "lxOnlineMeta"]
		});

		this.fetchQueue = this.fetchQueue.bind(this);
		this.mpdstatus = this.mpdstatus.bind(this);
		this.onVolumeDown = this.onVolumeDown.bind(this);
		this.onVolumeMove = this.onVolumeMove.bind(this);
		this.onVolumeUp = this.onVolumeUp.bind(this);
		this.onRowClick = this.onRowClick.bind(this);
	}

	componentDidMount() {
		// 与 queue.js:13 同一起手式：广播一次入队事件，把队列拉出来
		this.props.events.publish({event: "playerEnqueued"});
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus": this.mpdstatus(event.data); break;
			case "songchange": this.setState({playing: event.data}); break;
			case "playerEnqueued": this.fetchQueue(); break;
			// 音量是本地拖动的即时值：先按事件更新显示，服务端 volume 到了再校准
			case "playerVolume": this.setState({volume: event.data}); break;
			// G2a: 音源取链成功后附带在线元数据（url -> 平台键 + 音质），徽标据此显示
			case "lxOnlineMeta": this.setState({lxmeta: event.data}); break;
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
			this.setState({queue: data, playing: this.currentTrack(data, this.state.mpdstate)});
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
		// 音量当前值：mpd state 里的 volume 是 0..100 整数，换算成 0..1
		if (mpds.volume != null && !this.drag) {
			next.volume = Math.min(1, Math.max(0, Number(mpds.volume) / 100));
		}
		this.setState(next);
	}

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

					{/* 歌词取词属后续批次；本批无歌词数据时该区域就是歌名/艺术家大字，不留空面板 */}
					<div className="nowplaying-lyrics">
						<div className="nowplaying-title">
							{playing != null ? (playing.title || t('player.nothingPlaying')) : t('player.nothingPlaying')}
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
