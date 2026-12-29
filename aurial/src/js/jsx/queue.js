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
					this.setState({queue: data});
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
		var queue = this.state.queue;
		var count = queue ? queue.length : 0;
		var length = queue ? queue.reduce(function(total, track) {
			return total + track.duration;
		}, 0) : 0;

		var rows = (queue || []).map((track, i) => {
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
					<div className="ui6-q-empty">{t('nowplaying.queueEmpty')}</div>
				)}
				<div className="ui6-q-actions">
					<button className="ui mini basic button" onClick={this.playlist}>
						<i className="list icon"></i> {t('selection.addToPlaylist')}
					</button>
					<button className="ui mini basic red button" onClick={this.clear}>
						<i className="trash icon"></i> {t('queue.clear')}
					</button>
				</div>
				<div className="ui6-card-note">{t('panel.queueNote')}</div>
			</div>
		);
	}
}
