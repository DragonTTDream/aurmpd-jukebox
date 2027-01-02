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
/* 2.0.0: 曲库浏览分两个根：缓存（MPD music_directory 根 = cache 目录）与用户自定义音乐目录
 * （MPD 侧是 cache/local junction，设置里的本地曲库目录）。 */
var USER_ROOT = 'local';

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
		root: 'cache',
		path: ROOT,
		trail: [],
		entries: [],
		wrap: 0,
		offset: 0,
		pendingOffset: 0,
		loading: true,
		loadingMore: false,
		error: '',
		/* 2.0.0: search single tracks in the current root (same idea as the local library search) */
		search: '',
		searchTerm: '',
		searching: false,
		searchResults: [],
		searchWrapped: false,
		searchError: ''
	}

	constructor(props, context) {
		super(props, context);
		this._eventSub = {
			subscriber: this,
			event: ["mpdMessage"]
		};
		props.events.subscribe(this._eventSub);

		this.load = this.load.bind(this);
		this.switchRoot = this.switchRoot.bind(this);
		this.onSearchInput = this.onSearchInput.bind(this);
		this.runSearch = this.runSearch.bind(this);
		this.clearSearch = this.clearSearch.bind(this);
		this.openDir = this.openDir.bind(this);
		this.searchTimer = null;
		/* Browse/search replies carry no request id. WebSocket replies are in-order
		 * with the commands we send, so keep a FIFO of pending requests and only
		 * apply the reply of the latest browse/search; stale replies are dropped. */
		this.browseSeq = 0;
		this.searchSeq = 0;
		this._pending = [];
		this.goUp = this.goUp.bind(this);
		this.enqueueSong = this.enqueueSong.bind(this);
		this.playSong = this.playSong.bind(this);
	}

	componentDidMount() {
		// 进入浏览视图就发根目录浏览（offset=0，path='/'）
		this.load(ROOT, 0);
	}

	componentWillUnmount() {
		if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null; }
		this._pending = [];
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	load(path, offset) {
		var p = String(path == null ? ROOT : path);
		if (p === '') p = ROOT;
		var off = Number(offset) > 0 ? Math.floor(Number(offset)) : 0;
		this.browseSeq++;
		this._pending.push({kind: 'browse', seq: this.browseSeq, path: p, offset: off,
			root: (p === USER_ROOT || p.indexOf(USER_ROOT + '/') === 0) ? 'user' : 'cache'});
		var more = off > 0 && !this.state.loading;
		this.setState({loading: !more, loadingMore: more, error: '', pendingOffset: off});
		sendCommand(EVENTS.MPD_API_GET_BROWSE + ',' + off + ',' + p);
	}

	switchRoot(mode) {
		var m = (mode === 'user') ? 'user' : 'cache';
		if (m === this.state.root) return;
		var rootPath = (m === 'user') ? USER_ROOT : ROOT;
		if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null; }
		if (this.searchInput) this.searchInput.value = '';
		this.setState({root: m, trail: [], path: rootPath, entries: [], wrap: 0, offset: 0,
			loading: true, loadingMore: false, error: '', pendingOffset: 0,
			search: '', searchTerm: '', searching: false, searchResults: [], searchWrapped: false, searchError: ''});
		this.load(rootPath, 0);
	}

	/* ---------------- 2.0.0 search single tracks in the current root ---------------- */
	onSearchInput(e) {
		var self = this;
		var raw = String((e && e.target && e.target.value) || '');
		this.setState({search: raw});
		if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null; }
		var term = raw.trim();
		if (term === '') {
			this.searchSeq++;
			this.setState({searchTerm: '', searching: false, searchResults: [], searchWrapped: false, searchError: ''});
			return;
		}
		this.searchTimer = setTimeout(function () {
			self.searchTimer = null;
			self.runSearch(term);
		}, 250);
	}

	runSearch(term) {
		var q = String(term == null ? '' : term).trim();
		if (q === '') return;
		q = q.replace(/[\r\n]/g, ' ');
		this.searchSeq++;
		this._pending.push({kind: 'search', seq: this.searchSeq, term: q,
			root: (this.state.path === USER_ROOT || String(this.state.path || '').indexOf(USER_ROOT + '/') === 0) ? 'user' : 'cache'});
		this.setState({searchTerm: q, searching: true, searchResults: [], searchWrapped: false, searchError: ''});
		sendCommand(EVENTS.MPD_API_SEARCH + ',' + q);
	}

	clearSearch() {
		if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null; }
		this.searchSeq++;   /* invalidates any in-flight search reply */
		if (this.searchInput) this.searchInput.value = '';
		this.setState({search: '', searchTerm: '', searching: false, searchResults: [], searchWrapped: false, searchError: ''});
	}

	receive(event) {
		if (event.event !== 'mpdMessage') return;
		var msg = event.data;
		if (!msg) return;
		var takePending = function (kind) {
			for (var i = 0; i < this._pending.length; i++) {
				if (this._pending[i].kind === kind) return this._pending.splice(i, 1)[0];
			}
			return null;
		}.bind(this);
		if (msg.type === 'error') {
			/* One MPD reply per command, in order => an error belongs to the oldest pending request. */
			var perr = this._pending.shift();
			if (!perr) {
				if (this.state.searching) this.setState({searching: false, searchError: String(msg.data || 'error')});
				else if (this.state.loading || this.state.loadingMore) this.setState({loading: false, loadingMore: false, pendingOffset: 0, error: String(msg.data || 'error')});
				return;
			}
			if (perr.kind === 'search') {
				if (perr.seq !== this.searchSeq) return;
				this.setState({searching: false, searchError: String(msg.data || 'error')});
			} else {
				if (perr.seq !== this.browseSeq) return;
				this.setState({loading: false, loadingMore: false, pendingOffset: 0, error: String(msg.data || 'error')});
			}
			return;
		}
		if (msg.type === EVENTS.SEARCH) {
			var reqS = takePending('search');
			if (!reqS || reqS.seq !== this.searchSeq || !this.state.searching) return;
			var sraw = Array.isArray(msg.data) ? msg.data : [];
			var isUserRoot = reqS.root === 'user';
			var results = [];
			var swrapped = false;
			for (var k = 0; k < sraw.length; k++) {
				var row = sraw[k];
				if (!row || typeof row !== 'object') continue;
				if (row.type === EVENTS.WRAP) { swrapped = true; continue; }
				if (row.type !== EVENTS.SONG) continue;
				var uri = String(row.uri || '');
				var inLocal = uri.indexOf(USER_ROOT + '/') === 0;
				/* 缓存根只收缓存文件；用户自定义目录根只收 local/ 下的歌 */
				if (isUserRoot ? !inLocal : inLocal) continue;
				results.push(row);
			}
			this.setState({searching: false, searchResults: results, searchWrapped: swrapped, searchError: ''});
			return;
		}
		if (msg.type !== EVENTS.BROWSE) return;
		var reqB = takePending('browse');
		if (!reqB || reqB.seq !== this.browseSeq) return;
		if (!this.state.loading && !this.state.loadingMore) return;
		var raw = Array.isArray(msg.data) ? msg.data : [];
		var entries = [];
		var wrap = 0;
		for (var i = 0; i < raw.length; i++) {
			var kind = entryKind(raw[i]);
			if (kind === 'wrap') { wrap = Number(raw[i].count) || 0; continue; }
			if (kind === null) continue;
			/* 缓存根不列出 local：它是用户自定义音乐目录的 junction，单独归「用户自定义音乐目录」根 */
			if (kind === 'directory' && reqB.root === 'cache' &&
				String(raw[i].dir || '') === USER_ROOT) continue;
			entries.push({kind: kind, raw: raw[i]});
		}
		var off = Number(reqB.offset) || 0;
		var merged = off > 0 ? (this.state.entries || []).concat(entries) : entries;
		this.setState({entries: merged, wrap: wrap, offset: off, pendingOffset: 0,
			loading: false, loadingMore: false, error: ''});
	}

	openDir(entry) {
		if (!entry) return;
		var dir = String((entry.raw && entry.raw.dir) || '');
		if (dir === '') return;
		var trail = this.state.trail.concat([this.state.path]);
		this.setState({trail: trail, path: dir, entries: [], wrap: 0, offset: 0});
		this.load(dir, 0);
	}

	goUp() {
		var trail = this.state.trail.slice();
		if (trail.length === 0) return;
		var prev = trail.pop();
		this.setState({trail: trail, path: prev, entries: [], wrap: 0, offset: 0});
		this.load(prev, 0);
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
				artist: String(entry.raw.artist || ''), album: String(entry.raw.album || ''),
				title: entry.raw.title || baseName(uri),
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
		var rootMode = (this.state.root === 'user') ? 'user' : 'cache';
		var rootPath = (rootMode === 'user') ? USER_ROOT : ROOT;
		var rootLabel = (rootMode === 'user') ? t('browse.rootUser') : t('browse.rootCache');
		var path = String(this.state.path || rootPath);
		var atRoot = this.state.trail.length === 0 && path === rootPath;
		var entries = Array.isArray(this.state.entries) ? this.state.entries : [];
		var dirs = 0, songs = 0;
		for (var c = 0; c < entries.length; c++) {
			if (entries[c].kind === 'directory') dirs++;
			else if (entries[c].kind === 'song') songs++;
		}

		var makeRows = function (list, prefix) {
			return list.map(function (entry, i) {
				if (entry.kind === 'directory') {
					return (
						<div className="ui6-browse-row ui6-browse-dir" key={prefix + 'd' + i} data-kind="directory"
							data-path={entry.raw.dir}>
							<button className="ui6-browse-dir-name" data-dir={entry.raw.dir}
								onClick={function () { self.openDir(entry); }}>
								<i className="folder icon"></i>
								<span className="ui6-browse-dir-text" title={entry.raw.dir}>{baseName(entry.raw.dir) || entry.raw.dir}</span>
							</button>
							<span className="ui6-browse-kind">{t('browse.directory')}</span>
						</div>
					);
				}
				if (entry.kind === 'playlist') {
					return (
						<div className="ui6-browse-row ui6-browse-pl" key={prefix + 'p' + i} data-kind="playlist"
							data-path={entry.raw.plist}>
							<span className="ui6-browse-pl-name" data-plist={entry.raw.plist} title={entry.raw.plist}>{baseName(entry.raw.plist) || entry.raw.plist}</span>
							<span className="ui6-browse-kind">{t('browse.playlist')}</span>
						</div>
					);
				}
				var title = entry.raw.title || baseName(entry.raw.uri);
				var artist = String(entry.raw.artist || '');
				var label = artist !== '' ? (title + ' - ' + artist) : title;
				return (
					<div className="ui6-browse-row ui6-browse-song" key={prefix + 's' + i} data-kind="song"
						data-uri={entry.raw.uri}>
						<span className="ui6-browse-title" title={entry.raw.uri}>{label}</span>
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
		};
		var rows = makeRows(entries, '');
		var searchMode = String(this.state.search || '').trim() !== '';
		var searchList = Array.isArray(this.state.searchResults) ? this.state.searchResults : [];
		var searchEntries = searchList.map(function (s) { return {kind: 'song', raw: s}; });
		var searchRows = makeRows(searchEntries, 'q');
		var searchTerm = String(this.state.searchTerm || String(this.state.search || '').trim());

		return (
			<div className="ui6-browse" data-ui6="browse" data-path={path} data-root={rootMode}
				data-loading={this.state.loading ? '1' : '0'} data-count={entries.length}>
				<div className="ui6-browse-roots" role="tablist">
					<button className={'ui mini button ui6-browse-root-btn' + (rootMode === 'cache' ? ' active' : '')}
						type="button" role="tab" data-browse-root="cache"
						aria-selected={rootMode === 'cache' ? 'true' : 'false'}
						onClick={function () { self.switchRoot('cache'); }}>
						{t('browse.rootCache')}
					</button>
					<button className={'ui mini button ui6-browse-root-btn' + (rootMode === 'user' ? ' active' : '')}
						type="button" role="tab" data-browse-root="user"
						aria-selected={rootMode === 'user' ? 'true' : 'false'}
						onClick={function () { self.switchRoot('user'); }}>
						{t('browse.rootUser')}
					</button>
				</div>
				<div className="ui6-browse-search">
					<i className="search icon"></i>
					<input ref={(el) => { this.searchInput = el; }} className="ui6-browse-search-input"
						type="text" placeholder={t('browse.searchPlaceholder')}
						value={this.state.search} onInput={this.onSearchInput} />
					{this.state.search !== '' ?
						<button type="button" className="ui mini basic button ui6-browse-search-clear"
							onClick={this.clearSearch}>{t('search.clear')}</button> : null}
				</div>
				<div className="ui6-browse-bar">
					<button className="ui mini basic button ui6-browse-up" disabled={atRoot}
						onClick={this.goUp}>
						{t('browse.up')}
					</button>
					<span className="ui6-browse-path" data-atroot={atRoot ? '1' : '0'}>
						{atRoot ? rootLabel : path}
					</span>
					<span className="ui6-browse-count">{t('browse.count', {dirs: dirs, songs: songs})}</span>
				</div>
				{searchMode ? (
					<div className="ui6-browse-search-area">
						<div className="ui6-browse-search-status">
							{this.state.searching ? t('browse.searching')
								: t('browse.searchResults', {term: searchTerm, count: searchList.length})}
						</div>
						{this.state.searchError ? <div className="ui6-browse-error">{this.state.searchError}</div> : null}
						{searchRows.length > 0 ? <div className="ui6-browse-list">{searchRows}</div> : null}
						{!this.state.searching && !this.state.searchError && searchRows.length === 0 ?
							<div className="ui6-browse-empty">{t('browse.searchNoResults')}</div> : null}
						{this.state.searchWrapped ? <div className="ui6-browse-search-more">{t('search.more')}</div> : null}
					</div>
				) : (
					<div className="ui6-browse-results">
						{this.state.loading ? <div className="ui6-browse-loading">{t('browse.loading')}</div> : null}
						{!this.state.loading && rows.length === 0 ?
							<div className="ui6-browse-empty">{t('browse.empty')}</div> : null}
						{rows.length > 0 ? <div className="ui6-browse-list">{rows}</div> : null}
						{this.state.wrap > 0 ?
							<div className="ui6-browse-more">
								<span>{t('browse.more', {count: this.state.wrap})}</span>
								<button className="ui mini basic button ui6-browse-more-btn" type="button"
									disabled={this.state.loadingMore}
									onClick={function () { self.load(path, self.state.wrap); }}>
									{this.state.loadingMore ? t('browse.loading') : t('browse.loadMore')}
								</button>
							</div> : null}
						{this.state.error ? <div className="ui6-browse-error">{this.state.error}</div> : null}
					</div>
				)}
			</div>
		);
	}
}
