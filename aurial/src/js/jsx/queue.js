import { h, Component } from 'preact';
import moment from 'moment'
import {IconMessage} from './common'
import TrackList from './tracklist'
import {SecondsToTime} from '../util'
import {t} from '../i18n'
import {isOnline, qualityKey, uriOf} from './nowplaying'

/*
 * UI-6：队列进右列卡片「播放队列 (n)」（简报 §1 行 4 / spec §二 右列上卡片）。
 *
 * 数据源与请求形状逐字不动（componentDidMount 广播 playerEnqueued + GET /api/queue），
 * 只把渲染换成参考面板的行表：当前播放行高亮（绿）、每行带「来源 / 音质」标记，
 * 行点击沿用现成 "playtrack" 事件（player.js 的 MPD_API_PLAY_TRACK 分支）。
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
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus": this.setState({sid: event.data.currentsongid}); break;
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
					this.setState({queue: Array.isArray(data) ? data : []});
				})
				.catch(error => {
					console.error('request error:', error.message);
				});				
				break;
		}
	}

	clear() {
		//this.props.events.publish({event: "playerEnqueue", data: {action: "REPLACE", tracks: this.state.queue}});
		this.props.events.publish({event: "playerEnqueue", data: {action: "REPLACE", tracks: []}});
	}

	playlist() {
		this.props.events.publish({event: "playlistManage", data: {action: "ADD", tracks: this.state.queue}});
	}

	onRowClick(track) {
		if (!track || track.queue_sid == null) return;
		// player.js 现成分支：MPD_API_PLAY_TRACK,<queue_sid>
		this.props.events.publish({event: "playtrack", data: {queue_sid: track.queue_sid}});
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

		var rows = queue.map((track, i) => {
			var current = this.state.sid != null && this.state.sid >= 0 && track.queue_sid != null && track.queue_sid == this.state.sid;
			return (
				<div key={track.queue_sid != null ? track.queue_sid : i}
					className={"ui6-q-row" + (current ? " current" : "")}
					data-queue-sid={track.queue_sid}
					data-current={current ? "1" : "0"}
					onClick={() => this.onRowClick(track)}>
					<span className="ui6-q-idx">
						<i className={current ? "play icon" : "music icon"}></i>
					</span>
					<span className="ui6-q-main">
						<span className="ui6-q-title">{track.title || track.url}</span>
						<span className="ui6-q-artist">{track.artist}</span>
					</span>
					<span className="ui6-q-tags">
						<span className={"ui6-q-src " + (isOnline(track) ? "online" : "local")}>
							{t(isOnline(track) ? 'nowplaying.sourceOnline' : 'nowplaying.sourceLocal')}
						</span>
						<span className="ui6-q-quality">{t(qualityKey(track))}</span>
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
						<button className="ui mini basic red button" onClick={this.clear}>
							<i className="trash icon"></i> {t('queue.clear')}
						</button>
					</div>
				) : null}
			</div>
		);
	}
}
