import { h, Component } from 'preact';
import {SecondsToTime} from '../util'
import {t} from '../i18n'
import {sendCommand} from '../mpdws'
import {EVENTS} from '../wsProtocol.js'

/*
 * B2 曲库浏览（2027-01-01，只动前端；服务端 C/C++ 一行未改）。
 *
 * 命令与回包形状逐字抄服务端代码，不改格式：
 *   发 `MPD_API_GET_BROWSE,<offset>,<path>`
 *     取证 src/mpd_client.c:911-925 —— 第 2 段是 offset（strtoul :916），
 *     第 3 段起是 path（`get_arg2` = 第二个逗号之后的全部，取证 :651-657），
 *     所以路径里带逗号不会被截断；第三段缺失时服务端直接丢弃请求（:917-918
 *     `if((token = strtok(NULL, ",")) == NULL) goto out_browse;`），
 *     ⇒ 根目录必须写成 '/'，不能发空的第三段（`MPD_API_GET_BROWSE,0,` 无回包）。
 *   回 `{"type":"browse","data":[ ... ]}`            取证 src/mpd_client.c:1628
 *     目录   {"type":"directory","dir":"<path>"}                  :1673-1675
 *     歌曲   {"type":"song","uri":"<uri>","duration":N,"title":…} :1661-1667
 *            （browse 只拼 uri/duration/title 三个字段，服务端此处不出 artist/album）
 *     歌单   {"type":"playlist","plist":"<path>"}                 :1680-1682
 *     分页   {"type":"wrap","count":N}（本页 MAX_ELEMENTS_PER_PAGE 满、后面还有） :1646-1648
 *
 * 回包经 player.js 转发：未识别的 type（browse 属于这类）被广播成事件 "mpdMessage"，
 * data 就是整包 JSON（取证 src/js/jsx/player.js:118-121）。
 *
 * 入队沿用既有封装，不新造：事件 "playerEnqueue" + action ADDPLAY
 * （消费方 src/js/jsx/player.js:245-330；本地条目走 POST /api/queue/add/play，
 *  判据 src/js/jsx/queueCacheStore.js:19-29 —— source==='local' 不进缓存端点）。
 * url 直接给 browse 的 uri：服务端入队把它交给 mpd_run_add_id
 * （取证 src/mpdqueue.cpp:142），uri 就是 MPD 认的那条路径。
 */

var ROOT = '/';

function baseName(uri) {
	var s = String(uri == null ? '' : uri);
	var i = s.lastIndexOf('/');
	return i >= 0 ? s.slice(i + 1) : s;
}

/* browse 回包条目 → 视图条目；服务端条目级 type 见文件头取证行号 */
function entryKind(e) {
	if (!e || typeof e !== 'object') return null;
	if (e.type === EVENTS.SONG) return 'song';
	if (e.type === EVENTS.DIRECTORY) return 'directory';
	if (e.type === EVENTS.PLAYLIST) return 'playlist';
	if (e.type === EVENTS.WRAP) return 'wrap';
	return null;
}

export default class LibraryBrowse extends Component {
	state = {
		path: ROOT,
		trail: [],
		entries: [],
		wrap: 0,
		loading: true,
		error: ''
	}

	constructor(props, context) {
		super(props, context);
		this._eventSub = {
			subscriber: this,
			event: ["mpdMessage"]
		};
		props.events.subscribe(this._eventSub);

		this.load = this.load.bind(this);
		this.openDir = this.openDir.bind(this);
		this.goUp = this.goUp.bind(this);
		this.enqueueSong = this.enqueueSong.bind(this);
		this.playSong = this.playSong.bind(this);
	}

	componentDidMount() {
		// 进入浏览视图就发根目录浏览（offset=0，path='/'）
		this.load(ROOT);
	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	load(path) {
		var p = String(path == null ? ROOT : path);
		if (p === '') p = ROOT;
		this.setState({loading: true, error: ''});
		sendCommand(EVENTS.MPD_API_GET_BROWSE + ',0,' + p);
	}

	receive(event) {
		if (event.event !== 'mpdMessage') return;
		var msg = event.data;
		if (!msg || msg.type !== EVENTS.BROWSE) return;
		// 服务端 browse 回包不带请求路径，按「最近一次请求」归属：只认在飞请求期间的回包
		if (!this.state.loading) return;
		var raw = Array.isArray(msg.data) ? msg.data : [];
		var entries = [];
		var wrap = 0;
		for (var i = 0; i < raw.length; i++) {
			var kind = entryKind(raw[i]);
			if (kind === 'wrap') { wrap = Number(raw[i].count) || 0; continue; }
			if (kind === null) continue;
			entries.push({kind: kind, raw: raw[i]});
		}
		this.setState({entries: entries, wrap: wrap, loading: false, error: ''});
	}

	openDir(entry) {
		if (!entry) return;
		var dir = String((entry.raw && entry.raw.dir) || '');
		if (dir === '') return;
		var trail = this.state.trail.concat([this.state.path]);
		this.setState({trail: trail, path: dir, entries: [], wrap: 0});
		this.load(dir);
	}

	goUp() {
		var trail = this.state.trail.slice();
		if (trail.length === 0) return;
		var prev = trail.pop();
		this.setState({trail: trail, path: prev, entries: [], wrap: 0});
		this.load(prev);
	}

	/* 入队并播放 / 只入队：逐字照 settings.js:425-436 的既有封装形状 */
	sendToQueue(entry, play) {
		if (!entry || entry.kind !== 'song') return;
		var uri = String((entry.raw && entry.raw.uri) || '');
		if (uri === '') return;
		if (!this.props.events) return;
		this.props.events.publish({
			event: 'playerEnqueue',
			data: {action: play ? 'ADDPLAY' : 'ADD', tracks: [{
				artist: '', album: '', title: entry.raw.title || baseName(uri),
				url: uri, source: 'local', duration: Number(entry.raw.duration) || 0
			}]}
		});
	}

	enqueueSong(entry) {
		this.sendToQueue(entry, false);
	}

	playSong(entry) {
		this.sendToQueue(entry, true);
	}

	render() {
		var self = this;
		var path = String(this.state.path || ROOT);
		var atRoot = this.state.trail.length === 0 && path === ROOT;
		var entries = Array.isArray(this.state.entries) ? this.state.entries : [];
		var dirs = 0, songs = 0;
		for (var c = 0; c < entries.length; c++) {
			if (entries[c].kind === 'directory') dirs++;
			else if (entries[c].kind === 'song') songs++;
		}

		var rows = entries.map(function (entry, i) {
			if (entry.kind === 'directory') {
				return (
					<div className="ui6-browse-row ui6-browse-dir" key={'d' + i} data-kind="directory"
						data-path={entry.raw.dir}>
						<button className="ui6-browse-dir-name" data-dir={entry.raw.dir}
							onClick={function () { self.openDir(entry); }}>
							<i className="folder icon"></i>
							<span className="ui6-browse-dir-text">{entry.raw.dir}</span>
						</button>
						<span className="ui6-browse-kind">{t('browse.directory')}</span>
					</div>
				);
			}
			if (entry.kind === 'playlist') {
				return (
					<div className="ui6-browse-row ui6-browse-pl" key={'p' + i} data-kind="playlist"
						data-path={entry.raw.plist}>
						<span className="ui6-browse-pl-name" data-plist={entry.raw.plist}>{entry.raw.plist}</span>
						<span className="ui6-browse-kind">{t('browse.playlist')}</span>
					</div>
				);
			}
			var title = entry.raw.title || baseName(entry.raw.uri);
			return (
				<div className="ui6-browse-row ui6-browse-song" key={'s' + i} data-kind="song"
					data-uri={entry.raw.uri}>
					<span className="ui6-browse-title" title={entry.raw.uri}>{title}</span>
					<span className="ui6-browse-dur">{SecondsToTime(Number(entry.raw.duration) || 0)}</span>
					<span className="ui6-browse-ops">
						<button className="ui mini primary button ui6-browse-play" data-uri={entry.raw.uri}
							onClick={function () { self.playSong(entry); }}>
							{t('nowplaying.play')}
						</button>
						<button className="ui mini basic button ui6-browse-enq" data-uri={entry.raw.uri}
							onClick={function () { self.enqueueSong(entry); }}>
							{t('panel.enqueue')}
						</button>
					</span>
				</div>
			);
		});

		return (
			<div className="ui6-browse" data-ui6="browse" data-path={path}
				data-loading={this.state.loading ? '1' : '0'} data-count={entries.length}>
				<div className="ui6-browse-bar">
					<button className="ui mini basic button ui6-browse-up" disabled={atRoot}
						onClick={this.goUp}>
						{t('browse.up')}
					</button>
					<span className="ui6-browse-path" data-atroot={atRoot ? '1' : '0'}>
						{atRoot ? t('browse.root') : path}
					</span>
					<span className="ui6-browse-count">{t('browse.count', {dirs: dirs, songs: songs})}</span>
				</div>
				{this.state.loading ? <div className="ui6-browse-loading">{t('browse.loading')}</div> : null}
				{!this.state.loading && rows.length === 0 ?
					<div className="ui6-browse-empty">{t('browse.empty')}</div> : null}
				{rows.length > 0 ? <div className="ui6-browse-list">{rows}</div> : null}
				{this.state.wrap > 0 ?
					<div className="ui6-browse-more">{t('browse.more', {count: this.state.wrap})}</div> : null}
				{this.state.error ? <div className="ui6-browse-error">{this.state.error}</div> : null}
			</div>
		);
	}
}
