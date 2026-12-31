import { h, Component } from 'preact';
import moment from 'moment'
import {IconMessage} from './common'
import TrackList from './tracklist'
import {SecondsToTime} from '../util'
import {t} from '../i18n'
import {isOnline, qualityKey, uriOf} from './nowplaying'
import {isFavorite, toggleFavorite, subscribeFavorites, loadFavorites, getFavorites} from './favStore'
import {fetchDownloadDirs, startDownload, waitDownloadTask, buildFilename} from './downloadStore'
import {API} from '../api.js'

/* Queue rows carry no platform id; keep title/artist/album/duration so the
 * favorite can be replayed by searching the same title when needed. */
function favItemOf(track) {
	return {
		name: track.title || track.name || '',
		artist: track.artist || '',
		album: track.album || '',
		duration: Number(track.duration) || 0,
		rid: track.rid || track.uid || track.musicrid || '',
		source: track.source || 'kuwo'
	};
}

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
		sid: null,
		favorites: [],
		dlRunning: false,
		dlStatus: '',
		dlError: ''
	}
	componentDidMount(){
		this.props.events.publish({event:"playerEnqueued"})
		this.unsubFav = subscribeFavorites(this.onFav);
		loadFavorites();
		this.setState({favorites: getFavorites()});
	}
	componentWillUnmount(){
		if (this.unsubFav) { this.unsubFav(); this.unsubFav = null; }
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}
	onFav(list) {
		this.setState({favorites: list || []});
	}
	toggleFav(track) {
		var self = this;
		var item = favItemOf(track);
		var wasFav = isFavorite(item);
		toggleFavorite(item).then(function (ok) {
			if (!ok) self.setState({dlError: t('fav.failed')});
		});
	}
	/* Batch download: queue entries, at most two curl tasks in flight at once. */
	downloadQueue() {
		var self = this;
		var queue = Array.isArray(this.state.queue) ? this.state.queue : [];
		if (queue.length === 0) return;
		var list = queue.slice();
		this.setState({dlError: '', dlStatus: '', dlRunning: true});
		fetchDownloadDirs().then(function (cfg) {
			if (!cfg || !cfg.dirs || cfg.dirs.length === 0) {
				self.setState({dlRunning: false, dlError: t('download.needDir')});
				return;
			}
			var idx = 0, active = 0, okCount = 0, failCount = 0, lastPath = '', lastErr = '';
			function finish() {
				if (active !== 0 || idx < list.length) return;
				var summary = t('download.batchDone', {ok: okCount, failed: failCount});
				var text = lastPath ? (t('download.doneTo', {path: lastPath}) + ' · ' + summary) : summary;
				self.setState({
					dlRunning: false,
					dlStatus: text,
					dlError: failCount > 0 ? t('download.failed', {error: lastErr || t('download.unknown')}) : ''
				});
			}
			function launch(track) {
				active++;
				var url = String((track && track.url) || '');
				if (url === '' || !/^(https?:)?\//i.test(url)) {
					active--; failCount++; lastErr = t('download.noUrl');
					next();
					return;
				}
				startDownload({
					url: url,
					filename: buildFilename({name: track.title, artist: track.artist}, url)
				}).then(function (resp) {
					return waitDownloadTask(resp && resp.task).then(function (task) {
						if (task && task.state === 'ok') {
							okCount++;
							if (task.path) lastPath = task.path;
						} else {
							failCount++;
							lastErr = (task && task.error) ? task.error : t('download.unknown');
						}
					});
				}, function (err) {
					failCount++;
					lastErr = err && err.message ? err.message : String(err);
				}).then(function () {
					active--;
					self.setState({dlStatus: t('download.batchProgress', {done: okCount + failCount, total: list.length})});
					next();
				});
			}
			function next() {
				while (active < 2 && idx < list.length) {
					launch(list[idx++]);
				}
				finish();
			}
			self.setState({dlStatus: t('download.batchProgress', {done: 0, total: list.length})});
			next();
		}, function (err) {
			self.setState({dlRunning: false, dlError: t('download.failed', {error: err && err.message ? err.message : String(err)})});
		});
	}
	constructor(props, context) {
		super(props, context);
		this._eventSub = {
			subscriber: this,
			event: ["playerEnqueued", "mpdstatus"]
		};
		props.events.subscribe(this._eventSub);

		this.clear = this.clear.bind(this);
		this.playlist = this.playlist.bind(this);
		this.onRowClick = this.onRowClick.bind(this);
		this.removeTrack = this.removeTrack.bind(this);
		this.onFav = this.onFav.bind(this);
		this.toggleFav = this.toggleFav.bind(this);
		this.downloadQueue = this.downloadQueue.bind(this);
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
				fetch(API.QUEUE)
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
						<button className={'ui mini basic button ui6-fav-btn' + (isFavorite(favItemOf(track)) ? ' active' : '')}
							onClick={(e) => { if (e && e.stopPropagation) e.stopPropagation(); this.toggleFav(track); }}>
							{isFavorite(favItemOf(track)) ? '★ ' + t('fav.added') : '★ ' + t('fav.add')}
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
				{/* 方案E：队列视图工具栏（筛选 / 队列N首 / 清空）由 app.js 作为子节点传入，整张队列卡自洽 */}
				{this.props.children}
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
						<button className="ui mini basic button ui6-dl-queue-btn" disabled={this.state.dlRunning}
							onClick={this.downloadQueue}>
							<i className="download icon"></i> {this.state.dlRunning ? t('download.busy') : t('download.queue')}
						</button>
					</div>
				) : null}
				{this.state.dlError ? <div className="ui6-dl-error">{this.state.dlError}</div> : null}
				{this.state.dlStatus ? <div className="ui6-dl-status">{this.state.dlStatus}</div> : null}
			</div>
		);
	}
}
