import { h, Component } from 'preact';
import moment from 'moment'
import {IconMessage} from './common'
import TrackList from './tracklist'
import {SecondsToTime} from '../util'
import {t} from '../i18n'
import {isOnline, qualityKey, uriOf} from './nowplaying'

/*
 * UI-6：队列进中列卡片「播放队列」（简报 §1 行 4 / 3b 三栏焦点型）。
 *
 * 数据源与请求形状逐字不动（componentDidMount 广播 playerEnqueued + GET /api/queue），
 * 3b：列表加表头行 `# / 歌名 / 歌手 / 时长 / 操作`，行按 CSS grid 与搜索结果行对齐；
 * 行内操作「播放」「✕」（播放沿用现成 playtrack 事件，✕ 沿用 playerEnqueue DEL）；
 * 当前播放行高亮（current + on）。队列筛选词由上层工具栏经 props.filter 传入。
 */
export default class PlayerQueue extends Component {
	state = {
		queue: null,
		sid: null
	}
	componentDidMount(){
		this.props.events.publish({event:"playerEnqueued"})
	}
	constructor(props, context) {
		super(props, context);
		props.events.subscribe({
			subscriber: this,
			event: ["playerEnqueued", "mpdstatus"]
		});

		this.clear = this.clear.bind(this);
		this.playlist = this.playlist.bind(this);
		this.onRowClick = this.onRowClick.bind(this);
		this.removeTrack = this.removeTrack.bind(this);
	}

	/** 队列数量广播给工具栏（只在数量变化时发，避免每帧 mpdstatus 触发上层重渲染） */
	reportCount(n) {
		var count = Math.max(0, Math.floor(Number(n) || 0));
		if (this.lastCount === count) return;
		this.lastCount = count;
		if (this.props.events) this.props.events.publish({event: "ui6QueueInfo", data: {count: count}});
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus":
				this.setState({sid: event.data.currentsongid});
				this.reportCount(Number(event.data.queueLength) || 0);
				break;
			case "playerEnqueued":
				fetch("/api/queue")
				.then(response =>{
					if (!response.ok) {
						throw new Error(t('errors.httpFailed', {status: response.status}));
					}
					return response.json();//注意：返回的是JavaScript 对象
				})
				.then((data) => {
					// D9（spec/ui6b.md §一 D9）：入口兜底，非数组一律当空队列
					var list = Array.isArray(data) ? data : [];
					this.setState({queue: list});
					this.reportCount(list.length);
				})
				.catch(error => {
					console.error('request error:', error.message);
				});
				break;
		}
	}

	clear() {
		this.props.events.publish({event: "playerEnqueue", data: {action: "REPLACE", tracks: []}});
		this.reportCount(0);
	}

	playlist() {
		this.props.events.publish({event: "playlistManage", data: {action: "ADD", tracks: this.state.queue}});
	}

	onRowClick(track) {
		if (!track || track.queue_sid == null) return;
		// player.js 现成分支：MPD_API_PLAY_TRACK,<queue_sid>
		this.props.events.publish({event: "playtrack", data: {queue_sid: track.queue_sid}});
	}

	/* 3b：行内 ✕ 删这一首（沿用现成 playerEnqueue DEL，请求体是一个曲目对象，见 tracklist.js:103） */
	removeTrack(track) {
		if (!track) return;
		this.props.events.publish({event: "playerEnqueue", data: {action: "DEL", tracks: track}});
	}

	render() {
		/* D9（spec/ui6b.md §一 D9，证据：主会话 DOM 冒烟 UNHANDLED-REJECT: queue.reduce is not a function）
		*  队列数据入口兜底：非数组（服务端回包形状变化 / /api/queue 返回对象）一律按空队列处理，
		*  渲染树里不再有 .reduce/.map 直接落在非数组上 ⇒ 不产生未捕获拒绝。 */
		var queue = Array.isArray(this.state.queue) ? this.state.queue : [];
		var count = queue.length;
		var length = queue.reduce(function(total, track) {
			return total + (Number(track.duration) || 0);
		}, 0);

		var filterText = String((this.props && this.props.filter) || '').trim().toLowerCase();
		var visible = filterText === '' ? queue : queue.filter(function (track) {
			if (!track) return false;
			var hay = [track.title, track.artist, track.album].join(' ').toLowerCase();
			return hay.indexOf(filterText) >= 0;
		});

		var rows = visible.map((track, i) => {
			var current = this.state.sid != null && this.state.sid >= 0 && track.queue_sid != null && track.queue_sid == this.state.sid;
			var pos = queue.indexOf(track);
			return (
				<div key={track.queue_sid != null ? track.queue_sid : i}
					className={"ui6-q-row" + (current ? " current on" : "")}
					data-queue-sid={track.queue_sid}
					data-current={current ? "1" : "0"}
					onClick={() => this.onRowClick(track)}>
					<span className="ui6-q-idx">
						{current ? <i className="play icon"></i> : (pos >= 0 ? pos + 1 : i + 1)}
					</span>
					<span className="ui6-q-title">{track.title || track.url}</span>
					<span className="ui6-q-artist">{track.artist}</span>
					<span className="ui6-q-dur">{SecondsToTime(Number(track.duration) || 0)}</span>
					<span className="ui6-q-ops">
						<button className="ui mini primary button"
							onClick={(e) => { if (e && e.stopPropagation) e.stopPropagation(); this.onRowClick(track); }}>
							{t('nowplaying.play')}
						</button>
						<button className="ui mini basic button" title={t('panel.col.action')}
							onClick={(e) => { if (e && e.stopPropagation) e.stopPropagation(); this.removeTrack(track); }}>
							✕
						</button>
					</span>
				</div>
			);
		});

		return (
			<div className="ui6-card ui6-queue-card" data-ui6="queue" data-count={count}>
				<div className="ui6-card-head">
					<i className="list icon"></i>
					<span>{t('panel.queue', {count: count})}</span>
				</div>
				{rows.length > 0 ? (
					<div className="ui6-q-head">
						<span className="ui6-q-h-idx">{t('panel.col.index')}</span>
						<span className="ui6-q-h-name">{t('panel.col.name')}</span>
						<span className="ui6-q-h-artist">{t('panel.col.artist')}</span>
						<span className="ui6-q-h-dur">{t('panel.col.duration')}</span>
						<span className="ui6-q-h-act">{t('panel.col.action')}</span>
					</div>
				) : null}
				{rows.length > 0 ? (
					<div className="ui6-q-list" data-duration={SecondsToTime(length)}>{rows}</div>
				) : (
					/* D8（spec/ui6b.md §一 D8，截图实测空队列卡）：只留一行用户文案；无队列项时不渲染按钮 */
					<div className="ui6-q-empty">{t('panel.queueEmptyHint')}</div>
				)}
				{rows.length > 0 ? (
					<div className="ui6-q-actions">
						<button className="ui mini basic button" onClick={this.playlist}>
							<i className="list icon"></i> {t('selection.addToPlaylist')}
						</button>
					</div>
				) : null}
			</div>
		);
	}
}
