import { h, Component } from 'preact';
import {UPSTREAM_URL, UPSTREAM_LABEL, UPSTREAM_NAME, REPO_URL, REPO_LABEL, REPO_NAME, APP_VERSION} from '../version'
import Events from '../events'
import {EVENTS} from '../wsProtocol.js'
import PlayerExtras from '../playerextra'
import Player, {PlaybackBar} from './player'
import PlaylistManager from './playlist'
import PlayerQueue from './queue'
import NowPlaying from './nowplaying'
import ArtistList from './browser'
// B2 曲库浏览 / B3 服务端搜索（2027-01-01）：两张主列卡片，各自一个文件
import LibraryBrowse from './libbrowse'
import LibrarySearch from './libsearch'
import {ImageViewer} from './common'
import Settings from './settings'
import Sources from './sources'
import {ArrayDeleteElement, SecondsToTime} from '../util'
import {getFavorites, getFolders, subscribeFavorites, subscribeFolders, loadFavorites, removeFavorite, createFolder, renameFolder, deleteFolder} from './favStore'
import {t, getLanguage, onLanguageChange, offLanguageChange} from '../i18n'
// 端口口径：服务端真正在听的口（effective），失败时回退 JUKEBOX_PORT_FALLBACK
import {fetchPort} from './settingsStore'

/*
 * UI-6 布局（spec/ui6.md §二「目标形状」照参考面板 1 钉死）：
 *
 *   顶部条（player.js 的 .ui6-topbar，56px 一行）
 *   主体栅格 .ui6-main：桌面 >=1024px 三列 `240px 1fr 300px`，列/行间距 16px
 *     左列：音源 (n / 20) 卡片（sources.js）+ 导航卡片（本文件）
 *     中列：现在播放卡片（nowplaying.js）+ 歌词折叠卡片（nowplaying.js）+ 搜索结果卡片（sources.js）
 *     右列：播放队列卡片（queue.js）+ 输出与状态卡片（本文件，页脚署名并入此处，spec §一.10）
 *   底部条 .ui6-playbar（player.js PlaybackBar，64px sticky）——全站唯一的播放控制/进度/音量
 *
 * 手机 <768px：单列，卡片顺序由 CSS 的 order 定为 现在播放 → 播放队列 → 搜索结果 → 歌词 → 输出与状态；
 * 左栏（音源卡片 + 导航卡片）变抽屉，顶部条的汉堡按钮开启（spec §二「栅格（手机）」）。
 *
 * 卡片本身由各子组件直接作为 .ui6-main 的栅格子元素返回（preact 允许 render 返回数组，
 * 数组里的元素就是 .ui6-main 的直接子节点），栅格归属写在 default.css 的 grid-column 上。
 */

// 输出与状态卡片里的端口口径（参考面板 1 右列下卡片；数字不是文案，文案在 i18n 键里）
const MPD_PORT = 6600;
// 回退常量（唯一允许出现的一次 8600）：真实口径来自 GET /api/settings/port 的 effective
// （端口可以是 -p 命令行、.mpd/aurmpd-settings.json 或默认值），请求失败/还没回包时用它，
// 保证「本机 HTTP 端口」那一行永远有数字，不会白屏。
const JUKEBOX_PORT_FALLBACK = 8600;

// 收藏夹列表的纯前端分页页长（「加载更多」每次 +1 页；数据全在 favStore 快照里，不发请求）
const FAV_PAGE_SIZE = 20;

// 导航条目（参考面板 1 左列导航列表；方案E 增加独立的「搜索」视图）
// B2/B3（2027-01-01）：'browse' 曲库浏览（服务端 MPD_API_GET_BROWSE）、
// 'libsearch' 服务端搜索（服务端 MPD_API_SEARCH）——两条插在 'local' 之后，
// 前 8 条相对顺序逐字不动（layout.test.js 的基线断言）。
// NAV-TRIM (2027-01-01, per user request): 'charts' and 'artists' are removed from the list.
// They were nav items with no data source behind them (see the note under the view branches).
// The 8 remaining ids keep their relative order verbatim: search, local, browse,
// libsearch, playlists, queue, favorites.
// 2.0.0: user asked to remove the legacy empty 'online' view (Selection) as well, so it is
// 7 ids now; the remaining relative order is unchanged.
const NAV_ITEMS = ['search', 'local', 'browse', 'libsearch', 'playlists', 'queue', 'favorites'];

export default class App extends Component {

	constructor(props, context) {
		super(props, context);

		this.state = {
			subsonic: props.subsonic,
			trackBuffer: props.trackBuffer,
			lang: getLanguage(),
			view: 'nowplaying',
			drawer: false,
			queueFilter: '',
			queueLength: 0
		}

		this.events = new Events();

		this._eventSub = {
			subscriber: this,
			// 方案E：订阅顶栏搜索确认事件 ui6Search —— 回车才切到独立搜索视图（输入过程中不跳转）
			event: ["appSettings", "ui6QueueInfo", "ui6Search"]
		};
		this.events.subscribe(this._eventSub);

		// re-render the whole tree (and refresh <title>/lang) on a language switch
		this.languageChanged = this.languageChanged.bind(this);
		onLanguageChange(this.languageChanged);
		this.nav = this.nav.bind(this);
		this.closeDrawer = this.closeDrawer.bind(this);
		this.onQueueFilterInput = this.onQueueFilterInput.bind(this);
		this.clearQueue = this.clearQueue.bind(this);
	}

	componentDidMount() {
		this.applyDocumentLanguage();
	}

	componentWillUnmount() {
		offLanguageChange(this.languageChanged);
		if (this._eventSub && this.events && typeof this.events.unsubscribe == 'function') {
			this.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	languageChanged(lang) {
		this.setState({lang: lang});
		this.applyDocumentLanguage();
	}

	applyDocumentLanguage() {
		document.title = t('app.title');
		document.documentElement.lang = getLanguage();
	}

	receive(event) {
		if (event.event == "appSettings") {
			if (this.playerExtras) this.playerExtras.terminate();
			this.setState({
				subsonic: event.data.subsonic,
				trackBuffer: event.data.trackBuffer
			});
		}
		if (event.event === "ui6QueueInfo") {
			this.setState({queueLength: Math.max(0, Math.floor(Number(event.data && event.data.count) || 0))});
		}
		if (event.event === "ui6Search") {
			// 顶栏回车确认：切到独立搜索视图（Sources 主区实例收到同一事件后执行一次搜索）
			this.setState({view: 'search', drawer: false});
		}
	}

	/**
	* 顶部条与导航卡片的跳转入口：'menu' = 开抽屉（手机）；'settings' / 'sources' 打开对应卡片；
	* 导航条目切换主列里的可选视图（'search' 搜索 / 'queue' 播放队列 / 本地曲库 / 歌单 / 在线曲库…）。
	*/
	nav(kind) {
		if (kind === 'menu') { this.setState({drawer: !this.state.drawer}); return; }
		if (kind === 'sources') { this.setState({view: 'sources', drawer: true}); return; }
		this.setState({view: kind, drawer: false});
	}

	closeDrawer() {
		if (this.state.drawer) this.setState({drawer: false});
	}

	/* 3b：队列卡工具栏的筛选输入框（只影响显示，不改队列本身） */
	onQueueFilterInput(e) {
		this.setState({queueFilter: e.target.value});
	}

	/* 3b：工具栏「清空」沿用队列卡现有 clear 逻辑（playerEnqueue REPLACE []） */
	clearQueue() {
		this.events.publish({event: "playerEnqueue", data: {action: "REPLACE", tracks: []}});
		this.setState({queueLength: 0});
	}

	render() {
		var player = <Player subsonic={this.state.subsonic} events={this.events}
			trackBuffer={this.state.trackBuffer} onNav={this.nav} />;

		var nowplaying = <NowPlaying subsonic={this.state.subsonic} events={this.events} iconSize="20" />;
		var playlists = <PlaylistManager subsonic={this.state.subsonic} events={this.events} iconSize="20" />;

		var artistList = <ArtistList subsonic={this.state.subsonic} events={this.events} iconSize="30" />;

		// 方案E：同一个 Sources 组件按 section 分两处渲染 —— 主区只出搜索卡（独立视图 view=search），
		// 设置子页只要音源管理卡。主区实例常驻挂载（active=false 时返回空数组），保证顶栏 ui6Search
		// 在任何视图下都有订阅者执行搜索；manage 实例在 receive 里忽略 ui6Search，避免重复请求。
		var sourcesResults = <Sources subsonic={this.state.subsonic} events={this.events} iconSize="20" section="results" active={this.state.view === 'search'} />;
		var sourcesManage = <Sources subsonic={this.state.subsonic} events={this.events} iconSize="20" section="manage" />;
		/* 2.0.1: 输出与状态、音源管理并入设置子页（「服务」「音源」），不再作为设置页右栏独立卡。 */
		var output = <OutputStatus events={this.events} />;
		var settings = <Settings subsonic={this.state.subsonic} events={this.events}
			sourcesManage={sourcesManage} outputCard={output} />;

		var messages = <Messages events={this.events} />;
		var playbar = <PlaybackBar events={this.events} subsonic={this.state.subsonic} />;

		var view = this.state.view;
		var navCard = <NavCard view={view} onNav={this.nav} />;

		// 方案E：队列与搜索彻底分开 —— view=queue / nowplaying（默认）只渲染播放队列卡，
		// view=search 只渲染搜索卡（sourcesResults 按 active 渲染）。两者各自是一张完整卡片。
		var queueView = (view === 'queue' || view === 'nowplaying');
		var queueTools = (
			<div className="ui6-panel-tools" data-ui6="queue-tools">
				<input className="ui6-q-filter" type="text" placeholder={t('panel.queueFilter')}
					value={this.state.queueFilter} onInput={this.onQueueFilterInput} />
				<span className="ui6-q-count">{t('panel.queueCount', {count: this.state.queueLength})}</span>
				<button className="ui mini basic button" onClick={this.clearQueue}>{t('panel.queueClear')}</button>
			</div>
		);
		var queue = queueView ? <PlayerQueue subsonic={this.state.subsonic} events={this.events}
			iconSize="20" filter={this.state.queueFilter}>{queueTools}</PlayerQueue> : null;

		var extra = null;
		// NAV-TRIM (2027-01-01): charts / artists branches were removed.
		// 2.0.0: the legacy 'online' Selection view (empty shell) is removed per user request.
		if (view === 'local') {
			extra = <div className="ui6-card ui6-main-card ui6-lib-card" data-ui6-view="lib">
				<div className="ui6-card-head">{t('panel.libTitle')}</div>
				{artistList}
			</div>;
		} else if (view === 'browse') {
			// B2 曲库浏览：进入即发 MPD_API_GET_BROWSE,0,/（取证见 libbrowse.js 文件头）
			extra = <div className="ui6-card ui6-main-card ui6-browse-card" data-ui6-view="browse">
				<div className="ui6-card-head">{t('panel.browseTitle')}</div>
				<LibraryBrowse subsonic={this.state.subsonic} events={this.events} iconSize="20" />
			</div>;
		} else if (view === 'libsearch') {
			// B3 服务端搜索：只在提交时发 MPD_API_SEARCH（空查询不发命令）
			extra = <div className="ui6-card ui6-main-card ui6-libsearch-card" data-ui6-view="libsearch">
				<div className="ui6-card-head">{t('panel.libSearchTitle')}</div>
				<LibrarySearch subsonic={this.state.subsonic} events={this.events} iconSize="20" />
			</div>;
		} else if (view === 'playlists') {
			extra = <div className="ui6-card ui6-main-card ui6-playlists-card" data-ui6-view="playlists">
				<div className="ui6-card-head">{t('panel.playlistsTitle')}</div>
				{playlists}
			</div>;
		} else if (view === 'settings') {
			extra = <div className="ui6-card ui6-main-card ui6-settings-card" data-ui6-view="settings">
				<div className="ui6-card-head">
					<button className="ui6-settings-back" onClick={() => this.nav('nowplaying')}>{t('panel.backToPlaying')}</button>
					<span>{t('panel.settingsTitle')}</span>
				</div>
				{settings}
			</div>;
		} else if (view === 'favorites') {
			extra = <div className="ui6-card ui6-main-card ui6-fav-card" data-ui6-view="favorites">
				<div className="ui6-card-head">{t('panel.favoritesTitle')}</div>
				<FavoritesView events={this.events} />
			</div>;
		}
		// charts / artists (the two nav items this build used to label as charts / artists) were
		// removed from the navigation on 2027-01-01 at the user's request: they were placeholder
		// items with no content, never implemented (their data source was never verified), so no
		// view branch and no card is kept for them here.

		// B2/B3 首屏排位（实测 2027-01-01：曲库浏览卡 top=836，视口 900，整卡在首屏之外）：
		// 这两张卡的 DOM 位置排在播放队列之前 —— .ui6-main 是 grid-auto-flow: row dense，
		// 中列（grid-column:2）的行序就是 DOM 序，所以 extra 进中列第 1 行、播放队列降到第 2 行。
		// 其它视图 DOM 序逐字不动；播放队列卡不删不挤，只是被让到下面。
		var extraFirst = (view === 'browse' || view === 'libsearch');

		return (
			<div className="ui6-app" data-ui6="app" data-drawer={this.state.drawer ? "open" : "closed"} data-view={view}>
				<ImageViewer title={t('imageViewer.title')} events={this.events} />
				{player}
				<div className="ui6-main">
					<div className="ui6-side" data-ui6="side">
						{nowplaying}
					</div>
					{extraFirst ? extra : null}
					<div className="ui6-panel" data-ui6="panel">
						{queue}
						{sourcesResults}
					</div>
					{navCard}
					{extraFirst ? null : extra}
				</div>
				<div className="ui6-scrim" onClick={this.closeDrawer}></div>
				{playbar}
				<MobileTabs view={view} onNav={this.nav} />
				{messages}
			</div>
		);
	}
}

/**
* 方案E 版本B（≤1023px）：底部 Tab 栏（桌面隐藏）。4 个 tab 切 view：
* 现在播放 / 搜索 / 播放队列 / 收藏夹（图标用语义 icon）。
*/
class MobileTabs extends Component {
	render() {
		var view = this.props.view;
		var tabs = [
			['nowplaying', 'music', 'panel.nowplaying'],
			['search', 'search', 'nav.search'],
			['queue', 'list', 'nav.queue'],
			['favorites', 'star', 'nav.favorites']
		];
		var items = tabs.map((tab) => {
			var id = tab[0];
			return (
				<button key={id} className={"ui6-mtab" + (view === id ? " active" : "")}
					data-mtab={id} onClick={() => this.props.onNav(id)}>
					<i className={tab[1] + " icon"}></i>
					<span>{t(tab[2])}</span>
				</button>
			);
		});
		return (
			<nav className="ui6-mtabs" data-ui6="mtabs">{items}</nav>
		);
	}
}

/**
* 导航卡片（参考面板 1 左列下半的导航列表）。
*/
class NavCard extends Component {
	render() {
		var items = NAV_ITEMS.map((id) => {
			var label = t('nav.' + id);
			return (
				<button key={id} className={"ui6-nav-item" + (this.props.view === id ? " active" : "")}
					data-nav={id} onClick={() => this.props.onNav(id)}>
					{label}
				</button>
			);
		});
		return (
			<div className="ui6-card ui6-nav-card" data-ui6="nav">
				<div className="ui6-card-head">{t('panel.navTitle')}</div>
				<div className="ui6-nav-list">{items}</div>
				{/* D6（spec/ui6b.md §一 D6，证据：本文件左栏导航卡 .ui6-nav-list 这一段，行号随改动会漂，不写行号）：
				*  左栏不再出现版本号；全站版本号只留底部条右侧一处 */}
			</div>
		);
	}
}

/**
* 收藏夹视图（Step 3 / 需求④ v2）：数据来自 /api/favorites（服务端共享）。
* 左侧文件夹列表（名称+数量，可新建/重命名/删除），右侧当前夹曲目列表
* （播放/加入队列/下载/移除沿用现有）。播放与下载经事件交给 Sources。
*/
class FavoritesView extends Component {
	constructor(props, context) {
		super(props, context);
		this.state = {folders: getFolders(), current: 'default', items: getFavorites(), error: '', newName: '', editing: '', editName: '', page: 1};
		this.onFav = this.onFav.bind(this);
		this.onFolders = this.onFolders.bind(this);
		this.selectFolder = this.selectFolder.bind(this);
		this.loadMore = this.loadMore.bind(this);
		this.onNewFolderInput = this.onNewFolderInput.bind(this);
		this.createFolder = this.createFolder.bind(this);
		this.startRename = this.startRename.bind(this);
		this.onRenameInput = this.onRenameInput.bind(this);
		this.saveRename = this.saveRename.bind(this);
		this.cancelRename = this.cancelRename.bind(this);
		this.deleteFolder = this.deleteFolder.bind(this);
	}

	componentDidMount() {
		this.unsub = subscribeFavorites(this.onFav);
		this.foldersUnsub = subscribeFolders(this.onFolders);
		loadFavorites();
		this.setState({folders: getFolders(), items: getFavorites()});
	}

	componentWillUnmount() {
		if (this.unsub) { this.unsub(); this.unsub = null; }
		if (this.foldersUnsub) { this.foldersUnsub(); this.foldersUnsub = null; }
	}

	onFav(list) {
		this.setState({items: list || [], folders: getFolders(), page: 1});
	}

	onFolders(list) {
		var fs = (list instanceof Array) ? list : [];
		var cur = String(this.state.current || 'default');
		var found = false;
		for (var i = 0; i < fs.length; i++) {
			if (fs[i] && String(fs[i].id) === cur) { found = true; break; }
		}
		this.setState({folders: fs, current: found ? cur : 'default', page: 1});
	}

	currentFolder() {
		var fs = this.state.folders || [];
		var cur = String(this.state.current || 'default');
		for (var i = 0; i < fs.length; i++) {
			if (fs[i] && String(fs[i].id) === cur) return fs[i];
		}
		for (var j = 0; j < fs.length; j++) {
			if (fs[j] && String(fs[j].id) === 'default') return fs[j];
		}
		return {id: 'default', name: '', items: []};
	}

	play(item, enqueue) {
		if (this.props.events) this.props.events.publish({event: 'favPlay', data: {item: item, enqueue: !!enqueue}});
	}

	download(item) {
		if (this.props.events) this.props.events.publish({event: 'favDownload', data: {item: item}});
	}

	remove(item) {
		var self = this;
		removeFavorite(item.id, this.state.current).then(function (ok) {
			if (!ok) self.setState({error: t('fav.failed')});
		});
	}

	selectFolder(id) {
		this.setState({current: String(id), error: '', editing: '', page: 1});
	}

	/* 「加载更多」：页码 +1（同一夹内继续往下排；纯前端，无请求）。 */
	loadMore() {
		this.setState({page: Math.max(1, Number(this.state.page) || 1) + 1});
	}

	onNewFolderInput(e) {
		this.setState({newName: String((e && e.target && e.target.value) || '')});
	}

	createFolder() {
		var self = this;
		var name = String(this.state.newName || '').trim();
		if (name === '') return;
		createFolder(name).then(function (folder) {
			if (!folder || !folder.id) { self.setState({error: t('fav.failed')}); return; }
			self.setState({newName: '', current: folder.id, error: ''});
		});
	}

	startRename(folder) {
		this.setState({editing: String(folder.id), editName: String(folder.name || '')});
	}

	onRenameInput(e) {
		this.setState({editName: String((e && e.target && e.target.value) || '')});
	}

	saveRename(id) {
		var self = this;
		var name = String(this.state.editName || '').trim();
		if (name === '') return;
		renameFolder(id, name).then(function (ok) {
			if (!ok) { self.setState({error: t('fav.failed')}); return; }
			self.setState({editing: '', editName: '', error: ''});
		});
	}

	cancelRename() {
		this.setState({editing: '', editName: ''});
	}

	deleteFolder(folder) {
		var self = this;
		if (!folder || String(folder.id) === 'default') return;
		if (typeof window !== 'undefined' && window.confirm &&
			!window.confirm(t('fav.confirmDeleteFolder', {name: String(folder.name || folder.id)}))) return;
		deleteFolder(folder.id).then(function (ok) {
			if (!ok) { self.setState({error: t('fav.failed')}); return; }
			if (String(self.state.current) === String(folder.id)) self.setState({current: 'default'});
		});
	}

	render() {
		var self = this;
		var folders = Array.isArray(this.state.folders) ? this.state.folders : [];
		var cur = this.currentFolder();
		var items = (cur && Array.isArray(cur.items)) ? cur.items : [];
		var page = Math.max(1, Number(this.state.page) || 1);
		var folderRows = folders.map(function (f) {
			var active = String(f.id) === String(cur.id);
			var count = (f.items instanceof Array) ? f.items.length : 0;
			if (self.state.editing === String(f.id)) {
				return (
					<div className={'ui6-fav-folder' + (active ? ' active' : '')} key={f.id}>
						<span className="ui6-fav-folder-edit">
							<input className="ui6-fav-rename-input" type="text" value={self.state.editName}
								onInput={self.onRenameInput} />
							<button className="ui mini basic button"
								onClick={function () { self.saveRename(f.id); }}>{t('fav.save')}</button>
							<button className="ui mini basic button"
								onClick={self.cancelRename}>{t('fav.cancel')}</button>
						</span>
					</div>
				);
			}
			return (
				<div className={'ui6-fav-folder' + (active ? ' active' : '')} key={f.id}>
					<button className="ui6-fav-folder-pick" onClick={function () { self.selectFolder(f.id); }}>
						<span className="ui6-fav-folder-name">{String(f.name || f.id)}</span>
						<span className="ui6-fav-folder-count">{count}</span>
					</button>
					{/* 改名对默认夹开放：服务端 renameFolder 对 default 没有保护（已实测），
					 * 夹名只是文档里的 name 字段；只有「删除」继续排除默认夹（不可删）。 */}
					<span className="ui6-fav-folder-ops">
						<button className="ui mini basic button"
							onClick={function () { self.startRename(f); }}>{t('fav.rename')}</button>
						{String(f.id) !== 'default' ? (
							<button className="ui mini basic red button"
								onClick={function () { self.deleteFolder(f); }}>{t('fav.remove')}</button>
						) : null}
					</span>
				</div>
			);
		});
		/* 列表纯前端分页：每页 20 条，「加载更多」把页码 +1（按钮是原生 button，键盘可达）。
		 * 数据本身全在内存（favStore 快照），不发请求、不新增 fetch 调用点。 */
		var shown = items.length > page * FAV_PAGE_SIZE ? items.slice(0, page * FAV_PAGE_SIZE) : items;
		var rows = shown.map(function (item, index) {
			return (
				<div className="ui6-fav-row" key={item.id || index}>
					<span className="ui6-fav-idx">{index + 1}</span>
					<span className="ui6-fav-name" title={item.name}>{item.name}</span>
					<span className="ui6-fav-artist" title={item.artist}>{item.artist}</span>
					<span className="ui6-fav-dur">{SecondsToTime(Number(item.duration) || 0)}</span>
					<span className="ui6-fav-src">{item.source || '-'}</span>
					<span className="ui6-fav-ops">
						<button className="ui mini primary button"
							onClick={function () { self.play(item, false); }}>{t('nowplaying.play')}</button>
						<button className="ui mini basic button"
							onClick={function () { self.play(item, true); }}>{t('panel.enqueue')}</button>
						<button className="ui mini basic button"
							onClick={function () { self.download(item); }}>{t('download.button')}</button>
						<button className="ui mini basic red button"
							onClick={function () { self.remove(item); }}>{t('fav.remove')}</button>
					</span>
				</div>
			);
		});
		return (
			<div className="ui6-fav-layout">
				<div className="ui6-fav-folders">
					<div className="ui6-fav-folders-head">{t('fav.folders')}</div>
					{folderRows}
					<div className="ui6-fav-folder-new">
						<input className="ui6-fav-newfolder-input" type="text" placeholder={t('fav.newFolder')}
							value={this.state.newName} onInput={this.onNewFolderInput} />
						<button className="ui mini basic button" onClick={this.createFolder}>{t('fav.createFolder')}</button>
					</div>
				</div>
				<div className="ui6-fav-main">
					<div className="ui6-fav-list" data-count={items.length} data-folder={cur ? cur.id : ''}
						data-page={page} data-shown={shown.length} data-pagesize={FAV_PAGE_SIZE}>
						{this.state.error ? <div className="lx-error">{this.state.error}</div> : null}
						{rows.length === 0 ? <div className="ui6-fav-empty">{t('fav.empty')}</div> : rows}
					</div>
					{/* 分页控件在滚动容器之外：列表滚到底就看得见「加载更多」 */}
					{items.length > shown.length ? (
						<div className="ui6-fav-more">
							<button className="ui basic button ui6-fav-loadmore" type="button"
								data-fav-loadmore="1" data-shown={shown.length} data-total={items.length}
								onClick={this.loadMore}>
								{t('fav.loadMore')}
							</button>
						</div>
					) : null}
				</div>
			</div>
		);
	}
}

/**
* 输出与状态卡片（参考面板 1 右列下卡片；页脚署名并入这里，spec §一.10/11）。
*
* 数据来源全部现成：
*   - 音量当前值：mpd status 广播的 volume（0..100 整数）；改音量只发既成事件 "playerVolume"
*     （换算在 player.js 的 volume()：*100 后 MPD_API_SET_VOLUME，本卡片不碰命令格式）。
*   - 输出设备：服务端回包 type=audio_devices，data:{current,devices[]}，经事件总线 mpdMessage 转发。
*/
class OutputStatus extends Component {
	state = {
		volume: 1.0,
		device: null,
		// 本机 HTTP 端口口径：先给回退值，挂载后从 /api/settings/port 的 effective 取真值
		port: JUKEBOX_PORT_FALLBACK
	}

	constructor(props, context) {
		super(props, context);
		this._eventSub = {
			subscriber: this,
			event: ["mpdstatus", "mpdMessage", "playerVolume"]
		};
		props.events.subscribe(this._eventSub);
		this.onVolDown = this.onVolDown.bind(this);
		this.onVolMove = this.onVolMove.bind(this);
		this.onVolUp = this.onVolUp.bind(this);
	}

	componentDidMount() {
		// 取「本进程真正在听的端口」：拿到就显示它，拿不到保持回退值（不许白屏）
		var self = this;
		fetchPort().then(function (p) {
			if (p && typeof p.effective === 'number' && p.effective > 0) self.setState({port: p.effective});
		}, function () {
			/* 保持 JUKEBOX_PORT_FALLBACK */
		});
	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus":
				if (event.data.volume != null && !this.drag) {
					this.setState({volume: Math.min(1, Math.max(0, Number(event.data.volume) / 100))});
				}
				break;
			case "playerVolume":
				this.setState({volume: event.data});
				break;
			case "mpdMessage":
				if (event.data && event.data.type === EVENTS.AUDIO_DEVICES && event.data.data) {
					var d = event.data.data;
					var list = Array.isArray(d.devices) ? d.devices : [];
					var cur = null;
					for (var i = 0; i < list.length; i++) {
						if (list[i].id === d.current) { cur = list[i].name || list[i].id; break; }
					}
					this.setState({device: cur || d.current || (list.length ? (list[0].name || list[0].id) : null)});
				}
				break;
		}
	}

	ratio(e) {
		var el = this.volRef;
		if (!el) return 0;
		var rect = el.getBoundingClientRect();
		if (rect.width <= 0) return 0;
		return Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
	}

	onVolDown(e) {
		e.preventDefault();
		this.drag = true;
		if (e.currentTarget.setPointerCapture) {
			try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) {}
		}
		this.onVolMove(e);
	}

	onVolMove(e) {
		if (!this.drag) return;
		e.preventDefault();
		var v = this.ratio(e);
		this.setState({volume: v});
		this.props.events.publish({event: "playerVolume", data: v});
	}

	onVolUp(e) {
		this.drag = false;
	}

	render() {
		var pct = Math.round(Math.min(1, Math.max(0, this.state.volume)) * 100);
		return (
			<div className="ui6-card ui6-output-card" data-ui6="output">
				<div className="ui6-card-head">{t('panel.output')}</div>

				{/* D1（spec/ui6b.md §一 D1，证据：右栏输出卡这一段只出纯文本读数 .ui6-out-level，行号随改动会漂，不写行号）：
				*  音量控件全站唯一 ⇒ 右栏只出纯文本读数，
				*  唯一的控件在底部控制条（player.js 的 .ui6-volume）。此行 className 内不得出现 volume。 */}
				<div className="ui6-out-row ui6-out-level" data-level={pct}>{t('panel.output.level', {pct: pct})}</div>

				<div className="ui6-out-row ui6-out-device" data-device={this.state.device || ''}>
						{t('panel.output.device')}: {this.state.device || t('panel.output.deviceUnknown')}
				</div>

				<div className="ui6-out-row">{t('panel.output.mpd', {port: MPD_PORT})}</div>
				<div className="ui6-out-row">{t('panel.output.http', {port: this.state.port})}</div>
				{/* UI-6c C2（spec/ui6c.md §一 C2）：两行技术自述并成一行，文案改为用户话（i18n panel.output.sourcesNote / relayNote）；状态区总行数 -1，不新增节点类型、不引入外部资源。 */}
				<div className="ui6-out-row ui6-out-soft">{t('panel.output.sourcesNote') + ' · ' + t('panel.output.relayNote')}</div>

				<Links />
			</div>
		);
	}
}

export class Messages extends Component {

	static defaultProps = {
		showTime: 8 // seconds
	}

	static message(events, message, type, icon) {
		events.publish({
			event: "message",
			data: {
				text: message.toString(),
				type: type,
				icon: icon
			}
		});
	}

	constructor(props, context) {
		super(props, context);

		this.state = {
			messages: []
		}

		this._eventSub = {
			subscriber: this,
			event: ["message"]
		};
		props.events.subscribe(this._eventSub);

		this.receive = this.receive.bind(this);
		this.removeMessage = this.removeMessage.bind(this);
	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		if (event.event == "message") {
			event.data._id = "msg" + Math.random();
			var msgs =  this.state.messages.slice();
			msgs.push(event.data);
			this.setState({messages: msgs});

			setTimeout(function() {
				this.removeMessage(event.data);
			}.bind(this), this.props.showTime * 1000);
		}
	}

	removeMessage(message) {
		var msgs =  this.state.messages.slice();
		ArrayDeleteElement(msgs, message);
		this.setState({messages: msgs});
	}

	render() {
		var anim = {
			animationDuration: ((this.props.showTime / 2) + 0.2) + "s",
			animationDelay: (this.props.showTime / 2) + "s"
		}

		var messages = this.state.messages.map(function(m) {
			var icon = m.icon ? <i className={m.icon + " icon"}></i> : null;
			return (
				<div className={"ui icon " + m.type + " message"} key={m._id} style={anim}>
					{icon}
					<p>{m.text}</p>
				</div>
			);
		});

		return (
			<div className="messages">
				{messages}
			</div>
		);
	}
}

class Links extends Component {
	render() {
		return (
			<div className="links ui6-out-links">
				<a className="repo-link upstream" href={UPSTREAM_URL} title={t('app.upstream') + ' · ' + UPSTREAM_LABEL}>
					<i className="github icon"></i>
					<span className="repo-name">{UPSTREAM_NAME}</span>
				</a>
				<span className="repo-sep">→</span>
				<a className="repo-link fork" href={REPO_URL} title={t('app.thisRepo') + ' · ' + REPO_LABEL}>
					<i className="github icon"></i>
					<span className="repo-name">{REPO_NAME}</span>
				</a>
			</div>
		);
	}
}
