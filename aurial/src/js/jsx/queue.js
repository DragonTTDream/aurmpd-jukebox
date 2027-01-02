import { h, Component } from 'preact';
import moment from 'moment'
import {IconMessage} from './common'
import TrackList from './tracklist'
import {SecondsToTime} from '../util'
import {t} from '../i18n'
import {isOnline, qualityKey, uriOf} from './nowplaying'
import {isFavorite, toggleFavorite, subscribeFavorites, loadFavorites, getFavorites, getFolders, subscribeFolders} from './favStore'
import {fetchDownloadDirs, startDownload, waitDownloadTask, buildFilename} from './downloadStore'
import {API} from '../api.js'
/* S3b（2027-01-02，队列条目链过期自动重取）：
 *   mintBook = 记账本（这条在线歌的来源与取链参数），stale 判定与节流都在那里；
 *   sendCommand/EVENTS = 现成 WS 通道与命令名（wsProtocol.js 收 MPD_API_UPDATE_URL）；
 *   取链请求本体在常驻挂载的 Sources 实例里跑（sources.js 的现成请求函数，
 *   kw.js 按设计不发网络），这里只发事件、拿结果、发换链命令。 */
import {EVENTS} from '../wsProtocol.js'
import {sendCommand} from '../mpdws'
import {Messages} from './app'
import {mintLookup, mintImport, fingerprintOf, refetchAllowed, markAttempt, markFailure, markSuccess, manualNeeded, updateUrlCommand} from './mintBook'

/* 行上标记的三态（A/B/C）→ i18n 键；标记 C 含「需手动重加」（manual） */
var STALE_BADGE_KEY = {
	stale: 'stale.badgeStale',
	refetching: 'stale.badgeRefreshing',
	failed: 'stale.badgeFailed',
	manual: 'stale.badgeManual'
};
function staleBadgeLabel(state) {
	return t(STALE_BADGE_KEY[state] || 'stale.badgeStale');
}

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
		/* 队列页收藏的落点夹（2027-01-01）：默认 default，选了就传 favStore（与搜索页同形） */
		favFolders: getFolders(),
		favFolder: 'default',
		dlRunning: false,
		dlStatus: '',
		dlError: '',
		favError: '',
		/* S3b：queue_sid -> 标记（'stale' | 'refetching' | 'failed' | 'manual'），加一行卡片内提示 */
		stale: {},
		staleNote: ''
	}
	componentDidMount(){
		this.props.events.publish({event:"playerEnqueued"})
		this.unsubFav = subscribeFavorites(this.onFav);
		this.unsubFolders = subscribeFolders(this.onFolders);
		loadFavorites();
		this.setState({favorites: getFavorites(), favFolders: getFolders()});
	}
	componentWillUnmount(){
		this._queueReq = (this._queueReq || 0) + 1;
		if (this.unsubFav) { this.unsubFav(); this.unsubFav = null; }
		if (this.unsubFolders) { this.unsubFolders(); this.unsubFolders = null; }
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}
	onFav(list) {
		this.setState({favorites: list || []});
	}
	onFolders(list) {
		var fs = (list instanceof Array) ? list : [];
		var cur = String(this.state.favFolder || 'default');
		var found = false;
		for (var i = 0; i < fs.length; i++) {
			if (fs[i] && String(fs[i].id) === cur) { found = true; break; }
		}
		this.setState({favFolders: fs, favFolder: found ? cur : 'default'});
	}
	onFavFolderSelect(e) {
		this.setState({favFolder: String((e && e.target && e.target.value) || 'default')});
	}
	toggleFav(track) {
		var self = this;
		var item = favItemOf(track);
		var folder = String(this.state.favFolder || 'default');
		var wasFav = isFavorite(item, folder);
		toggleFavorite(item, folder).then(function (ok) {
			if (!ok) self.setState({favError: t('fav.failed')});
			else self.setState({favError: ''});
		}, function () {
			self.setState({favError: t('fav.failed')});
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
			event: ["playerEnqueued", "mpdstatus", "mpdMessage", "mintRefetchResult"]
		};
		props.events.subscribe(this._eventSub);

		/* 标记表住在实例字段上（同步读得到），state.stale 只是它的渲染副本 */
		this.staleMarks = {};
		this.pendingUrl = {};

		this.clear = this.clear.bind(this);
		this.playlist = this.playlist.bind(this);
		this.onRowClick = this.onRowClick.bind(this);
		this.removeTrack = this.removeTrack.bind(this);
		this.onFav = this.onFav.bind(this);
		this.onFolders = this.onFolders.bind(this);
		this.onFavFolderSelect = this.onFavFolderSelect.bind(this);
		this.toggleFav = this.toggleFav.bind(this);
		this.downloadQueue = this.downloadQueue.bind(this);
		this.scanStale = this.scanStale.bind(this);
		this.askSourceForChain = this.askSourceForChain.bind(this);
		this.onRefetchResult = this.onRefetchResult.bind(this);
		this.onMpdMessage = this.onMpdMessage.bind(this);
		this.markStale = this.markStale.bind(this);
	}

	/** 队列数量广播给工具栏（只在数量变化时发，避免每帧 mpdstatus 触发上层重渲染） */
	reportCount(n) {
		var count = Math.max(0, Math.floor(Number(n) || 0));
		if (this.lastCount === count) return;
		this.lastCount = count;
		if (this.props.events) this.props.events.publish({event: "ui6QueueInfo", data: {count: count}});
	}

	/* ---------------- S3b：链过期自动重取（判据与节流在 mintBook.js） ---------------- */

	/* 标记表必须落在实例字段上，不能只住在 state 里：
	 * preact 10 的 setState 把改动并进"待应用"对象（this.__s），this.state 要等下一次 flush 才更新，
	 * 而同一条检测链（scanStale -> askSourceForChain -> markStale）是同步跑完的，
	 * 从 this.state 读上一轮的标记会读到旧值，后一条标记会把前一条顶掉（2027-01-02 实测）。 */
	staleMarksCopy() {
		var out = {};
		var src = this.staleMarks || {};
		Object.keys(src).forEach(function (k) { out[k] = src[k]; });
		return out;
	}

	/** 给一个 queue_sid 记一个标记态（'' = 撤掉标记）；其余行的标记原样保留 */
	markStale(queueSid, state) {
		var key = String(queueSid);
		if (!this.staleMarks) this.staleMarks = {};
		if (state === '' || state == null) delete this.staleMarks[key];
		else this.staleMarks[key] = state;
		this.setState({stale: this.staleMarksCopy()});
	}

	/**
	 * 队列数据入口检测：item.stale == 1 且有 queue_sid ⇒ 标记 A 并尝试重取。
	 * 已经在飞/已失败的标记不许被新一轮检测洗掉；行不在了 ⇒ 标记跟着行清掉。
	 */
	scanStale(list) {
		var self = this;
		var rows = Array.isArray(list) ? list : [];
		var prev = this.staleMarks || {};
		var marks = {};
		var fresh = [];
		rows.forEach(function (track) {
			if (!track || track.queue_sid == null) return;
			var key = String(track.queue_sid);
			if (prev[key]) { marks[key] = prev[key]; return; }
			if (Number(track.stale) === 1) { marks[key] = 'stale'; fresh.push(track); }
		});
		this.staleMarks = marks;
		this.setState({stale: this.staleMarksCopy()});
		fresh.forEach(function (track) { self.askSourceForChain(track); });
	}

	/** 一条过期行：查记账本 -> 过节流 -> 交给常驻 Sources 实例取新链（标记 B） */
	askSourceForChain(track) {
		var sid = track.queue_sid;
		var name = String(track.title || track.url || '');
		var gate = refetchAllowed(sid, Date.now());
		if (!gate.allowed && gate.why === 'manual') {
			this.markStale(sid, 'manual');
			this.setState({staleNote: t('stale.refetchFailed', {name: name, error: t('stale.badgeManual')})});
			return;
		}
		/* 同一 queue_sid 60 秒内最多尝试 1 次：到点前什么都不发 */
		if (!gate.allowed) return;
		var entry = mintLookup(track.title, track.artist, track.duration);
		if (!entry) {
			// 2.0.0: local book miss -> ask the server book (shared by all browsers)
			this.lookupServerMint(track, sid, name);
			return;
		}
		markAttempt(sid, Date.now());
		this.markStale(sid, 'refetching');
		this.setState({staleNote: t('stale.refetchNote', {name: name, source: entry.key || entry.provider})});
		this.props.events.publish({event: 'mintRefetch', data: {sid: sid, entry: entry, name: name}});
	}

	/** 2.0.0: server-side mint book lookup (source record shared by all browsers). */
	lookupServerMint(track, sid, name) {
		var self = this;
		var key = String(sid);
		if (!this.pendingMintLookup) this.pendingMintLookup = {};
		if (this.pendingMintLookup[key]) return;
		this.pendingMintLookup[key] = 1;
		var fp = fingerprintOf(track.title, track.artist, track.duration);
		fetch(API.MINT_BOOK + '?fp=' + encodeURIComponent(fp))
		.then(function (response) {
			if (!response.ok) throw new Error(t('errors.httpFailed', {status: response.status}));
			return response.json();
		})
		.then(function (j) {
			delete self.pendingMintLookup[key];
			var entry = (j && j.entry && typeof j.entry === 'object') ? j.entry : null;
			if (entry) {
				mintImport([entry]);
				self.askSourceForChain(track);
				return;
			}
			self.markStale(sid, 'manual');
			self.setState({staleNote: t('stale.noMint')});
			Messages.message(self.props.events, t('stale.noMint'), 'warning', 'warning sign');
		})
		.catch(function () {
			delete self.pendingMintLookup[key];
			self.markStale(sid, 'failed');
			self.setState({staleNote: t('stale.noServerBook')});
		});
	}

	/** Sources 实例取链回来的结果：成功就发换链命令（形状在 mintBook.updateUrlCommand），失败记一笔 */
	onRefetchResult(data) {
		var d = (data && typeof data === 'object') ? data : {};
		var sid = d.sid;
		if (sid == null) return;
		var name = String(d.name || '');
		var cmd = d.ok ? updateUrlCommand(sid, d.url) : '';
		if (cmd === '') {
			var n = markFailure(sid);
			var why = d.error ? d.error : ('#' + n);
			this.markStale(sid, manualNeeded(sid) ? 'manual' : 'failed');
			this.setState({staleNote: t('stale.refetchFailed', {name: name, error: why})});
			Messages.message(this.props.events, t('stale.refetchFailed', {name: name, error: why}), 'error', 'warning sign');
			return;
		}
		if (!this.pendingUrl) this.pendingUrl = {};
		this.pendingUrl[String(sid)] = name;
		this.markStale(sid, 'refetching');
		sendCommand(cmd);
	}

	/**
	 * 服务端回包（未识别 type 由 player.js:121 广播成 mpdMessage）：
	 *   {"type":"update_url","ok":true,"queue_sid":N}      换链成功（src/mpd_client.c:737-739）
	 *   {"type":"error","data":"MPD_API_UPDATE_URL: ..."}  换链被拒（src/mpd_client.c:740-746）
	 */
	onMpdMessage(msg) {
		var m = (msg && typeof msg === 'object') ? msg : null;
		if (!m) return;
		var pending = this.pendingUrl || {};
		if (m.type === EVENTS.UPDATE_URL) {
			var sid = m.queue_sid;
			if (sid == null) return;
			var name = pending[String(sid)] || '';
			delete pending[String(sid)];
			if (m.ok === true) {
				markSuccess(sid);
				this.markStale(sid, '');
				this.setState({staleNote: t('stale.refetchOk', {name: name})});
				Messages.message(this.props.events, t('stale.refetchOk', {name: name}), 'success', 'check');
			}
			return;
		}
		if (m.type === 'error' && String(m.data || '').indexOf('MPD_API_UPDATE_URL') === 0) {
			var why = String(m.data || '');
			Object.keys(pending).forEach(function (key) {
				markFailure(key);
				delete pending[key];
			});
			this.setState({staleNote: t('stale.refetchFailed', {name: '', error: why})});
			Messages.message(this.props.events, t('stale.refetchFailed', {name: '', error: why}), 'error', 'warning sign');
		}
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus":
				this.setState({sid: event.data.currentsongid});
				this.reportCount(Number(event.data.queueLength) || 0);
				break;
			case "mpdMessage": this.onMpdMessage(event.data); break;
			case "mintRefetchResult": this.onRefetchResult(event.data); break;
			case "playerEnqueued": {
				var reqId = (this._queueReq = (this._queueReq || 0) + 1);
				fetch(API.QUEUE)
				.then(response =>{
					if (!response.ok) {
						throw new Error(t('errors.httpFailed', {status: response.status}));
					}
					return response.json();//注意：返回的是JavaScript 对象
				})
				.then((data) => {
					if (reqId !== this._queueReq) return;
					// D9（spec/ui6b.md §一 D9）：入口兜底，非数组一律当空队列
					var list = Array.isArray(data) ? data : [];
					this.setState({queue: list});
					this.reportCount(list.length);
					this.scanStale(list);   // S3b: 队列数据入口检测 stale
				})
				.catch(error => {
					if (reqId !== this._queueReq) return;
					console.error('request error:', error.message);
					Messages.message(this.props.events, t('player.queueUpdateFailed', {error: error.message}), 'error', 'warning sign');
				});
				break;
			}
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
		/* 收藏落点夹（与搜索页 batchBar 同一实现、同一 class）：行内收藏按钮按这里的夹走 */
		var favFolders = Array.isArray(this.state.favFolders) ? this.state.favFolders : [];
		var favFolder = String(this.state.favFolder || 'default');

		var filterText = String((this.props && this.props.filter) || '').trim().toLowerCase();
		var visible = filterText === '' ? queue : queue.filter(function (track) {
			if (!track) return false;
			var hay = [track.title, track.artist, track.album].join(' ').toLowerCase();
			return hay.indexOf(filterText) >= 0;
		});

		var rows = visible.map((track, i) => {
			var current = this.state.sid != null && this.state.sid >= 0 && track.queue_sid != null && track.queue_sid == this.state.sid;
			var pos = queue.indexOf(track);
			/* S3b：行上的链状态标记。服务端只出 stale 0/1，重取中/失败是前端状态；
			 * 服务端没标但前端已有标记的（重取在飞）也要显示，所以两处取一个非空值。 */
			var staleKey = track.queue_sid != null ? String(track.queue_sid) : '';
			var staleMark = (staleKey !== '' && this.state.stale[staleKey]) ? this.state.stale[staleKey]
				: (Number(track.stale) === 1 ? 'stale' : '');
			return (
				<div key={track.queue_sid != null ? track.queue_sid : i}
					className={"ui6-q-row" + (current ? " current on" : "") + (staleMark ? " ui6-q-row-stale" : "")}
					data-queue-sid={track.queue_sid}
					data-current={current ? "1" : "0"}
					data-stale={Number(track.stale) || 0}
					data-stale-state={staleMark}
					onClick={() => this.onRowClick(track)}>
					<span className="ui6-q-idx">
						{current ? <i className="play icon"></i> : (pos >= 0 ? pos + 1 : i + 1)}
					</span>
					<span className="ui6-q-title">
						{track.title || track.url}
						{staleMark ? (
							<span className={'ui6-q-stale ui6-q-stale-' + staleMark}
								data-stale-state={staleMark}
								title={staleBadgeLabel(staleMark)}>{staleBadgeLabel(staleMark)}</span>
						) : null}
					</span>
					<span className="ui6-q-artist">{track.artist}</span>
					<span className="ui6-q-dur">{SecondsToTime(Number(track.duration) || 0)}</span>
					<span className="ui6-q-ops">
						<button className="ui mini primary button"
							onClick={(e) => { if (e && e.stopPropagation) e.stopPropagation(); this.onRowClick(track); }}>
							{t('nowplaying.play')}
						</button>
						<button className={'ui mini basic button ui6-fav-btn' + (isFavorite(favItemOf(track), favFolder) ? ' active' : '')}
							data-fav-folder={favFolder}
							onClick={(e) => { if (e && e.stopPropagation) e.stopPropagation(); this.toggleFav(track); }}>
							{isFavorite(favItemOf(track), favFolder) ? '★ ' + t('fav.added') : '★ ' + t('fav.add')}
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
				{/* 「选收藏夹」入口（2027-01-01）：与搜索页 batchBar 同一实现（class 复用
				 * .ui6-res-batch/.ui6-res-favfolder），选中的夹就是行内 ★ 按钮的落点（favStore 传 folder） */}
				{favFolders.length > 0 ? (
					<div className="ui6-res-batch ui6-q-favbar" key="ui6-q-favbar">
						<span className="ui6-res-batch-label">{t('fav.folder')}</span>
						<select className="ui6-res-favfolder ui6-q-favfolder" value={favFolder}
							data-fav-folder-select="1" onChange={this.onFavFolderSelect}>
							{favFolders.map(function (f) {
								var n = (f.items instanceof Array) ? f.items.length : 0;
								return <option key={f.id} value={f.id}>{String(f.name || f.id) + ' (' + n + ')'}</option>;
							})}
						</select>
					</div>
				) : null}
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
				{this.state.staleNote ? <div className="ui6-q-stale-note" data-stale-note="1">{this.state.staleNote}</div> : null}
				{this.state.favError ? <div className="ui6-dl-error" data-fav-error="1">{this.state.favError}</div> : null}
				{this.state.dlError ? <div className="ui6-dl-error">{this.state.dlError}</div> : null}
				{this.state.dlStatus ? <div className="ui6-dl-status">{this.state.dlStatus}</div> : null}
			</div>
		);
	}
}
