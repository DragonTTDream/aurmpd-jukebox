import { h, Component } from 'preact';
import {loadServerSources, saveServerSources} from './sourceStore'
import {getFavorites, getFolders, isFavorite, toggleFavorite, loadFavorites, subscribeFavorites, subscribeFolders, addFavorites, createFolder} from './favStore'
import {fetchDownloadDirs, startDownload, waitDownloadTask, buildFilename} from './downloadStore'
import {queueCacheRequests, postQueueCache} from './queueCacheStore'
/* S3b（2027-01-02）记账本：入队那一刻记下这条在线歌的来源与取链参数（本地文件不记） */
import {mintWrite, PROVIDER_KUWO, PROVIDER_RECORD} from './mintBook'
import {entityTrack, resolveEntityTracks, entityShouldFetchNextPage, MAX_ENTITY_SONGS, MAX_ENTITY_PAGES} from './entityQueue'
import {UniqueID} from '../util'
import {t} from '../i18n'
import {API} from '../api.js'
import {LxHost, parseScriptHeader, MAX_SCRIPT_LENGTH, fetchTransport} from './lxhost'
import {
	KUWO_SOURCE, KUWO_HOMEPAGE, KUWO_REFERER, KUWO_USER_AGENT, SEARCH_RN,
	kuwoHeadersJson, kugouHeadersJson, neteaseHeadersJson, searchTargetUrl, searchOldTargetUrl,
	artistSongsTargetUrl, albumSongsTargetUrl, playlistSongsTargetUrl,
	kugouSearchTargetUrl, neteaseSearchTargetUrl,
	kugouSingerSongsTargetUrl, kugouAlbumSongsTargetUrl, kugouPlaylistSongsTargetUrl,
	neteasePlaylistDetailTargetUrl, neteaseArtistSongsTargetUrl, neteaseAlbumSongsTargetUrl,
	playUrlTargetUrl, lyricTargetUrl, relayWrappedUrl, parseSearchResponse, parseOldSearchResponse,
	parseAlbumSongsResponse, parsePlaylistSongsResponse,
	parseKugouSearchResponse, parseNeteaseSearchResponse,
	parseKugouEntitySongsResponse, parseNeteasePlaylistSongsResponse,
	parsePlayUrlResponse, parseLyricResponse
} from './kw'

/*
 * 音源管理界面（G2a）。
 *
 * - 脚本只存在浏览器 localStorage（键 lxSources / lxSourcesUi，与 Subsonic 的
 *   url/username/token/salt 等现成键不冲突），仓库与后端都不存放脚本正文。
 * - 导入路径两条：在线导入（HTTP 链接取回）与本地导入（选 .js 文件读文本）。
 * - 数量（20）、体积（9000000 字符）、逐字节去重、头部注释块，都在界面层校验并
 *   写进导入日志；宿主侧的取链校验在 lxhost.js（规范逐字数值）。
 * - “在线取链播放”最小闭环：调用方给定 musicInfo（name/title/singer/source 四个
 *   字段）→ 启用源的 musicUrl → 校验通过的 URL 按现成 /api/queue/add/play 形状
 *   （player.js:238，端点与请求体形状逐字保留）交给点歌链路。
 * - 取链失败/超时：一行红字写明原因，不静默；取链成功但播放失败：写明“需代流（G3）”。
 * - G3 同源代流：每个源一份“站点主页 + 注入头 JSON + 走代流开关”，播放前把取到的
 *   直链改写成 `<代流基址>?u=<encodeURIComponent(直链)>&h=<base64(头 JSON)>` 再交给
 *   上面的点歌链路（基址存 localStorage，键 lxRelayBase，由设置页编辑；代码逻辑里
 *   不写死地址，只有设置页默认值字符串）。关掉走代流就是把裸 URL 直接交给点歌链路。
 *   依据：mpd 该 build 的 curl 插件没有任何 header 项，防盗链直链直连必挂。
 */

const STORAGE_KEY = 'lxSources';   // 逐条音源记录（含脚本正文，仅存浏览器本地）
const UI_KEY = 'lxSourcesUi';      // 启用状态与顺序（与记录分离，便于按 id 匹配）
/* G3：代流基址存 localStorage 的键（与 Subsonic 的 url/username/token/salt、
   lxSources/lxSourcesUi、notifications/backgroundArt/trackBuffer/lang 都不撞名）。
   逻辑只读这个键；RELAY_DEFAULT_BASE 是设置页默认值字符串，不参与任何判断。 */
export const RELAY_KEY = 'lxRelayBase';
export const RELAY_DEFAULT_BASE = API.PROXY;   // G7-S3：代流做进点歌机本体，同源相对基址（常量在 api.js）
// 代流缺 h 时注入的固定 UA（与 work/g3/relay/jukebox-relay.py 里的常量逐字一致）
export const RELAY_DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

/* UI-5：平台选择是**用户偏好**（spec/ui5.md §三末行：搜索关键词与结果列表不写 localStorage，
   平台选择可持久化）。键名与 lxSources/lxSourcesUi/lxRelayBase/lxLyricPrefs 与 Subsonic 现成键都不撞名。 */
export const PLAY_SOURCE_KEY = 'lxPlaySource';

/* P3：真实平台名（i18n 成对键）与可选搜索来源（2026-12-30 实测可用的三家） */
const PLATFORM_LABEL_KEYS = {
	kuwo: 'source.kuwo', kw: 'source.kw', kg: 'source.kg', tx: 'source.tx',
	wy: 'source.wy', mg: 'source.mg', local: 'source.local'
};
function platformLabel(key) {
	var k = String(key == null ? '' : key).trim();
	if (k === '') return '-';
	return t(PLATFORM_LABEL_KEYS[k] || 'source.online');
}
/* 搜索来源候选：内置酷我 / 酷狗 / 网易云（QQ 搜索接口实测 500、咪咕返回 HTML，未做） */
const SEARCH_SOURCES = ['kuwo', 'kg', 'wy'];
/* 三家内置来源都支持 4 类检索（单曲/歌手/专辑/歌单）；导入 lx 源只有单曲能力 */
const SEARCH_TYPES = ['music', 'artist', 'album', 'playlist'];
function searchTypeSupported(src) {
	return SEARCH_SOURCES.indexOf(String(src || '')) >= 0;
}
function normalizeSearchTypeValue(type) {
	var v = String(type || 'music');
	return SEARCH_TYPES.indexOf(v) >= 0 ? v : 'music';
}
/* 行内多选/收藏菜单的行键（与 dlKey 同形，再加索引避免同曲重复行共用选中态） */
function rowKeyOf(item, index) {
	return dlKey(item) + '#' + String(index);
}
/* 点歌来源是导入源平台时，搜索来源默认跟随该平台（kw 走内置酷我搜索） */
function searchSourceForPlaySource(key) {
	var k = String(key == null ? '' : key).trim();
	if (k === KUWO_SOURCE || k === 'kw') return 'kuwo';
	if (k === 'kg' || k === 'wy') return k;
	return 'kuwo';
}
/* Row identity used for per-row download busy state (source + id + name). */
function dlKey(item) {
	return String((item && item.source) || '') + ':' +
		String((item && (item.uid || item.rid || item.musicrid)) || '') + ':' +
		String((item && (item.name || item.title)) || '');
}

const MAX_SOURCES = 20;            // 产品约定：最多 20 个已导入源（界面层拦截）
const LOG_LIMIT = 50;

const ONLINE_URL_RX = /^https?:\/\//;
const RELAY_BASE_RX = /^(\/|https?:\/\/)/;   // G7-S3：允许以 / 开头的同源相对基址
const TARGET_URL_RX = /^https?:\/\//;

/* ---------------- G3 代流：基址、头 JSON、URL 改写 ---------------- */

// 代流基址：运行时读 localStorage；没设过就用设置页默认值字符串
export function relayBase() {
	var stored = '';
	try { stored = localStorage.getItem(RELAY_KEY) || ''; } catch (e) { stored = ''; }
	var base = String(stored).trim();
	return RELAY_BASE_RX.test(base) ? base : RELAY_DEFAULT_BASE;
}

// 头 JSON 里有中文：先 encodeURIComponent 再 unescape 展开成 latin1 字节，btoa 才不炸
export function b64Json(obj) {
	var json = JSON.stringify(obj);
	return btoa(unescape(encodeURIComponent(json)));
}

// 目标直链的主页（取 scheme://host[:port]），站点主页为空时的兜底
function originOf(url) {
	var match = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\/?#]+)/.exec(String(url || ''));
	return match ? match[1] : '';
}

// 注入头 JSON 的默认值：{"Referer":"<站点主页>/","User-Agent":"<固定 UA>"}
export function defaultHeadersJson(homepage, url) {
	var site = String(homepage || '').trim().replace(/\/+$/, '');
	if (site === '') site = originOf(url).replace(/\/+$/, '');
	if (site === '') site = '/';
	return JSON.stringify({ 'Referer': site + '/', 'User-Agent': RELAY_DEFAULT_UA });
}

// 头 JSON 编辑框里的文本 → 代流用的 base64；文本不是合法 JSON 时回退默认头
export function headersToB64(headersJson, homepage, url) {
	var text = String(headersJson || '').trim();
	var obj = null;
	if (text !== '') {
		try { obj = JSON.parse(text); } catch (e) { obj = null; }
	}
	if (obj === null || typeof obj !== 'object' || obj instanceof Array) {
		try { obj = JSON.parse(defaultHeadersJson(homepage, url)); } catch (e) { obj = null; }
	}
	if (obj === null) obj = { 'Referer': '/', 'User-Agent': RELAY_DEFAULT_UA };
	return b64Json(obj);
}

// 同源相对基址要交给 mpd 去取流：mpd 的 curl 插件不认相对路径（规格 §一.12）⇒ 拼成绝对地址
function absoluteOrigin() {
	try {
		if (typeof window !== 'undefined' && window.location && window.location.origin) return String(window.location.origin);
	} catch (e) { return ''; }
	return '';
}

// 改写形状：<基址>?u=<encodeURIComponent(目标URL)>&h=<base64(JSON 头)>
// 基址允许只写到 scheme://host:port（补 /stream）、带尾斜杠/尾 ?，也允许同源相对基址
// （G7-S3：以 / 开头的基址就是本体的 /api/proxy，不补 /stream，交 mpd 的那一支绝对化）
export function relayTargetUrl(url, homepage, headersJson) {
	var target = String(url || '');
	if (!TARGET_URL_RX.test(target)) return target;   // 非 http(s) 直链不改写
	var base = String(relayBase()).trim();
	var relative = base.charAt(0) === '/';
	var endpoint = base.replace(/\?+$/, '').replace(/\/+$/, '');
	var query = encodeURIComponent(target) + '&h=' + headersToB64(headersJson, homepage, target);
	var link = (relative || /\/stream$/.test(endpoint) ? endpoint + '?u=' : endpoint + '/stream?u=');
	return relative ? absoluteOrigin() + link + query : link + query;
}

function loadRecords() {
	try {
		var raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return [];
		var arr = JSON.parse(raw);
		if (!(arr instanceof Array)) return [];
		return arr.filter(function (rec) {
			return rec && typeof rec.script == 'string' && rec.script.length > 0;
		});
	} catch (e) { return []; }
}

function loadUi() {
	try {
		var raw = localStorage.getItem(UI_KEY);
		if (!raw) return [];
		var arr = JSON.parse(raw);
		return (arr instanceof Array) ? arr : [];
	} catch (e) { return []; }
}

/* UI-5：读回上次选的平台（用户偏好；酷我通路不依赖音源脚本，所以恒在候选里） */
function loadPlaySource() {
	try {
		var raw = localStorage.getItem(PLAY_SOURCE_KEY);
		var key = String(raw == null ? '' : raw).trim();
		return key;
	} catch (e) { return ''; }
}

export default class Sources extends Component {

	state = {
		records: [],       // [{id, script, info, sources, enabled, status, lastError}]
		log: [],           // 导入日志：一行一条 {time, text}
		onlineUrl: '',
		importing: false,
		playSong: '',
		playSource: KUWO_SOURCE,
		playQuality: '',
		playBusy: false,
		playError: '',     // 红字（取链失败/需代流）
		// UI-5 酷我在线搜索播放（G2b）：搜索词/结果/翻页/红字都只在组件 state 内存里，
		// 关键词与结果列表一律不写 localStorage（spec §三末行；平台选择属用户偏好，可持久化）
		kuwoPn: 1,
		kuwoTotal: null,
		kuwoItems: [],
		kuwoBusy: false,
		kuwoPlayBusy: '',  // 正在取链播放的 rid
		kuwoError: '',
		kuwoFiltered: 0,   // P2：本次搜索被过滤掉的付费/VIP 条数（结果卡显示「已过滤 N 首付费/VIP」）
		// 检索类型（2026-12-30：老搜索接口 ft=music|artist|album|playlist 全 200）
		searchType: 'music',
		// P3：搜索来源（内置酷我 / 酷狗 / 网易云，下拉可选；点歌来源是导入源平台时默认跟随）
		searchSource: 'kuwo',
		// 收藏（服务端共享）：favStore 通知时刷新，用于搜索结果行的 ★ 已收藏状态
		favorites: [],
		// 收藏夹（v2 多自定义夹）：当前夹、行内 ★ 菜单与批量多选
		favFolders: [],
		favFolder: 'default',
		favMenuRow: '',
		favNewFolder: '',
		selectedRows: {},
		downloadBusy: {},
		downloadStatus: ''
	}

	constructor(props, context) {
		super(props, context);

		this.hosts = {};   // id -> LxHost（按记录脚本实例化）

		this.onOnlineUrlInput = this.onOnlineUrlInput.bind(this);
		this.importOnline = this.importOnline.bind(this);
		this.onFilePicked = this.onFilePicked.bind(this);
		this.onPlaySongInput = this.onPlaySongInput.bind(this);
		this.onPlaySourceSelect = this.onPlaySourceSelect.bind(this);
		this.onPlayQualitySelect = this.onPlayQualitySelect.bind(this);
		this.playOnline = this.playOnline.bind(this);
		this.toggleEnabled = this.toggleEnabled.bind(this);
		this.removeRecord = this.removeRecord.bind(this);
		this.testRecord = this.testRecord.bind(this);
		this.toggleRelay = this.toggleRelay.bind(this);
		this.setHomepage = this.setHomepage.bind(this);
		this.setHeadersJson = this.setHeadersJson.bind(this);
		this.pickFile = this.pickFile.bind(this);

		// UI-5 酷我在线搜索播放（G2b）：搜索 / 下一页 / 点歌 / 取词，三类请求全部经代流
		this.kuwoHeadersB64 = this.kuwoHeadersB64.bind(this);
		this.kuwoFetchJson = this.kuwoFetchJson.bind(this);
		this.kuwoSearch = this.kuwoSearch.bind(this);
		this.kuwoNextPage = this.kuwoNextPage.bind(this);
		this.kuwoPlayItem = this.kuwoPlayItem.bind(this);
		this.kuwoFetchLyric = this.kuwoFetchLyric.bind(this);
		this.renderKuwo = this.renderKuwo.bind(this);

		// UI-4 取词：发起处在本文件（宿主实例 hosts 只在这里可用），结果经事件交回播放视图
		// 2026-12-30：保留订阅句柄，componentWillUnmount 里退订。
		// 之前这里没存句柄也没退订 ⇒ 每进出一次设置页就多一个已卸载的 Sources 还在收事件，
		// favPlay 被 N+1 个实例重复处理（实测点一次加入队列入 5 条）。
		this._eventSub = {
			subscriber: this,
			event: ["lyricRequest", "ui6Search", "lxPlaySource", "lxSources", "favPlay", "favDownload"]
		};
		props.events.subscribe(this._eventSub);
		this.receive = this.receive.bind(this);
		this.requestLyric = this.requestLyric.bind(this);
		this.onLyricRequest = this.onLyricRequest.bind(this);
		// 2026-12-30：检索类型页签与点歌来源真实取链（追加在既有绑定之后，前 13 条顺序不动）
		this.onSearchType = this.onSearchType.bind(this);
		this.playItemBySource = this.playItemBySource.bind(this);
		this.playFromPlatform = this.playFromPlatform.bind(this);
		this.searchSongFor = this.searchSongFor.bind(this);
		// P2/P3：实体（歌手/专辑/歌单）可播 + 多平台搜索来源（仍追加在既有绑定之后）
		this.onSearchSourceSelect = this.onSearchSourceSelect.bind(this);
		this.fetchEntitySongs = this.fetchEntitySongs.bind(this);
		this.playEntity = this.playEntity.bind(this);
		// Step 3：收藏 / 下载（追加在既有绑定之后，前 13 条顺序不动）
		this.toggleFavoriteItem = this.toggleFavoriteItem.bind(this);
		this.onFavStore = this.onFavStore.bind(this);
		this.downloadItem = this.downloadItem.bind(this);
		this.resolvePlayUrl = this.resolvePlayUrl.bind(this);
		this.playFavorite = this.playFavorite.bind(this);
		this.searchAndPlayFavorite = this.searchAndPlayFavorite.bind(this);
		// 收藏夹 v2（多夹/批量）：追加在既有绑定之后，前 13 条顺序不动
		this.onFavFolders = this.onFavFolders.bind(this);
		this.openFavMenu = this.openFavMenu.bind(this);
		this.onFavFolderSelect = this.onFavFolderSelect.bind(this);
		this.onFavNewFolderInput = this.onFavNewFolderInput.bind(this);
		this.addItemToFolder = this.addItemToFolder.bind(this);
		this.createFolderAndAdd = this.createFolderAndAdd.bind(this);
		this.toggleRowSelect = this.toggleRowSelect.bind(this);
		this.favoriteSelected = this.favoriteSelected.bind(this);
		this.favoriteEntity = this.favoriteEntity.bind(this);
		this.refetchMintedUrl = this.refetchMintedUrl.bind(this);

		this.hydrate();
		this.favUnsub = subscribeFavorites(this.onFavStore);
		this.favFoldersUnsub = subscribeFolders(this.onFavFolders);
		loadFavorites();
		this.setState({favorites: getFavorites(), favFolders: getFolders()});
	}

	componentWillUnmount() {
		if (this.favUnsub) { this.favUnsub(); this.favUnsub = null; }
		if (this.favFoldersUnsub) { this.favFoldersUnsub(); this.favFoldersUnsub = null; }
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	onFavStore(list) {
		this.setState({favorites: list || []});
	}

	toggleFavoriteItem(item) {
		var self = this;
		if (!item) return;
		var wasFav = isFavorite(item);
		toggleFavorite(item).then(function (ok) {
			if (!ok) {
				self.setState({kuwoError: t('fav.failed')});
				return;
			}
			self.logLine(t(wasFav ? 'fav.logRemoved' : 'fav.logAdded', {name: String(item.name || item.title || '')}));
		});
	}

	/* ---------------- 收藏夹 v2（多自定义夹 / 行内选夹 / 批量收藏） ---------------- */

	onFavFolders(list) {
		var fs = (list instanceof Array) ? list : [];
		var cur = String(this.state.favFolder || 'default');
		var found = false;
		for (var i = 0; i < fs.length; i++) {
			if (fs[i] && String(fs[i].id) === cur) { found = true; break; }
		}
		this.setState({favFolders: fs, favFolder: found ? cur : 'default'});
	}

	folderNameOf(id) {
		var list = this.state.favFolders || [];
		for (var i = 0; i < list.length; i++) {
			if (list[i] && String(list[i].id) === String(id)) return String(list[i].name || '');
		}
		return t('fav.folders');
	}

	openFavMenu(key) {
		this.setState({favMenuRow: this.state.favMenuRow === key ? '' : key, favNewFolder: ''});
	}

	onFavFolderSelect(e) {
		this.setState({favFolder: String((e && e.target && e.target.value) || 'default'), favMenuRow: '', selectedRows: {}});
	}

	onFavNewFolderInput(e) {
		this.setState({favNewFolder: String((e && e.target && e.target.value) || '')});
	}

	addItemToFolder(item, folderId) {
		var self = this;
		if (!item) return;
		var folder = String(folderId || this.state.favFolder || 'default');
		this.setState({favMenuRow: ''});
		addFavorites([item], folder).then(function (ok) {
			if (!ok) { self.setState({kuwoError: t('fav.failed')}); return; }
			self.setState({favFolder: folder});
			self.logLine(t('fav.logAdded', {name: String(item.name || item.title || '')}));
		});
	}

	createFolderAndAdd(item) {
		var self = this;
		var name = String(this.state.favNewFolder || '').trim();
		if (name === '') return;
		createFolder(name).then(function (folder) {
			if (!folder || !folder.id) { self.setState({kuwoError: t('fav.failed')}); return; }
			self.setState({favNewFolder: ''});
			self.addItemToFolder(item, folder.id);
		});
	}

	toggleRowSelect(key) {
		var next = {};
		var cur = this.state.selectedRows || {};
		var keys = Object.keys(cur);
		for (var i = 0; i < keys.length; i++) next[keys[i]] = true;
		if (next[key]) delete next[key]; else next[key] = true;
		this.setState({selectedRows: next});
	}

	selectedCount() {
		return Object.keys(this.state.selectedRows || {}).length;
	}

	favoriteSelected() {
		var self = this;
		var items = this.state.kuwoItems || [];
		var sel = this.state.selectedRows || {};
		var picked = [];
		for (var i = 0; i < items.length; i++) {
			if (sel[rowKeyOf(items[i], i)]) picked.push(items[i]);
		}
		if (picked.length === 0) return;
		var folder = String(this.state.favFolder || 'default');
		addFavorites(picked, folder).then(function (ok) {
			if (!ok) { self.setState({kuwoError: t('fav.failed')}); return; }
			self.setState({selectedRows: {}, favMenuRow: ''});
			self.logLine(t('fav.batchOk', {count: picked.length}));
		});
	}

	/* 实体行〔收藏全部〕：取全量曲目（分页）→ 批量加入当前收藏夹；失败/已过滤数量提示 */
	favoriteEntity(item, kind) {
		var self = this;
		if (!item) return;
		var folder = String(this.state.favFolder || 'default');
		var busyKey = 'entityfav:' + (item.id == null ? '' : item.id);
		this.setState({kuwoPlayBusy: busyKey, kuwoError: ''});
		this.fetchEntitySongs(item, kind).then(function (res) {
			var songs = (res && res.items) || [];
			if (songs.length === 0) {
				var emptyText = t('kuwo.entityEmpty');
				self.setState({kuwoPlayBusy: '', kuwoError: emptyText});
				self.logLine(emptyText);
				return;
			}
			return addFavorites(songs, folder).then(function (ok) {
				if (!ok) {
					self.setState({kuwoPlayBusy: '', kuwoError: t('fav.failed')});
					return;
				}
				self.setState({kuwoPlayBusy: '', kuwoError: ''});
				self.logLine(t('fav.addAllOk', {count: songs.length, folder: self.folderNameOf(folder)}));
				if (res && res.paidCount > 0) self.logLine(t('fav.addAllSkipped', {count: res.paidCount}));
			});
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			var failText = t('fav.addAllFailed', {error: msg});
			self.setState({kuwoPlayBusy: '', kuwoError: failText});
			self.logLine(failText);
		});
	}

	/* ---------------- UI-4 取词（spec/ui4.md §一.3，发起处 = 本文件的取链成功处） ----------------
	 *
	 * lx 规范只有三个动作：musicUrl / lyric / pic；本批用 lyric。请求形状（info 原样透传给脚本，
	 * 字段名是本批自定、逐字写进 work/ui1/RESULT-ui4.md）：
	 *   {type: null, musicInfo: {name, song, singer, source, duration, hash, strid, tmid, url, target}}
	 *     name/song = 标题；singer = 艺术家；source = 平台键；duration = 秒；
	 *     hash/strid/tmid = 本批没有上游条目 ID，一律空串；url = 交给点歌链路的播放地址；target = 取到的直链。
	 * 返回值必须过现成宿主校验（lxhost.js:107-112 与常量 63-65：主歌词 string <= 51200、
	 * tlyric/rlyric < 5120、lxlyric < 8192，不合格子项置 null；主项不合格判失败），
	 * 校验不过 ⇒ 事件里带 error ⇒ 播放视图走降级形态。
	 *
	 * 逐字事实（写进结论，不放宽宿主）：宿主白名单里只有 local 源允许声明 lyric 动作
	 * （lxhost.js:47-55），在线平台键（kw/kg/tx/wy/mg/xm）在现成宿主下必然被拒
	 * 「action not declared」⇒ 这里把原因经事件写明，界面显示降级，不静默。
	 */
	requestLyric(record, sourceKey, quality, songInfo) {
		var self = this;
		var info = songInfo || {};
		var url = String(info.url || '');

		function publish(payload) {
			if (self.props.events) self.props.events.publish({event: 'lyricResult', data: payload});
		}

		// spec §一.3 末句：本地条目不发取词请求
		if (sourceKey === 'local') {
			publish({url: url, source: sourceKey, local: true});
			return;
		}

		var src = (record && record.sources) ? record.sources[sourceKey] : null;
		if (!src || !(src.actions instanceof Array) || src.actions.indexOf('lyric') < 0) {
			publish({url: url, source: sourceKey, error: t('lyric.actionUnsupported')});
			return;
		}

		this.hostRequest(record, 'lyric', sourceKey, {
			type: null,
			musicInfo: {
				name: String(info.name || ''),
				song: String(info.song || ''),
				singer: String(info.singer || ''),
				source: sourceKey,
				duration: Number(info.duration || 0),
				hash: String(info.hash || ''),
				strid: String(info.strid || ''),
				tmid: String(info.tmid || ''),
				url: String(info.url || ''),
				target: String(info.target || '')
			}
		}).then(function (r) {
			var d = (r && r.data) ? r.data : {};
			publish({
				url: url, source: sourceKey, quality: quality,
				lyric: d.lyric, tlyric: d.tlyric, rlyric: d.rlyric, lxlyric: d.lxlyric
			});
		}, function (err) {
			publish({url: url, source: sourceKey, error: err && err.message ? err.message : String(err)});
		});
	}

	/** 播放视图的「搜词」按钮：把当前歌名/艺术家填进在线搜索输入框，再向声明了 lyric 的源要词 */
	onLyricRequest(d) {
		var self = this;
		if (!d) return;
		var song = String(d.song || '').trim();
		var singer = String(d.singer || '').trim();
		var text = [song, singer].filter(function (v) { return v !== ''; }).join(' ');
		this.setState({playSong: text});

		var picked = null;
		var key = '';
		function pick(wantKey) {
			self.usableRecords().forEach(function (rec) {
				if (picked) return;
				var s = rec.sources[wantKey];
				if (!s || s.actions.indexOf('lyric') < 0) return;
				picked = rec;
				key = wantKey;
			});
		}
		if (this.state.playSource) pick(this.state.playSource);
		if (!picked) {
			this.usableRecords().forEach(function (rec) {
				if (picked) return;
				Object.keys(rec.sources).forEach(function (k) {
					if (picked) return;
					if (rec.sources[k].actions.indexOf('lyric') >= 0) { picked = rec; key = k; }
				});
			});
		}

		var url = String(d.url || '');
		if (!picked) {
			this.logLine(t('lyric.noSource'));
			if (this.props.events) this.props.events.publish({
				event: 'lyricResult', data: {url: url, source: key, error: t('lyric.noSource')}
			});
			return;
		}
		this.logLine(t('lyric.requested', {source: key, song: text}));
		this.requestLyric(picked, key, null, {
			name: song, song: song, singer: singer,
			duration: Number(d.duration || 0), url: url
		});
	}

	receive(event) {
		if (event && event.event === 'lyricRequest') this.onLyricRequest(event.data);
		// 2026-12-30：顶栏搜索框发 ui6Search（player.js:306），原来没有任何订阅者 ⇒ 顶栏搜索是死的。
		// 这里接上：把词写进搜索框，等 state 落地后走现成的 kuwoSearch(1)。
		// 方案E：主区(results)与设置(manage)两个实例都订阅了事件；搜索只由主区实例执行一次，manage 忽略。
		if (event && event.event === 'ui6Search' && (!this.props || this.props.section !== 'manage')) {
			var text = String((event.data && event.data.text) || '').trim();
			if (text === '') return;
			var self = this;
			this.setState({playSong: text}, function () { self.kuwoSearch(1); });
		}
		// 方案C后续（2026-12-30）：设置页与主区各有一个 Sources 实例，状态要互通：
		//  - lxPlaySource：一边下拉改了「点歌来源」，另一边立刻跟着改（否则点播仍按旧值走内置酷我）
		//  - lxSources：一边导入/删除/启停/取链配置改了，另一边重读 localStorage 并初始化新增的源
		if (event && event.event === 'lxPlaySource') {
			var d = event.data || {};
			if (d.from !== this) {
				var nextSrc = String(d.source || '');
				this.setState({
					playSource: nextSrc, playQuality: String(d.quality || ''),
					searchSource: searchSourceForPlaySource(nextSrc), kuwoItems: [], kuwoTotal: null, kuwoError: '', kuwoFiltered: 0
				});
			}
		}
		if (event && event.event === 'lxSources') {
			var ds = event.data || {};
			if (ds.from !== this) this.syncFromStorage();
		}
		// 收藏夹的播放/下载只让常驻的主区实例（section='results'）处理，避免双实例各做一遍
		if (this.props && this.props.section === 'results') {
			if (event && event.event === 'favPlay') {
				var fp = event.data || {};
				this.playFavorite(fp.item, !!fp.enqueue);
			}
			if (event && event.event === 'favDownload') {
				var fd = event.data || {};
				this.downloadItem(fd.item);
			}
			// S3b（2027-01-02）：队列行链过期的重取也只在常驻主区实例跑（同一规则）
			if (event && event.event === 'mintRefetch') {
				this.refetchMintedUrl(event.data);
			}
		}
	}

	/** 另一个 Sources 实例改了源列表：重读本地存储，只给本地还没有宿主的记录补 initRecord（不重复初始化已有源） */
	syncFromStorage() {
		var self = this;
		var records = loadRecords();
		var ui = loadUi();
		if (records.length === 0) return;
		records.forEach(function (rec) {
			var entry = null;
			ui.forEach(function (e) { if (e.id === rec.id) entry = e; });
			rec.enabled = entry ? entry.enabled !== false : true;
			if (entry) rec.relay = entry.relay !== false;
			self.normalizeRelayFields(rec);
		});
		this.setState({records: records});
		records.forEach(function (rec) {
			if (!self.hosts[rec.id]) self.initRecord(rec);
		});
	}


	/* ---------------- UI-5 酷我在线搜索播放（G2b） ----------------
	 *
	 * 接口事实逐字来自 2026-12-29/30 实测取证（kw_probe_20261230/README.md，原始响应在 raw/）；
	 * URL 构造与响应解析全在 kw.js，本处只做四件事：经代流发请求、渲染结果、交现成点歌链路、
	 * 把歌词交给 UI-4 面板（内存，不落盘）。
	 *
	 * 为什么三类请求一律经代流（spec §一.4）：wapi 的 Access-Control-Allow-Origin 只放
	 * https://www.kuwo.cn ⇒ 浏览器直连必被 CORS 挡。包装形状逐字：
	 *   `<代流基址>?u=<encodeURIComponent(目标)>&h=<base64(JSON 头)>`
	 * 头固定 {"Referer":"https://www.kuwo.cn/","User-Agent":"<G3 那个固定 UA>"}（kw.js 常量）；
	 * 基址沿用设置页现成「代流基址」（relayBase()，键 lxRelayBase），不把 IP 写死。
	 *
	 * 未取证 ⇒ 本批的实现选择（逐条写进 work/ui1/RESULT-ui5.md §六）：
	 *   rn 固定 20 且「下一页」无上限保护；直链即时取用不缓存（时效上界未取证）；
	 *   付费/下线判定只认取链接口的 code 与 msg（pay/isListenFee/payInfo 语义未取证）；
	 *   只做酷我一家。
	 */

	/** 检索类型页签：切换即以当前关键词重搜，页码回 1（旧接口 ft 类型） */
	onSearchType(type) {
		var self = this;
		var next = normalizeSearchTypeValue(type);
		if (next === this.state.searchType) return;
		this.setState({searchType: next, kuwoPn: 1, kuwoItems: [], kuwoTotal: null, kuwoError: '', kuwoFiltered: 0, selectedRows: {}, favMenuRow: ''}, function () {
			if (String(self.state.playSong || '').trim() !== '') self.kuwoSearch(1);
		});
	}

	/** P3：切换搜索来源（内置酷我/酷狗/网易云）；三家都支持 4 类检索，保留当前检索类型 */
	onSearchSourceSelect(e) {
		var self = this;
		var next = String((e && e.target && e.target.value) || 'kuwo');
		if (SEARCH_SOURCES.indexOf(next) < 0) next = 'kuwo';
		var keepType = searchTypeSupported(next) ? normalizeSearchTypeValue(this.state.searchType) : 'music';
		this.setState({
			searchSource: next, searchType: keepType,
			kuwoPn: 1, kuwoItems: [], kuwoTotal: null, kuwoError: '', kuwoFiltered: 0,
			selectedRows: {}, favMenuRow: ''
		}, function () {
			if (String(self.state.playSong || '').trim() !== '') self.kuwoSearch(1);
		});
	}

	/** 按行内「搜单曲」按钮：把名字填进搜索框并切回单曲类型重搜 */
	searchSongFor(name) {
		var self = this;
		var keyword = String(name || '').trim();
		if (keyword === '') return;
		this.setState({playSong: keyword, searchType: 'music', kuwoPn: 1, kuwoFiltered: 0}, function () {
			self.kuwoSearch(1);
		});
	}

	/** P2：实体（歌手/专辑/歌单）歌曲列表 → 统一形状可播条目；按 item.source 支持 kuwo / kg / wy */
	fetchEntitySongs(item, type) {
		var self = this;
		var src = SEARCH_SOURCES.indexOf(String((item && item.source) || '')) >= 0
			? String(item.source) : KUWO_SOURCE;
		var kgHeadersB64 = b64Json(JSON.parse(kugouHeadersJson()));
		var wyHeadersB64 = b64Json(JSON.parse(neteaseHeadersJson()));
		function headersFor(source) {
			if (source === 'kg') return kgHeadersB64;
			if (source === 'wy') return wyHeadersB64;
			return undefined;
		}
		function tag(list, paid, source) {
			return {
				items: (list || []).map(function (it) { if (!it.source) it.source = source; return it; }),
				paidCount: paid || 0
			};
		}
		/* JSON 平台响应：kuwoFetchText 返回文本，解析器吃对象（kuwo 旧接口吃伪 JSON 文本）。 */
		function jsonTextParser(parser) {
			return function (text) {
				var jsonObj = null;
				try { jsonObj = JSON.parse(text); } catch (e) { jsonObj = null; }
				if (!jsonObj) {
					return {ok: false, total: null, items: [], empty: true, error: t('kuwo.notJson', {text: String(text).substring(0, 60)}), paidCount: 0};
				}
				return parser(jsonObj);
			};
		}
		/* Fetch pages until the server total (or a short/empty page) is reached; cap at
		 * MAX_ENTITY_SONGS / MAX_ENTITY_PAGES (2026-12-31: entity lists are paged). */
		function fetchPaged(makeUrl, parse, pageSize, cap, source) {
			var items = [];
			var paid = 0;
			var page = 1;
			var total = null;
			var hdr = headersFor(source);
			function step() {
				return self.kuwoFetchText(makeUrl(page), hdr).then(function (text) {
					var parsed = parse(text);
					if (!parsed.ok) {
						/* Later-page failure: keep the pages already collected. */
						if (page > 1) return {items: items, paidCount: paid, total: total};
						throw new Error(parsed.error);
					}
					if (page === 1) total = parsed.total;
					var rawInPage = parsed.items.length + (parsed.paidCount || 0);
					items = items.concat(parsed.items);
					paid += parsed.paidCount || 0;
					var collectedRaw = items.length + paid;
					if (!entityShouldFetchNextPage(rawInPage, pageSize, total, collectedRaw, items.length, cap) ||
						page >= MAX_ENTITY_PAGES) {
						return {items: items, paidCount: paid, total: total};
					}
					page++;
					return step();
				});
			}
			return step();
		}
		function fallbackByKeyword(keyword, source) {
			if (source === 'kg') {
				return fetchPaged(function (page) { return kugouSearchTargetUrl(keyword, page, SEARCH_RN, 'music'); },
					jsonTextParser(function (json) { return parseKugouSearchResponse(json, 'music'); }),
					SEARCH_RN, SEARCH_RN, 'kg')
					.then(function (res) { return tag(res.items, res.paidCount, 'kg'); });
			}
			if (source === 'wy') {
				return fetchPaged(function (page) {
					return neteaseSearchTargetUrl(keyword, (page - 1) * SEARCH_RN, SEARCH_RN, 'music');
				}, jsonTextParser(function (json) { return parseNeteaseSearchResponse(json, 'music'); }),
					SEARCH_RN, SEARCH_RN, 'wy')
					.then(function (res) { return tag(res.items, res.paidCount, 'wy'); });
			}
			return self.kuwoFetchText(searchOldTargetUrl(keyword, 1, SEARCH_RN, 'music')).then(function (text) {
				var parsed = parseOldSearchResponse(text, 'music');
				if (!parsed.ok) throw new Error(parsed.error);
				return tag(parsed.items, parsed.paidCount, KUWO_SOURCE);
			});
		}
		var id = Number(item && item.id);
		var keyword = String((item && item.name) || '').trim();
		var artist = String((item && item.artist) || '').trim();

		if (src === 'kg') {
			var kgFallback = function () { return fallbackByKeyword(keyword, 'kg'); };
			if (type === 'artist' && id > 0) {
				return fetchPaged(function (page) { return kugouSingerSongsTargetUrl(id, page, 50); },
					jsonTextParser(parseKugouEntitySongsResponse), 50, MAX_ENTITY_SONGS, 'kg')
					.then(function (res) {
						var tagged = tag(res.items, res.paidCount, 'kg');
						if (tagged.items.length > 0) return tagged;
						return kgFallback();
					}, kgFallback);
			}
			if (type === 'album' && id > 0) {
				return fetchPaged(function (page) { return kugouAlbumSongsTargetUrl(id, page, 50); },
					jsonTextParser(parseKugouEntitySongsResponse), 50, MAX_ENTITY_SONGS, 'kg')
					.then(function (res) {
						var tagged = tag(res.items, res.paidCount, 'kg');
						if (tagged.items.length > 0) return tagged;
						return kgFallback();
					}, kgFallback);
			}
			if (type === 'playlist' && id > 0) {
				return fetchPaged(function (page) { return kugouPlaylistSongsTargetUrl(id, page, 50); },
					jsonTextParser(parseKugouEntitySongsResponse), 50, MAX_ENTITY_SONGS, 'kg')
					.then(function (res) {
						var tagged = tag(res.items, res.paidCount, 'kg');
						tagged.total = res.total;
						if (tagged.items.length > 0) return tagged;
						return kgFallback();
					}, kgFallback);
			}
			return kgFallback();
		}

		if (src === 'wy') {
			if (type === 'playlist' && id > 0) {
				return fetchPaged(function () { return neteasePlaylistDetailTargetUrl(id); },
					jsonTextParser(parseNeteasePlaylistSongsResponse), 1000000, MAX_ENTITY_SONGS, 'wy')
					.then(function (res) {
						var tagged = tag(res.items, res.paidCount, 'wy');
						tagged.total = res.total;
						if (tagged.items.length > 0) return tagged;
						return fallbackByKeyword(keyword, 'wy');
					}, function () { return fallbackByKeyword(keyword, 'wy'); });
			}
			if (type === 'album') {
				var albumKeyword = (keyword + ' ' + artist).trim();
				return fallbackByKeyword(albumKeyword !== '' ? albumKeyword : keyword, 'wy').then(function (r1) {
					if (r1.items.length > 0 || artist === '') return r1;
					return fallbackByKeyword(keyword, 'wy').then(function (r2) {
						return (r2.items.length > 0) ? r2 : r1;
					});
				});
			}
			/* 网易云歌手歌曲接口实测为空 ⇒ 按歌手名搜单曲 */
			return fallbackByKeyword(keyword, 'wy');
		}

		if (type === 'artist') {
			if (id > 0) {
				return fetchPaged(function (page) { return artistSongsTargetUrl(id, page, SEARCH_RN); },
					function (text) { return parseOldSearchResponse(text, 'music'); }, SEARCH_RN, MAX_ENTITY_SONGS, KUWO_SOURCE)
					.then(function (res) {
						var tagged = tag(res.items, res.paidCount, KUWO_SOURCE);
						if (tagged.items.length > 0 || tagged.paidCount > 0) return tagged;
						return fallbackByKeyword(keyword, 'kuwo');
					}, function () { return fallbackByKeyword(keyword, 'kuwo'); });
			}
			return fallbackByKeyword(keyword, 'kuwo');
		}
		if (type === 'album') {
			if (id > 0) {
				return fetchPaged(function (page) { return albumSongsTargetUrl(id, page, 50); },
					parseAlbumSongsResponse, 50, MAX_ENTITY_SONGS, KUWO_SOURCE)
					.then(function (res) {
						var tagged = tag(res.items, res.paidCount, KUWO_SOURCE);
						// 2026-12-30：专辑整张都是付费/VIP（实测《光辉岁月 (Best Collection…)》过滤 22 首后为空）
						// ⇒ 不能直接报「这一项没有可播放的曲目」，改用专辑名搜单曲兜底；
						// 专辑名常带括号后缀（「光辉岁月 (Best Collection of Beyond 1983-1991)」），
						// 全名搜不到时再去掉括号后缀用主标题再搜一次（实测主标题「光辉岁月」能搜到）。
						if (tagged.items.length > 0) return tagged;
						return fallbackByKeyword(keyword, 'kuwo').then(function (r1) {
							if (r1.items.length > 0) return r1;
							var shortName = keyword.replace(/\s*[\(（\[【].*$/, '').trim();
							if (shortName !== '' && shortName !== keyword) {
								return fallbackByKeyword(shortName, 'kuwo').then(function (r2) {
									return (r2.items.length > 0) ? r2 : r1;
								});
							}
							return r1;
						});
					}, function () { return fallbackByKeyword(keyword, 'kuwo'); });
			}
			return fallbackByKeyword(keyword, 'kuwo');
		}
		/* playlist：nplserver 接口实测 PARAM_ERROR ⇒ 解析失败/空列表都按歌单名搜单曲兜底 */
		if (id > 0) {
			return fetchPaged(function (page) { return playlistSongsTargetUrl(id, page, 50); },
				parsePlaylistSongsResponse, 50, MAX_ENTITY_SONGS, KUWO_SOURCE)
				.then(function (res) {
					var tagged = tag(res.items, res.paidCount, KUWO_SOURCE);
					tagged.total = res.total;
					if (tagged.items.length > 0 || tagged.paidCount > 0) return tagged;
					return fallbackByKeyword(keyword, 'kuwo');
				}, function () { return fallbackByKeyword(keyword, 'kuwo'); });
		}
		return fallbackByKeyword(keyword, 'kuwo');
	}

	/** P2：实体行〔播放｜加入队列〕：查歌曲列表 → 过滤付费/VIP → 走现有点播/入队链路（遵循点歌来源） */
	playEntity(item, type, enqueueOnly) {
		var self = this;
		if (!item) return;
		var busyKey = 'entity:' + (item.id == null ? '' : item.id);
		this.setState({kuwoPlayBusy: busyKey, kuwoError: ''});
		this.fetchEntitySongs(item, type).then(function (res) {
			var songs = (res && res.items) || [];
			self.setState({kuwoFiltered: (res && res.paidCount) || 0});
			if (songs.length === 0) {
				var emptyText = t('kuwo.entityEmpty');
				self.setState({kuwoPlayBusy: '', kuwoError: emptyText});
				self.logLine(emptyText);
				return;
			}
			/* 取到的条数少于歌单声明的总数 ⇒ 明说（2026-12-31：网易云老接口不带 limit 时
			 * 只回 10 首且总数也报 10，用户看到"50 首的歌单只进了 10 条"却没有一行提示）。 */
			var totalKnown = Number(res && res.total);
			if (isFinite(totalKnown) && totalKnown > songs.length) {
				self.logLine(t('sources.entityPartial', {got: songs.length, total: totalKnown}));
			}
			if (enqueueOnly) {
				/* 2026-12-31: enqueue ALL resolved songs (the old code cut at
				 * Math.min(songs.length, 10) and fired one playerEnqueue ADD per
				 * track -> 50 tracks became 10 and 50 POSTs). One batch POST
				 * /api/queue/cache action=add now. */
				return self.enqueueEntitySongs(item, songs);
			}
			self.setState({kuwoPlayBusy: ''});
			self.playItemBySource(songs[0], false);
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			var failText = t('kuwo.entityFailed', {error: msg});
			self.setState({kuwoPlayBusy: '', kuwoError: failText});
			self.logLine(failText);
		});
	}

	/** Resolve one entity song to a /api/queue/cache track (per-platform play url). */
	resolveEntityTrack(song) {
		var self = this;
		var item = song || {};
		var itemSrc = String(item.source || '');
		var key = (itemSrc !== '' && itemSrc !== KUWO_SOURCE && SEARCH_SOURCES.indexOf(itemSrc) >= 0)
			? itemSrc : String(this.state.playSource || '');
		if (key === '' || key === KUWO_SOURCE) {
			if (!(Number(item.rid) > 0)) return Promise.reject(new Error(t('kw.noPlayableId')));
			return this.kuwoFetchJson(playUrlTargetUrl(item.rid)).then(function (json) {
				var link = parsePlayUrlResponse(json);
				if (!link.ok) throw new Error(link.msg !== '' ? link.msg : link.error);
				var playUrl = relayTargetUrl(link.url, KUWO_HOMEPAGE, kuwoHeadersJson());
				if (self.props.events) self.props.events.publish({
					event: 'lxOnlineMeta', data: {url: playUrl, target: link.url, source: KUWO_SOURCE, quality: ''}
				});
				var kuwoRow = entityTrack(item, playUrl, KUWO_SOURCE);
				/* S3b：整批入队（歌手/专辑/歌单）也逐条记账，链参数用这条的 rid */
				mintWrite({
					title: kuwoRow.title, artist: kuwoRow.artist, duration: kuwoRow.duration,
					provider: PROVIDER_KUWO, mid: String(item.rid), key: KUWO_SOURCE
				});
				return kuwoRow;
			});
		}
		var record = null;
		this.usableRecords().forEach(function (rec) {
			if (record) return;
			var s = rec.sources ? rec.sources[key] : null;
			if (!s || !(s.actions instanceof Array) || s.actions.indexOf('musicUrl') < 0) return;
			record = rec;
		});
		if (!record) return Promise.reject(new Error(t('sources.noUsableSource')));
		var quality = this.state.playQuality || '';
		if (quality === '') {
			var qs = record.sources[key].qualitys || [];
			quality = qs.length ? qs[0] : '';
		}
		return this.hostRequest(record, 'musicUrl', key, {
			type: quality,
			musicInfo: {
				name: item.name, singer: item.artist, artist: item.artist,
				title: item.name, album: item.album,
				duration: item.duration, source: key,
				hash: key === 'kg' ? String(item.uid || item.musicrid || '') : '',
				id: String(item.uid || item.musicrid || ''),
				songmid: key === 'wy' ? String(item.uid || item.musicrid || '') : ''
			}
		}).then(function (r) {
			var target = String((r && r.data && r.data.url) || '');
			if (target === '') throw new Error(t('sources.noUsableSource'));
			var viaRelay = record.relay !== false;
			var playUrl = viaRelay ? relayTargetUrl(target, record.homepage, record.headersJson) : target;
			if (self.props.events) self.props.events.publish({
				event: 'lxOnlineMeta', data: {url: playUrl, target: target, source: key, quality: quality}
			});
			var recRow = entityTrack(item, playUrl, key);
			/* S3b：导入源整批入队的记账（记录 id + 平台键 + 该条目的 id/hash/songmid） */
			mintWrite({
				title: recRow.title, artist: recRow.artist, duration: recRow.duration,
				provider: PROVIDER_RECORD,
				mid: String(item.uid || item.musicrid || ''),
				key: key, recordId: String(record.id), quality: quality
			});
			return recRow;
		});
	}

	/** Enqueue a whole entity: resolve every track, skip failures, ONE batch POST. */
	enqueueEntitySongs(item, songs) {
		var self = this;
		return resolveEntityTracks(songs, function (song) {
			return self.resolveEntityTrack(song);
		}).then(function (res) {
			var tracks = (res && res.tracks) || [];
			var failed = (res && res.failed) || 0;
			if (tracks.length === 0) {
				var failText = t('kuwo.entityEnqueueFailed', {name: String(item.name || ''), count: failed});
				self.setState({kuwoPlayBusy: '', kuwoError: failText});
				self.logLine(failText);
				return;
			}
			return postQueueCache('add', tracks).then(function () {
				self.setState({kuwoPlayBusy: '', kuwoError: ''});
				self.logLine(t('kuwo.entityEnqueueOk', {name: String(item.name || ''), count: tracks.length}));
				if (failed > 0) self.logLine(t('kuwo.entityEnqueueSkipped', {count: failed}));
			}, function (err) {
				var msg = err && err.message ? err.message : String(err);
				var failText = t('kuwo.entityFailed', {error: msg});
				self.setState({kuwoPlayBusy: '', kuwoError: failText});
				self.logLine(failText);
			});
		});
	}

	/** 单曲结果行的〔点播｜入队〕分派：内置酷我直连走 kuwoPlayItem，导入源平台键走真实取链 */
	playItemBySource(item, enqueueOnly) {
		if (!item) return;
		// 2026-12-30：按结果行自己的平台取链 —— 酷狗/网易搜索出来的条目 source 是 kg/wy，
		// 不能拿「点歌来源=内置酷我」去走 kuwoPlayItem（它要 rid，会报「这条结果没有可用的歌曲 ID」）。
		var itemSrc = String(item.source || '');
		var key = (itemSrc !== '' && itemSrc !== KUWO_SOURCE && SEARCH_SOURCES.indexOf(itemSrc) >= 0)
			? itemSrc : String(this.state.playSource || '');
		if (key === '' || key === KUWO_SOURCE) {
			if (!(Number(item.rid) > 0)) {
				var noId = t('kw.noPlayableId');
				this.setState({kuwoError: noId});
				this.logLine(noId);
				return;
			}
			this.kuwoPlayItem(item, enqueueOnly);
			return;
		}
		this.playFromPlatform(item, enqueueOnly, key);
	}

	/** 导入源平台取链：usableRecords 里找声明该 key 且 actions 含 musicUrl 的 record → hostRequest → relay → 入队/播放 */
	playFromPlatform(item, enqueueOnly, keyArg) {
		var self = this;
		var key = String(keyArg || this.state.playSource || '');
		if (key === '') {
			this.setState({kuwoError: t('sources.noUsableSource')});
			return;
		}
		var record = null;
		this.usableRecords().forEach(function (rec) {
			if (record) return;
			var s = rec.sources ? rec.sources[key] : null;
			if (!s || !(s.actions instanceof Array) || s.actions.indexOf('musicUrl') < 0) return;
			record = rec;
		});
		if (!record) {
			var noSrc = t('sources.noUsableSource');
			this.setState({kuwoError: noSrc});
			this.logLine(noSrc);
			return;
		}
		var quality = this.state.playQuality || '';
		if (quality === '') {
			var qs = record.sources[key].qualitys || [];
			quality = qs.length ? qs[0] : '';
		}
		this.setState({kuwoPlayBusy: String(item.uid || item.rid), kuwoError: ''});
		this.hostRequest(record, 'musicUrl', key, {
			type: quality,
			musicInfo: {
				name: item.name, singer: item.artist, artist: item.artist,
				title: item.name, album: item.album,
				duration: item.duration, source: key,
				hash: key === 'kg' ? String(item.uid || item.musicrid || '') : '',
				id: String(item.uid || item.musicrid || ''),
				songmid: key === 'wy' ? String(item.uid || item.musicrid || '') : ''
			}
		}).then(function (r) {
			var target = String((r && r.data && r.data.url) || '');
			if (target === '') {
				var emptyText = t('sources.sourcePlayFailed', {error: t('sources.noUsableSource')});
				self.setState({kuwoPlayBusy: '', kuwoError: emptyText});
				self.logLine(emptyText);
				return;
			}
			var viaRelay = record.relay !== false;
			var playUrl = viaRelay ? relayTargetUrl(target, record.homepage, record.headersJson) : target;
			var tracks = [{
				artist: item.artist || '', album: item.album || '',
				title: item.name !== '' ? item.name : item.rawName, url: playUrl, source: key,
				duration: Number(item.duration) || 0
			}];
			/* S3b：入队前记下这条的来源（导入源：脚本记录 + 平台键 + 取链用的 id） */
			mintWrite({
				title: tracks[0].title, artist: tracks[0].artist, duration: tracks[0].duration,
				provider: PROVIDER_RECORD, mid: String(item.uid || item.musicrid || ''), key: key,
				recordId: String(record.id), quality: quality
			});
			if (self.props.events) self.props.events.publish({
				event: 'lxOnlineMeta', data: {url: playUrl, target: target, source: key, quality: quality}
			});
			if (enqueueOnly) {
				if (self.props.events) self.props.events.publish({event: 'playerEnqueue', data: {action: 'ADD', tracks: tracks}});
				self.setState({kuwoPlayBusy: '', kuwoError: ''});
				self.logLine(t('kuwo.enqueueOk', {name: item.name}));
				return;
			}
			return self.postAddPlay(tracks).then(function (response) {
				self.setState({kuwoPlayBusy: ''});
				if (!response.ok) {
					var failText = t('sources.playFailed', {error: t('errors.httpFailed', {status: response.status})});
					self.setState({kuwoError: failText});
					self.logLine(failText);
					return;
				}
				var via = viaRelay ? t('sources.viaRelay') : t('sources.viaDirect');
				self.logLine(t('sources.playOk', {url: target.substring(0, 80), via: via}));
				self.requestLyric(record, key, quality, {
					name: item.name, song: item.name, singer: item.artist, duration: 0,
					url: playUrl, target: target
				});
			}).catch(function (err) {
				var msg = err && err.message ? err.message : String(err);
				var failText = t('sources.playFailed', {error: msg});
				self.setState({kuwoPlayBusy: '', kuwoError: failText});
				self.logLine(failText);
			});
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			var failText = t('sources.sourcePlayFailed', {error: msg});
			self.setState({kuwoPlayBusy: '', kuwoError: failText});
			self.logLine(failText);
		});
	}

	/**
	 * S3b（2027-01-02）：队列条目链过期后重取一条新链（事件 mintRefetch，由 queue.js 发）。
	 *
	 * 只有常驻挂载的主区实例（section='results'）执行，与 favPlay/favDownload 同一规则，
	 * 请求全部走本文件现成的取链函数（内置酷我 kuwoFetchJson + playUrlTargetUrl +
	 * parsePlayUrlResponse；导入源 hostRequest），代流地址由现成 relayTargetUrl 拼，
	 * 参数名与逐字形状与点歌链路完全一致（本方法不发 fetch，不改 fetch 调用点数）。
	 * 结果一律经事件 mintRefetchResult 回给 queue.js，由它发 MPD_API_UPDATE_URL。
	 */
	refetchMintedUrl(payload) {
		var self = this;
		var d = (payload && typeof payload === 'object') ? payload : {};
		var entry = (d.entry && typeof d.entry === 'object') ? d.entry : null;
		var sid = d.sid;
		function reply(ok, url, error) {
			if (self.props.events) self.props.events.publish({
				event: 'mintRefetchResult', data: {sid: sid, name: d.name || '', ok: ok, url: url, error: error}
			});
		}
		if (!entry) { reply(false, '', t('sources.noUsableSource')); return; }
		var mid = String(entry.mid || '');
		var key = String(entry.key || '');
		if (entry.provider === 'kuwo') {
			if (!(Number(mid) > 0)) { reply(false, '', t('kw.noPlayableId')); return; }
			this.kuwoFetchJson(playUrlTargetUrl(mid)).then(function (json) {
				var link = parsePlayUrlResponse(json);
				if (!link.ok) { reply(false, '', link.msg !== '' ? link.msg : link.error); return; }
				reply(true, relayTargetUrl(link.url, KUWO_HOMEPAGE, kuwoHeadersJson()), '');
			}, function (err) {
				reply(false, '', err && err.message ? err.message : String(err));
			});
			return;
		}
		if (entry.provider !== 'record' || mid === '') { reply(false, '', t('sources.noUsableSource')); return; }
		var recordId = String(entry.recordId || '');
		var record = null;
		this.usableRecords().forEach(function (rec) {
			if (record) return;
			if (String(rec.id) !== recordId) return;
			var s = rec.sources ? rec.sources[key] : null;
			if (!s || !(s.actions instanceof Array) || s.actions.indexOf('musicUrl') < 0) return;
			record = rec;
		});
		if (!record) { reply(false, '', t('sources.noUsableSource')); return; }
		this.hostRequest(record, 'musicUrl', key, {
			type: String(entry.quality || ''),
			musicInfo: {
				name: String(entry.title || ''), singer: String(entry.artist || ''), artist: String(entry.artist || ''),
				title: String(entry.title || ''), album: '',
				duration: Number(entry.duration) || 0, source: key,
				hash: key === 'kg' ? mid : '',
				id: mid,
				songmid: key === 'wy' ? mid : ''
			}
		}).then(function (r) {
			var target = String((r && r.data && r.data.url) || '');
			if (target === '') { reply(false, '', t('sources.noUsableSource')); return; }
			var viaRelay = record.relay !== false;
			reply(true, viaRelay ? relayTargetUrl(target, record.homepage, record.headersJson) : target, '');
		}, function (err) {
			reply(false, '', err && err.message ? err.message : String(err));
		});
	}

	/** 在线点歌：POST /api/queue/cache（先入队再后台缓存）；请求形状由 queueCacheStore 生成 */
	postAddPlay(tracks) {
		var reqs = queueCacheRequests('play', tracks);
		var chain = Promise.resolve({ok: true, status: 200});
		reqs.forEach(function (req) {
			chain = chain.then(function () {
				return fetch(req.url, req.options).then(function (response) {
					if (!response.ok) {
						throw new Error(t('errors.httpFailed', {status: response.status}));
					}
					return response;
				});
			});
		});
		return chain;
	}

	// 注入头（kw.js 常量逐字两键）→ 代流的 h（base64，走 G3 的 b64Json，中文按 UTF-8 字节上线）
	kuwoHeadersB64() {
		return b64Json({ 'Referer': KUWO_REFERER, 'User-Agent': KUWO_USER_AGENT });
	}

	/** 三类请求共用的经代流取文本：包装 -> fetch -> 文本（旧版搜索的响应是单引号伪 JSON，不能直接 JSON.parse） */
	kuwoFetchText(target, headersB64) {
		var url = relayWrappedUrl(String(target || ''), relayBase(), this.kuwoHeadersB64());
		if (headersB64) url = relayWrappedUrl(String(target || ''), relayBase(), headersB64);
		if (url === '') return Promise.reject(new Error(t('kuwo.noRelayBase')));
		return fetch(url).then(function (response) {
			if (!response.ok) throw new Error(t('errors.httpFailed', {status: response.status}));
			return response.text();
		});
	}

	/** 经代流取 JSON：取文本后 JSON.parse（body 不是 JSON ⇒ 抛可读原因）；与 kuwoFetchText 共用同一个 fetch 调用点 */
	kuwoFetchJson(target) {
		return this.kuwoFetchText(target).then(function (text) {
			try { return JSON.parse(text); }
			catch (e) { throw new Error(t('kuwo.notJson', {text: String(text).substring(0, 60)})); }
		});
	}

	/** 搜索（pn 从 1 起，rn 固定 20）；按搜索来源分派（内置酷我过滤付费/VIP / 酷狗 / 网易云）；失败一行红字 */
	kuwoSearch(pn) {
		var self = this;
		var keyword = String(this.state.playSong || '').trim();
		var page = Math.floor(Number(pn));
		if (!isFinite(page) || page < 1) page = 1;
		if (keyword === '') {
			this.setState({kuwoItems: [], kuwoTotal: null, kuwoPn: page, kuwoError: t('kuwo.needKeyword'), kuwoFiltered: 0});
			return;
		}
		var searchSrc = SEARCH_SOURCES.indexOf(this.state.searchSource) >= 0 ? this.state.searchSource : 'kuwo';
		var type = normalizeSearchTypeValue(this.state.searchType);
		this.setState({kuwoBusy: true, kuwoError: '', kuwoPn: page, kuwoFiltered: 0, selectedRows: {}, favMenuRow: ''});
		if (searchSrc === 'kg') { this.kuwoSearchKugou(keyword, page, type); return; }
		if (searchSrc === 'wy') { this.kuwoSearchNetease(keyword, page, type); return; }
		this.kuwoFetchText(searchOldTargetUrl(keyword, page, SEARCH_RN, type)).then(function (text) {
			var parsed = parseOldSearchResponse(text, type);
			if (!parsed.ok) {
				// 平台返回的 msg 原样一行显示（例：搜索接口缺 key 时的「请求失败」），不静默、不弹框
				self.setState({kuwoBusy: false, kuwoItems: [], kuwoTotal: null, kuwoError: parsed.error, kuwoFiltered: 0});
				self.logLine(t('kuwo.searchFailed', {error: parsed.error}));
				return;
			}
			var items = parsed.items.map(function (it) { it.source = KUWO_SOURCE; return it; });
			self.setState({
				kuwoBusy: false, kuwoItems: items, kuwoTotal: parsed.total,
				kuwoError: parsed.empty ? t('kuwo.empty') : '',
				kuwoFiltered: parsed.paidCount || 0
			});
			self.logLine(t('kuwo.searchOk', {
				keyword: keyword, pn: page, count: items.length,
				total: parsed.total === null ? '-' : parsed.total
			}));
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			self.setState({kuwoBusy: false, kuwoItems: [], kuwoTotal: null, kuwoError: t('kuwo.searchFailed', {error: msg}), kuwoFiltered: 0});
			self.logLine(t('kuwo.searchFailed', {error: msg}));
		});
	}

	/* P3：酷狗搜索（经同源代流 GET；4 类检索：music/artist/album/playlist） */
	kuwoSearchKugou(keyword, page, type) {
		var self = this;
		var ft = normalizeSearchTypeValue(type);
		var headersB64 = b64Json(JSON.parse(kugouHeadersJson()));
		this.kuwoFetchText(kugouSearchTargetUrl(keyword, page, SEARCH_RN, ft), headersB64).then(function (text) {
			var json = null;
			try { json = JSON.parse(text); } catch (e) { json = null; }
			if (!json) {
				var bad = t('kuwo.notJson', {text: String(text).substring(0, 60)});
				self.setState({kuwoBusy: false, kuwoItems: [], kuwoTotal: null, kuwoError: bad, kuwoFiltered: 0});
				self.logLine(t('search.failed', {error: bad}));
				return;
			}
			var parsed = parseKugouSearchResponse(json, ft);
			if (!parsed.ok) {
				self.setState({kuwoBusy: false, kuwoItems: [], kuwoTotal: null, kuwoError: parsed.error, kuwoFiltered: 0});
				self.logLine(t('search.failed', {error: parsed.error}));
				return;
			}
			self.setState({
				kuwoBusy: false, kuwoItems: parsed.items, kuwoTotal: parsed.total,
				kuwoError: parsed.empty ? t('kuwo.empty') : '', kuwoFiltered: 0
			});
			self.logLine(t('search.ok', {keyword: keyword, pn: page, count: parsed.items.length, total: parsed.total === null ? '-' : parsed.total}));
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			self.setState({kuwoBusy: false, kuwoItems: [], kuwoTotal: null, kuwoError: t('search.failed', {error: msg}), kuwoFiltered: 0});
			self.logLine(t('search.failed', {error: msg}));
		});
	}

	/* P3：网易云搜索（经同源代流 GET；4 类检索：type=1/100/10/1000，offset=(page-1)*rn） */
	kuwoSearchNetease(keyword, page, type) {
		var self = this;
		var ft = normalizeSearchTypeValue(type);
		var headersB64 = b64Json(JSON.parse(neteaseHeadersJson()));
		var offset = Math.max(0, (page - 1) * SEARCH_RN);
		this.kuwoFetchText(neteaseSearchTargetUrl(keyword, offset, SEARCH_RN, ft), headersB64).then(function (text) {
			var json = null;
			try { json = JSON.parse(text); } catch (e) { json = null; }
			if (!json) {
				var bad = t('kuwo.notJson', {text: String(text).substring(0, 60)});
				self.setState({kuwoBusy: false, kuwoItems: [], kuwoTotal: null, kuwoError: bad, kuwoFiltered: 0});
				self.logLine(t('search.failed', {error: bad}));
				return;
			}
			var parsed = parseNeteaseSearchResponse(json, ft);
			if (!parsed.ok) {
				self.setState({kuwoBusy: false, kuwoItems: [], kuwoTotal: null, kuwoError: parsed.error, kuwoFiltered: 0});
				self.logLine(t('search.failed', {error: parsed.error}));
				return;
			}
			self.setState({
				kuwoBusy: false, kuwoItems: parsed.items, kuwoTotal: parsed.total,
				kuwoError: parsed.empty ? t('kuwo.empty') : '', kuwoFiltered: 0
			});
			self.logLine(t('search.ok', {keyword: keyword, pn: page, count: parsed.items.length, total: parsed.total === null ? '-' : parsed.total}));
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			self.setState({kuwoBusy: false, kuwoItems: [], kuwoTotal: null, kuwoError: t('search.failed', {error: msg}), kuwoFiltered: 0});
			self.logLine(t('search.failed', {error: msg}));
		});
	}

	/** 下一页：pn+1、rn 不变（取证未测 pn/rn 上限 ⇒ 本批不做上限保护，写进结论 §六.1） */
	kuwoNextPage() {
		var page = Math.floor(Number(this.state.kuwoPn)) || 1;
		this.kuwoSearch(page + 1);
	}

	/** 点一条 = 点歌：取链（即时，不缓存直链）→ 代流改写 → 现成 /api/queue/add/play 形状 */
	kuwoPlayItem(item, enqueueOnly) {
		var self = this;
		if (!item || !(Number(item.rid) > 0)) {
			this.setState({kuwoError: t('kuwo.noRid')});
			return;
		}
		this.setState({kuwoPlayBusy: String(item.rid), kuwoError: ''});
		this.kuwoFetchJson(playUrlTargetUrl(item.rid)).then(function (json) {
			var link = parsePlayUrlResponse(json);
			if (!link.ok) {
				// spec §二.4：直接展示平台返回的 msg 原文（例：「该歌曲为付费内容，请下载酷我音乐客户端后付费收听」）
				var why = link.msg !== '' ? link.msg : link.error;
				var failText = t('kuwo.playFailed', {error: why, code: link.code === null ? '-' : link.code});
				self.setState({kuwoPlayBusy: '', kuwoError: failText});
				self.logLine(failText);
				return;
			}
			// G3 现成代流改写函数（签名逐字未动）：直链 + 站点主页 + 注入头 JSON → 代流地址
			var playUrl = relayTargetUrl(link.url, KUWO_HOMEPAGE, kuwoHeadersJson());
			// 在线点歌链路：统一走「先入队再缓存」（queueCacheStore -> POST /api/queue/cache），
			// 本地 source==='local' 仍由 queueCacheRequest 回退到现成 /api/queue/add/play 形状
			var tracks = [{
				artist: item.artist || '', album: item.album || '',
				title: item.name !== '' ? item.name : item.rawName, url: playUrl, source: KUWO_SOURCE,
				duration: Number(item.duration) || 0
			}];
			/* S3b：入队前记下这条的来源（内置酷我：rid 就是取链参数 mid） */
			mintWrite({
				title: tracks[0].title, artist: tracks[0].artist, duration: tracks[0].duration,
				provider: PROVIDER_KUWO, mid: String(item.rid), key: KUWO_SOURCE
			});
			if (self.props.events) self.props.events.publish({
				event: 'lxOnlineMeta', data: {url: playUrl, target: link.url, source: KUWO_SOURCE, quality: ''}
			});
			// D2（spec/ui6b.md §一 D2，每行〔播放｜加入队列〕）：只入队不播放，沿用现成事件与端点
			// （player.js:109 playerEnqueue -> enqueue('ADD') -> POST /api/queue/add/，本文件不新增 fetch 调用点）
			if (enqueueOnly) {
				if (self.props.events) self.props.events.publish({event: 'playerEnqueue', data: {action: 'ADD', tracks: tracks}});
				self.setState({kuwoPlayBusy: '', kuwoError: ''});
				self.logLine(t('kuwo.enqueueOk', {name: item.name}));
				return;
			}
			return self.postAddPlay(tracks).then(function (response) {
				self.setState({kuwoPlayBusy: ''});
				if (!response.ok) {
					var enqueueText = t('kuwo.enqueueFailed', {error: t('errors.httpFailed', {status: response.status})});
					self.setState({kuwoError: enqueueText});
					self.logLine(enqueueText);
					return;
				}
				self.logLine(t('kuwo.playOk', {name: item.name, via: t('sources.viaRelay')}));
				// spec §二.5：播放该条目后自动取歌词（经代流），转 LRC 交 UI-4 面板
				self.kuwoFetchLyric(item, playUrl);
			}).catch(function (err) {
				var msg = err && err.message ? err.message : String(err);
				var failText = t('kuwo.enqueueFailed', {error: msg});
				self.setState({kuwoPlayBusy: '', kuwoError: failText});
				self.logLine(failText);
			});
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			var failText = t('kuwo.playFailed', {error: msg, code: '-'});
			self.setState({kuwoPlayBusy: '', kuwoError: failText});
			self.logLine(failText);
		});
	}

	/** 取词（经代流）→ kw.js 转 LRC → 交现成歌词面板（事件 lyricResult，形状与 UI-4 逐字相同） */
	kuwoFetchLyric(item, playUrl) {
		var self = this;
		function publish(payload) {
			if (self.props.events) self.props.events.publish({event: 'lyricResult', data: payload});
		}
		this.kuwoFetchJson(lyricTargetUrl(item.rid)).then(function (json) {
			var parsed = parseLyricResponse(json);
			if (!parsed.ok) {
				publish({url: playUrl, source: KUWO_SOURCE, error: parsed.error});
				self.logLine(t('kuwo.lyricFailed', {error: parsed.error}));
				return;
			}
			if (parsed.empty) {
				// 取证：不存在的 rid ⇒ data 是空对象 ⇒ 面板走「无歌词」降级形态（不静默）
				publish({url: playUrl, source: KUWO_SOURCE, lyric: ''});
				self.logLine(t('kuwo.lyricEmpty', {name: item.name}));
				return;
			}
			publish({url: playUrl, source: KUWO_SOURCE, lyric: parsed.panelLrc});
			self.logLine(t('kuwo.lyricOk', {count: parsed.count}));
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			publish({url: playUrl, source: KUWO_SOURCE, error: msg});
			self.logLine(t('kuwo.lyricFailed', {error: msg}));
		});
	}

	/** 结果区：按检索类型渲染表头/行（单曲 6 列 / 歌手 / 专辑 / 歌单），分页在卡片脚由 render() 出 */
	renderKuwo() {
		var self = this;
		var searchSrc = (this.state.searchSource || 'kuwo');
		var typesSupported = searchTypeSupported(searchSrc);
		var type = typesSupported ? normalizeSearchTypeValue(this.state.searchType) : 'music';
		var items = this.state.kuwoItems || [];
		function numText(v) {
			var n = Number(v);
			return (isFinite(n) && n > 0) ? String(n) : '-';
		}
		/* P2：歌手/专辑/歌单行加〔播放｜加入队列｜收藏全部〕（查该实体歌曲列表 → 过滤付费/VIP → 走现有点播/入队/收藏链路） */
		function entityActions(item, kind) {
			var entityBusy = (self.state.kuwoPlayBusy === ('entity:' + (item.id == null ? '' : item.id)));
			var favBusy = (self.state.kuwoPlayBusy === ('entityfav:' + (item.id == null ? '' : item.id)));
			return (
				<span className="ui6-res-act">
					<button type="button" className="ui mini primary button" disabled={entityBusy}
						onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.playEntity(item, kind, false); }}>
						{entityBusy ? t('sources.busy') : t('nowplaying.play')}
					</button>
					<button type="button" className="ui mini basic button" disabled={entityBusy}
						onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.playEntity(item, kind, true); }}>
						{t('panel.enqueue')}
					</button>
					<button type="button" className="ui mini basic button" disabled={favBusy}
						onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.favoriteEntity(item, kind); }}>
						{favBusy ? t('sources.busy') : t('fav.addAll')}
					</button>
					<button type="button" className="ui mini basic button"
						onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.searchSongFor(item.name); }}>
						{t('search.bySong')}
					</button>
				</span>
			);
		}

		var head = null;
		if (type === 'artist') {
			head = (
				<div className="ui6-res-head ui6-res-head-artist" key="ui6-res-head">
					<span className="ui6-res-h-idx">{t('panel.col.index')}</span>
					<span className="ui6-res-h-name">{t('panel.col.artist')}</span>
					<span className="ui6-res-h-num">{t('panel.col.songCount')}</span>
					<span className="ui6-res-h-num">{t('panel.col.albumCount')}</span>
					<span className="ui6-res-h-meta">{t('panel.col.country')}</span>
					<span className="ui6-res-h-act">{t('panel.col.action')}</span>
				</div>
			);
		} else if (type === 'album') {
			head = (
				<div className="ui6-res-head ui6-res-head-album" key="ui6-res-head">
					<span className="ui6-res-h-idx">{t('panel.col.index')}</span>
					<span className="ui6-res-h-name">{t('panel.col.album')}</span>
					<span className="ui6-res-h-artist">{t('panel.col.artist')}</span>
					<span className="ui6-res-h-meta">{t('panel.col.pub')}</span>
					<span className="ui6-res-h-num">{t('panel.col.songCount')}</span>
					<span className="ui6-res-h-act">{t('panel.col.action')}</span>
				</div>
			);
		} else if (type === 'playlist') {
			head = (
				<div className="ui6-res-head ui6-res-head-playlist" key="ui6-res-head">
					<span className="ui6-res-h-idx">{t('panel.col.index')}</span>
					<span className="ui6-res-h-name">{t('panel.col.name')}</span>
					<span className="ui6-res-h-meta">{t('panel.col.creator')}</span>
					<span className="ui6-res-h-num">{t('panel.col.songCount')}</span>
					<span className="ui6-res-h-num">{t('panel.col.playCount')}</span>
					<span className="ui6-res-h-act">{t('panel.col.action')}</span>
				</div>
			);
		} else {
			head = (
				<div className="ui6-res-head ui6-res-head-music" key="ui6-res-head">
					<span className="ui6-res-h-idx">{t('panel.col.index')}</span>
					<span className="ui6-res-h-name">{t('panel.col.name')}</span>
					<span className="ui6-res-h-artist">{t('panel.col.artist')}</span>
					<span className="ui6-res-h-album">{t('panel.col.album')}</span>
					<span className="ui6-res-h-src">{t('panel.col.source')}</span>
					<span className="ui6-res-h-dur">{t('panel.col.duration')}</span>
					<span className="ui6-res-h-act">{t('panel.col.action')}</span>
				</div>
			);
		}

		var favFolders = this.state.favFolders || [];
		var batchBar = (type === 'music') ? (
			<div className="ui6-res-batch" key="ui6-res-batch">
				<span className="ui6-res-batch-label">{t('fav.folder')}</span>
				<select className="ui6-res-favfolder" value={this.state.favFolder} onChange={this.onFavFolderSelect}>
					{favFolders.map(function (f) {
						var count = (f.items instanceof Array) ? f.items.length : 0;
						return <option key={f.id} value={f.id}>{String(f.name || f.id) + ' (' + count + ')'}</option>;
					})}
				</select>
				<button type="button" className="ui mini basic button" disabled={this.selectedCount() === 0}
					onClick={function () { self.favoriteSelected(); }}>
					{t('fav.addSelected', {count: this.selectedCount()})}
				</button>
			</div>
		) : null;

		return ([
			typesSupported ? null : <div className="ui6-res-typehint" key="ui6-res-typehint">{t('search.typeUnsupported')}</div>,
			head,
			batchBar,
			this.state.kuwoError ? <div className="lx-error" key="ui6-res-err">{this.state.kuwoError}</div> : null,
			(!this.state.kuwoBusy && items.length === 0) ?
				<div className="kuwo-empty" key="ui6-res-empty">{t('kuwo.empty')}</div> : null,
			<div className="ui6-res-rows" key="ui6-res-rows" data-items={items.length} data-type={type}>
				{items.map(function (item, index) {
					var busy = (self.state.kuwoPlayBusy === String(item.uid || item.rid));
					var rowKey = dlKey(item);
					var key = rowKeyOf(item, index);
					var downloading = !!(self.state.downloadBusy && self.state.downloadBusy[rowKey]);
					var favNow = isFavorite(item, self.state.favFolder || 'default');
					var selected = !!(self.state.selectedRows && self.state.selectedRows[key]);
					var menuOpen = (self.state.favMenuRow === key);
					if (type === 'artist') {
						return (
							<div className="ui6-res-row ui6-res-artistrow" key={'artist:' + (item.id || index)}>
								<span className="ui6-res-idx">{index + 1}</span>
								<span className="ui6-res-name" title={item.name}>
									{item.pic ? <img className="ui6-res-pic" src={item.pic} alt="" /> : null}
									<span className="ui6-res-nametext">{item.name}</span>
									<span className="ui6-res-plat">{platformLabel(item.source || searchSrc)}</span>
								</span>
								<span className="ui6-res-num">{numText(item.songCount)}</span>
								<span className="ui6-res-num">{numText(item.albumCount)}</span>
								<span className="ui6-res-meta">{item.country}</span>
								{entityActions(item, 'artist')}
							</div>
						);
					}
					if (type === 'album') {
						return (
							<div className="ui6-res-row ui6-res-albumrow" key={'album:' + (item.id || index)}>
								<span className="ui6-res-idx">{index + 1}</span>
								<span className="ui6-res-name" title={item.name}>
									{item.pic ? <img className="ui6-res-pic" src={item.pic} alt="" /> : null}
									<span className="ui6-res-nametext">{item.name}</span>
									<span className="ui6-res-plat">{platformLabel(item.source || searchSrc)}</span>
								</span>
								<span className="ui6-res-artist" title={item.artist}>{item.artist}</span>
								<span className="ui6-res-meta">{item.pub}</span>
								<span className="ui6-res-num">{numText(item.musicCount || item.songCount)}</span>
								{entityActions(item, 'album')}
							</div>
						);
					}
					if (type === 'playlist') {
						return (
							<div className="ui6-res-row ui6-res-playlistrow" key={'playlist:' + (item.id || index)}>
								<span className="ui6-res-idx">{index + 1}</span>
								<span className="ui6-res-name" title={item.intro || item.name}>
									{item.pic ? <img className="ui6-res-pic" src={item.pic} alt="" /> : null}
									<span className="ui6-res-nametext">{item.name}</span>
									<span className="ui6-res-plat">{platformLabel(item.source || searchSrc)}</span>
								</span>
								<span className="ui6-res-meta">{item.nickname}</span>
								<span className="ui6-res-num">{numText(item.songCount)}</span>
								<span className="ui6-res-num">{numText(item.playCount)}</span>
								{entityActions(item, 'playlist')}
							</div>
						);
					}
					return (
						<div className={'ui6-res-row' + (busy ? ' busy' : '')} key={(item.source || KUWO_SOURCE) + ':' + (item.uid || item.rid) + ':' + index}
							data-rid={item.rid}
							onClick={function () { self.playItemBySource(item); }}>
							<span className="ui6-res-idx">
								<input className="ui6-res-sel" type="checkbox" checked={selected}
									onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); }}
									onChange={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.toggleRowSelect(key); }} />
								{index + 1}
							</span>
							<span className="ui6-res-name">{item.name}</span>
							<span className="ui6-res-artist">{item.artist}</span>
							<span className="ui6-res-album">{item.album}</span>
							<span className="ui6-res-src">{platformLabel(item.source || self.state.searchSource)}</span>
							<span className="ui6-res-dur">{item.songTimeMinutes}</span>
							<span className="ui6-res-act">
								{/* D2（spec/ui6b.md §一 D2）：每行两个操作〔播放｜加入队列〕，沿用现成事件，不新增网络调用点 */}
								<button type="button" className="ui mini primary button" disabled={busy}
									onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.playItemBySource(item); }}>
									{busy ? t('sources.busy') : t('nowplaying.play')}
								</button>
								<button type="button" className="ui mini basic button" disabled={busy}
									onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.playItemBySource(item, true); }}>
									{t('panel.enqueue')}
								</button>
								<button type="button" className={'ui mini basic button ui6-fav-btn' + (favNow ? ' active' : '')}
									onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.openFavMenu(key); }}>
									{favNow ? '★ ' + t('fav.added') : '★ ' + t('fav.add')}
								</button>
								<button type="button" className="ui mini basic button" disabled={downloading}
									onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.downloadItem(item); }}>
									{downloading ? t('download.busy') : t('download.button')}
								</button>
								{menuOpen ? (
									<span className="ui6-fav-menu" onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); }}>
										<span className="ui6-fav-menu-title">{t('fav.addToFolder')}</span>
										{favFolders.map(function (f) {
											return (
												<button type="button" key={f.id} className="ui mini basic button"
													onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.addItemToFolder(item, f.id); }}>
													{String(f.name || f.id)}
												</button>
											);
										})}
										<span className="ui6-fav-menu-new">
											<input className="ui6-fav-newfolder" type="text" placeholder={t('fav.newFolder')}
												value={self.state.favNewFolder || ''}
												onInput={self.onFavNewFolderInput} />
											<button type="button" className="ui mini basic button"
												onClick={function (e) { if (e && e.stopPropagation) e.stopPropagation(); self.createFolderAndAdd(item); }}>
												{t('fav.createFolder')}
											</button>
										</span>
									</span>
								) : null}
							</span>
						</div>
					);
				})}
			</div>
		]);
	}

	/* ---------------- 持久化与恢复 ---------------- */

	hydrate() {
		var self = this;
		var records = loadRecords();
		var ui = loadUi();
		var known = {};
		records.forEach(function (rec) { known[rec.id] = rec; });
		// 顺序/启用状态：UI 记录里有的按 UI 顺序排前，其余按存储顺序排后
		var ordered = [];
		ui.forEach(function (entry) {
			var rec = known[entry.id];
			if (!rec) return;
			rec.enabled = entry.enabled !== false;
			rec.relay = entry.relay !== false;   // G3 走代流：默认开
			self.normalizeRelayFields(rec);
			ordered.push(rec);
		});
		records.forEach(function (rec) {
			var inUi = ui.some(function (entry) { return entry.id === rec.id; });
			if (!inUi) {
				rec.enabled = true;
				rec.relay = true;
				self.normalizeRelayFields(rec);
				ordered.push(rec);
			}
		});
		var initialPlaySource = loadPlaySource() || KUWO_SOURCE;
		this.setState({
			records: ordered, playSource: initialPlaySource,
			searchSource: searchSourceForPlaySource(initialPlaySource)
		});
		this.logLine(t('sources.restore', {count: ordered.length, max: MAX_SOURCES}));
		// 2026-12-31：音源以 12 上的 /api/sources 为准（跨设备共享），localStorage 只当缓存。
		// 服务端有记录 ⇒ 用服务端；服务端为空而本地有 ⇒ 首次迁移把本地推到 12；拿不到服务端 ⇒ 用本地。
		loadServerSources().then(function (payload) {
			var list = (payload && payload.records instanceof Array) ? payload.records : [];
			if (list.length === 0) {
				ordered.forEach(function (rec) { self.initRecord(rec); });
				if (ordered.length > 0) self.save();
				return;
			}
			var srecs = list.map(function (rec) {
				var out = {
					id: rec.id, script: rec.script, info: rec.info, sources: rec.sources,
					enabled: rec.enabled !== false, relay: rec.relay !== false,
					status: 'pending', lastError: '',
					homepage: (typeof rec.homepage === 'string' ? rec.homepage : ''),
					headersJson: (typeof rec.headersJson === 'string' ? rec.headersJson : '')
				};
				self.normalizeRelayFields(out);
				return out;
			});
			var playSrc = (payload && payload.playSource) ? String(payload.playSource) : (loadPlaySource() || KUWO_SOURCE);
			self.logLine(t('sources.restore', {count: srecs.length, max: MAX_SOURCES}));
			self.setState({
				records: srecs, playSource: playSrc,
				searchSource: searchSourceForPlaySource(playSrc)
			}, function () {
				srecs.forEach(function (rec) { self.initRecord(rec); });
			});
		});
	}

	save() {
		var records = this.state.records;
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(records.map(function (rec) {
				return {
					id: rec.id, script: rec.script, info: rec.info, sources: rec.sources,
					status: rec.status, lastError: rec.lastError,
					homepage: rec.homepage, headersJson: rec.headersJson
				};
			})));
			localStorage.setItem(UI_KEY, JSON.stringify(records.map(function (rec) {
				return { id: rec.id, enabled: rec.enabled !== false, relay: rec.relay !== false };
			})));
			// UI-5：只有平台选择（用户偏好）持久化；搜索词与结果列表不落盘
			localStorage.setItem(PLAY_SOURCE_KEY, String(this.state.playSource || ''));
		} catch (e) {
			this.logLine(t('sources.persistFailed', {error: e.message}));
		}
		if (!this._syncing && this.props && this.props.events) {
			this.props.events.publish({event: 'lxSources', data: {from: this}});
		}
		// 2026-12-31：写回 12（跨设备共享）；服务端不可用时静默失败，本地 localStorage 缓存仍在
		saveServerSources({
			records: records.map(function (rec) {
				return {
					id: rec.id, script: rec.script, info: rec.info, sources: rec.sources,
					status: rec.status, lastError: rec.lastError || '',
					enabled: rec.enabled !== false, relay: rec.relay !== false,
					homepage: rec.homepage, headersJson: rec.headersJson
				};
			}),
			playSource: String(this.state.playSource || '')
		});
	}

	/* 2026-12-30：导入源脚本的 lx.request 一律经同源 /api/proxy 代流（GET）：
	 * 目标站（如酷我 wapi）CORS 只放自己的站，浏览器直连必被挡；代流只支持 GET，
	 * POST/PUT 等仍走浏览器 fetch（受目标站 CORS 限制，失败会按 lx.request 错误回给脚本）。 */
	lxTransport() {
		var self = this;
		return function (url, options, callback) {
			options = options || {};
			var cb = (typeof callback === 'function') ? callback : function () {};
			var method = String(options.method || 'get').toUpperCase();
			if (method !== 'GET' && method !== 'HEAD') {
				return fetchTransport(url, options, cb);
			}
			var headers = (options.headers && typeof options.headers === 'object') ? options.headers : {};
			var hb64 = b64Json(headers);
			self.kuwoFetchText(url, hb64).then(function (text) {
				var parsed = text;
				try { parsed = JSON.parse(text); } catch (e) { parsed = text; }
				cb(null, {statusCode: 200, statusMessage: 'OK', headers: {}, body: parsed, raw: text}, parsed);
			}, function (err) {
				cb(err instanceof Error ? err : new Error(String(err)), null, null);
			});
			return function () {};
		};
	}

	/* G3：老记录升级 —— 站点主页缺省取脚本头 @homepage，注入头缺省按主页生成，走代流默认开 */
	normalizeRelayFields(rec) {
		var info = rec.info || {};
		if (typeof rec.homepage != 'string') rec.homepage = info.homepage || '';
		if (typeof rec.headersJson != 'string' || String(rec.headersJson).trim() === '') {
			rec.headersJson = defaultHeadersJson(rec.homepage, '');
		}
		if (typeof rec.relay == 'undefined') rec.relay = true;
	}

	/* ---------------- 导入日志 ---------------- */

	logLine(text) {
		var d = new Date();
		var pad = function (n) { return (n < 10 ? '0' : '') + n; };
		var time = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
		this.setState({ log: [{time: time, text: text}].concat(this.state.log).slice(0, LOG_LIMIT) });
	}

	/* ---------------- 导入（在线 / 本地） ---------------- */

	importText(text, origin) {
		if (typeof text != 'string' || text.length === 0) {
			this.logLine(t('sources.invalidHeader'));
			return false;
		}
		if (text.length > MAX_SCRIPT_LENGTH) {
			this.logLine(t('sources.tooLarge', {max: MAX_SCRIPT_LENGTH}));
			return false;
		}
		if (this.state.records.length >= MAX_SOURCES) {
			this.logLine(t('sources.maxReached', {max: MAX_SOURCES}));
			return false;
		}
		var dup = null;
		this.state.records.forEach(function (rec) {
			if (dup == null && rec.script === text) dup = rec;
		});
		if (dup) {
			this.logLine(t('sources.dup', {name: this.displayName(dup)}));
			return false;
		}
		var info = parseScriptHeader(text);
		if (info == null) {
			this.logLine(t('sources.invalidHeader'));
			return false;
		}
		var rec = {
			id: UniqueID(), script: text, info: info, sources: null,
			enabled: true, status: 'pending', lastError: '',
			homepage: info.homepage || '', relay: true,
			headersJson: defaultHeadersJson(info.homepage, '')
		};
		this.setState({ records: this.state.records.concat([rec]) });
		this.save();
		this.logLine(t('sources.importOk', {name: this.displayName(rec), version: info.version, origin: origin}));
		this.initRecord(rec);
		return true;
	}

	displayName(rec) {
		return (rec.info && rec.info.name) ? rec.info.name : t('sources.unnamed');
	}

	importOnline() {
		var self = this;
		var url = String(this.state.onlineUrl || '').trim();
		if (!ONLINE_URL_RX.test(url)) {
			this.logLine(t('sources.badUrl'));
			return;
		}
		this.setState({importing: true});
		this.logLine(t('sources.fetchStart', {url: url}));
		fetch(url).then(function (response) {
			if (!response.ok) {
				throw new Error(t('errors.httpFailed', {status: response.status}));
			}
			return response.text();
		}).then(function (text) {
			self.setState({importing: false, onlineUrl: ''});
			self.importText(text, url);
		}).catch(function (err) {
			self.setState({importing: false});
			self.logLine(t('sources.fetchFailed', {error: err && err.message ? err.message : String(err)}));
		});
	}

	onFilePicked(e) {
		var self = this;
		var file = e.target && e.target.files && e.target.files[0];
		if (!file) return;
		var reader = new FileReader();
		reader.onload = function () {
			self.importText(String(reader.result), file.name);
		};
		reader.onerror = function () {
			self.logLine(t('sources.importFailed', {error: file.name}));
		};
		reader.readAsText(file, 'utf-8');
		e.target.value = '';
	}

	// UI-6d：可见按钮只负责打开系统文件选择器，选择结果仍交回现成的 onFilePicked（本方法不含解析逻辑）
	pickFile() {
		if (this.fileInput) this.fileInput.click();
	}

	/* ---------------- 初始化（宿主执行脚本，等 inited） ---------------- */

	initRecord(rec) {
		var self = this;
		var host;
		try {
			host = new LxHost(rec.script, {transport: this.lxTransport()});
		} catch (err) {
			rec.status = 'failed';
			rec.lastError = err.message;
			this.logLine(t('sources.initFailed', {name: this.displayName(rec), error: err.message}));
			this.save();
			this.setState({records: this.state.records});
			return;
		}
		this.hosts[rec.id] = host;
		var detach = null;
		if (typeof window != 'undefined' && typeof window.addEventListener == 'function') {
			// 脚本运行期的异步错误（inited 之前）判初始化失败；inited 之后宿主自动忽略
			var onError = function (event) {
				var msg = event && event.message ? event.message : String(event);
				host.reportScriptError(msg);
			};
			window.addEventListener('error', onError);
			detach = function () { window.removeEventListener('error', onError); };
		}
		host.init().then(function (initedInfo) {
			if (detach) detach();
			rec.status = 'ok';
			rec.sources = initedInfo.sources;
			rec.lastError = '';
			self.logLine(t('sources.initOk', {
				name: self.displayName(rec),
				sources: Object.keys(initedInfo.sources).map(function (key) {
					var qs = initedInfo.sources[key].qualitys;
					return key + (qs.length ? '(' + qs.join('/') + ')' : '');
				}).join(', ') || t('sources.noUsableSource')
			}));
			self.save();
			self.setState({records: self.state.records});
		}, function (err) {
			if (detach) detach();
			rec.status = 'failed';
			rec.lastError = err.message;
			self.logLine(t('sources.initFailed', {name: self.displayName(rec), error: err.message}));
			self.save();
			self.setState({records: self.state.records});
		});
	}

	/* ---------------- 卡片操作：启用 / 删除 / 取链测试 ---------------- */

	toggleEnabled(rec) {
		rec.enabled = rec.enabled === false;
		this.save();
		this.setState({records: this.state.records});
	}

	/* G3：走代流开关 / 站点主页 / 注入头 JSON（都随源记录一起持久化在 localStorage） */
	toggleRelay(rec) {
		rec.relay = rec.relay === false;
		this.save();
		this.setState({records: this.state.records});
	}

	setHomepage(rec, value) {
		rec.homepage = String(value);
		this.save();
		this.setState({records: this.state.records});
	}

	setHeadersJson(rec, value) {
		rec.headersJson = String(value);
		this.save();
		this.setState({records: this.state.records});
	}

	// 注入头编辑框里的文本是否是合法 JSON 对象（不合法时卡片给红字，播放时回退默认头）
	headersJsonBroken(rec) {
		var text = String(rec.headersJson || '').trim();
		if (text === '') return false;
		try {
			var parsed = JSON.parse(text);
			return parsed === null || typeof parsed != 'object' || parsed instanceof Array;
		} catch (e) { return true; }
	}

	removeRecord(rec) {
		if (typeof window != 'undefined' && window.confirm &&
			!window.confirm(t('sources.confirmDelete', {name: this.displayName(rec)}))) return;
		this.setState({
			records: this.state.records.filter(function (r) { return r.id !== rec.id; })
		});
		delete this.hosts[rec.id];
		this.logLine(t('sources.deleted', {name: this.displayName(rec)}));
		this.save();
	}

	testRecord(rec) {
		var self = this;
		var key = this.pickTestSource(rec);
		if (!key) {
			this.logLine(t('sources.noUsableSource'));
			return;
		}
		var quality = rec.sources[key].qualitys[0] || null;
		this.logLine(t('sources.testStart', {name: this.displayName(rec), source: key, quality: quality || '-'}));
		this.hostRequest(rec, 'musicUrl', key, {
			type: key === 'local' ? null : quality,
			musicInfo: {
				name: t('sources.testSong'), title: t('sources.testSong'),
				singer: '', source: key, testId: 'lx-test'
			}
		}).then(function (r) {
			self.logLine(t('sources.testOk', {url: String(r.data.url).substring(0, 80)}));
		}, function (err) {
			self.logLine(t('sources.testFailed', {error: err && err.message ? err.message : String(err)}));
		});
	}

	pickTestSource(rec) {
		if (!rec.sources) return null;
		var keys = Object.keys(rec.sources);
		for (var i = 0; i < keys.length; i++) {
			var s = rec.sources[keys[i]];
			if (s.actions.indexOf('musicUrl') >= 0) return keys[i];
		}
		return null;
	}

	/* 宿主取链：要求记录已初始化（inited），复用宿主的全部校验 */
	hostRequest(rec, action, source, info) {
		var host = this.hosts[rec.id];
		if (!host || rec.status !== 'ok') {
			return Promise.reject(new Error(t('sources.statusPending')));
		}
		return host.handleRequest(action, source, info);
	}

	/* ---------------- 在线取链播放最小闭环 ---------------- */

	/* G6（spec/g6.md §二.1）：构造函数第 163 行绑定 `this.onOnlineUrlInput`，class 顶层此前缺定义
	 * ⇒ `new Sources` 在绑定处抛 "Cannot read property 'bind' of undefined" ⇒ preact 挂载失败 ⇒ 整页全白。
	 * 这里按现网实际用法定义它：在线脚本 URL 输入框只需把值写进 state，与 onPlaySongInput 同类
	 * （只写 state：不发网络、不读写浏览器本地存储；网络只在 importOnline / kuwoFetchJson 里经 relayWrappedUrl）。 */
	onOnlineUrlInput(e) { this.setState({onlineUrl: e.target.value}); }
	onPlaySongInput(e) { this.setState({playSong: e.target.value}); }
	onPlaySourceSelect(e) {
		var key = e.target.value;
		var quality = this.qualityOptions(key)[0] || '';
		var self = this;
		// UI-5：切平台只清结果与红字（搜索词留在输入框，本来就不落盘；平台选择在 save() 里持久化）
		// P3：点歌来源是导入源平台时，搜索来源默认跟随该平台（kw 走内置酷我搜索）
		this.setState({
			playSource: key, playQuality: quality, playError: '',
			searchSource: searchSourceForPlaySource(key), kuwoItems: [], kuwoTotal: null, kuwoPn: 1,
			kuwoBusy: false, kuwoPlayBusy: '', kuwoError: '', kuwoFiltered: 0
		}, function () {
			// 2026-12-30：选完立刻落盘 + 广播给另一个 Sources 实例（原来只在别的操作里 save()，
			// 且主区实例看不到设置页的选择 ⇒ 点播仍走内置酷我）
			self.save();
			if (self.props.events) self.props.events.publish({
				event: 'lxPlaySource', data: {from: self, source: key, quality: quality}
			});
		});
	}
	onPlayQualitySelect(e) { this.setState({playQuality: e.target.value, playError: ''}); }

	// 平台键 = 启用且已初始化源的声明键交集；音质 = 该键在启用源里的音质并集（白名单交集由宿主保证）
	usableRecords() {
		return this.state.records.filter(function (rec) {
			return rec.enabled !== false && rec.status === 'ok' && rec.sources;
		});
	}

	sourceOptions() {
		var keys = [];
		this.usableRecords().forEach(function (rec) {
			Object.keys(rec.sources).forEach(function (key) {
				if (rec.sources[key].actions.indexOf('musicUrl') >= 0 && keys.indexOf(key) < 0) keys.push(key);
			});
		});
		return keys;
	}

	qualityOptions(sourceKey) {
		if (!sourceKey) return [];
		var qs = [];
		this.usableRecords().forEach(function (rec) {
			var s = rec.sources[sourceKey];
			if (s && s.actions.indexOf('musicUrl') >= 0) {
				s.qualitys.forEach(function (q) { if (qs.indexOf(q) < 0) qs.push(q); });
			}
		});
		return qs;
	}

	playOnline() {
		var self = this;
		var song = String(this.state.playSong || '').trim();
		if (!song) {
			this.setState({playError: t('sources.emptyKeyword')});
			return;
		}
		var sourceKey = this.state.playSource;
		var quality = this.state.playQuality;
		if (!sourceKey) {
			this.setState({playError: t('sources.noUsableSource')});
			return;
		}
		var record = null;
		this.usableRecords().forEach(function (rec) {
			if (record) return;
			var s = rec.sources[sourceKey];
			if (!s || s.actions.indexOf('musicUrl') < 0) return;
			if (sourceKey !== 'local' && s.qualitys.indexOf(quality) < 0) return;
			record = rec;
		});
		if (!record) {
			this.setState({playError: t('sources.noUsableSource')});
			return;
		}
		this.setState({playBusy: true, playError: ''});
		// musicInfo 原样透传给脚本（本批传什么见 RESULT：name/title/singer/source）
		this.hostRequest(record, 'musicUrl', sourceKey, {
			type: sourceKey === 'local' ? null : quality,
			musicInfo: { name: song, title: song, singer: '', source: sourceKey }
		}).then(function (r) {
			var url = String(r.data.url);
			// G3 走代流：开启时先把直链改写成代流地址（关着就是裸 URL 直接进点歌链路）
			var viaRelay = record.relay !== false;
			var playUrl = viaRelay ? relayTargetUrl(url, record.homepage, record.headersJson) : url;
			// 在线点歌链路：统一走「先入队再缓存」（queueCacheStore 生成请求；local 回退旧端点）
			var tracks = [{ artist: '', album: '', title: song, url: playUrl, source: sourceKey, duration: 0 }];
			if (self.props.events) self.props.events.publish({
				event: 'lxOnlineMeta', data: {url: playUrl, target: url, source: sourceKey, quality: quality}
			});
			// UI-4 取词（spec/ui4.md §一.3）：条目由在线源给出 ⇒ 对该源发起 lyric 动作调用；
			// 本地条目（sourceKey==='local'）不发取词请求（requestLyric 里判，直接交降级形态）。
			// 现成点歌链路与代流改写（上面几行 + 下面的 fetch）逐字未动。
			self.requestLyric(record, sourceKey, quality, {
				name: song, song: song, singer: '', duration: 0,
				url: playUrl, target: url
			});
			return self.postAddPlay(tracks).then(function (response) {
				self.setState({playBusy: false});
				if (!response.ok) {
					var err = new Error(t('errors.httpFailed', {status: response.status}));
					var enqueueText = t('sources.playEnqueueFailed', {error: err.message}) + ' ' + t('sources.relayHint');
					self.setState({playError: enqueueText});
					self.logLine(enqueueText);
					return;
				}
				var via = viaRelay ? t('sources.viaRelay') : t('sources.viaDirect');
				self.logLine(t('sources.playOk', {url: url.substring(0, 80), via: via}));
			});
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			// 取链失败/超时/校验不过：写明原因 + 「可尝试开启走代流」
			var failText = t('sources.playFailed', {error: msg}) + ' ' + t('sources.relayHint');
			self.setState({playBusy: false, playError: failText});
			self.logLine(failText);
		});
	}

	/* ---------------- Step 3：下载 / 收藏点播 ---------------- */

	/* Resolve a row/favorite item to the same play URL the play path uses
	 * (kuwo direct link wrapped by the relay, or a source platform musicUrl). */
	resolvePlayUrl(item) {
		var self = this;
		return new Promise(function (resolve, reject) {
			if (!item) { reject(new Error(t('download.noUrl'))); return; }
			var itemSrc = String(item.source || '');
			var key = (itemSrc !== '' && itemSrc !== KUWO_SOURCE && SEARCH_SOURCES.indexOf(itemSrc) >= 0)
				? itemSrc : String(self.state.playSource || '');
			if (key === '' || key === KUWO_SOURCE) {
				if (!(Number(item.rid) > 0)) { reject(new Error(t('kw.noPlayableId'))); return; }
				self.kuwoFetchJson(playUrlTargetUrl(item.rid)).then(function (json) {
					var link = parsePlayUrlResponse(json);
					if (!link.ok) {
						reject(new Error(link.msg !== '' ? link.msg : link.error));
						return;
					}
					resolve(relayTargetUrl(link.url, KUWO_HOMEPAGE, kuwoHeadersJson()));
				}, function (err) { reject(err); });
				return;
			}
			var record = null;
			self.usableRecords().forEach(function (rec) {
				if (record) return;
				var s = rec.sources ? rec.sources[key] : null;
				if (!s || !(s.actions instanceof Array) || s.actions.indexOf('musicUrl') < 0) return;
				record = rec;
			});
			if (!record) { reject(new Error(t('sources.noUsableSource'))); return; }
			var quality = self.state.playQuality || '';
			if (quality === '') {
				var qs = record.sources[key].qualitys || [];
				quality = qs.length ? qs[0] : '';
			}
			self.hostRequest(record, 'musicUrl', key, {
				type: quality,
				musicInfo: {
					name: item.name, singer: item.artist, artist: item.artist,
					title: item.name, album: item.album,
					duration: item.duration, source: key,
					hash: key === 'kg' ? String(item.uid || item.musicrid || '') : '',
					id: String(item.uid || item.musicrid || ''),
					songmid: key === 'wy' ? String(item.uid || item.musicrid || '') : ''
				}
			}).then(function (r) {
				var target = String((r && r.data && r.data.url) || '');
				if (target === '') { reject(new Error(t('sources.noUsableSource'))); return; }
				var viaRelay = record.relay !== false;
				resolve(viaRelay ? relayTargetUrl(target, record.homepage, record.headersJson) : target);
			}, function (err) { reject(err); });
		});
	}

	downloadItem(item) {
		var self = this;
		if (!item) return;
		var key = dlKey(item);
		var label = String(item.name || item.title || '');
		function fail(msg) {
			self.setState({kuwoError: msg, downloadStatus: ''});
			self.logLine(msg);
		}
		this.setState({kuwoError: ''});
		fetchDownloadDirs().then(function (cfg) {
			if (!cfg || !cfg.dirs || cfg.dirs.length === 0) {
				fail(t('download.needDir'));
				return;
			}
			return self.resolvePlayUrl(item).then(function (url) {
				if (!url) { fail(t('download.noUrl')); return; }
				var busy = {};
				busy[key] = true;
				self.setState({downloadBusy: busy, downloadStatus: ''});
				return startDownload({url: url, filename: buildFilename(item, url)}).then(function (resp) {
					var taskId = resp && resp.task;
					if (!taskId) {
						var cleared = {};
						self.setState({downloadBusy: cleared});
						fail(t('download.failed', {error: t('download.noTask')}));
						return;
					}
					self.logLine(t('download.started', {name: label}));
					return waitDownloadTask(taskId).then(function (task) {
						var done = {};
						if (task && task.state === 'ok') {
							var msg = t('download.doneTo', {path: task.path || ''});
							self.setState({downloadBusy: done, downloadStatus: msg});
							self.logLine(msg);
						} else {
							var emsg = t('download.failed', {error: (task && task.error) ? task.error : t('download.unknown')});
							self.setState({downloadBusy: done});
							fail(emsg);
						}
					});
				}, function (err) {
					var done = {};
					self.setState({downloadBusy: done});
					fail(t('download.failed', {error: err && err.message ? err.message : String(err)}));
				});
			});
		}, function (err) {
			fail(t('download.failed', {error: err && err.message ? err.message : String(err)}));
		});
	}

	/* Favorites have no live row state: play from the platform source when
	 * known, otherwise search the same title and play the first hit. */
	playFavorite(item, enqueueOnly) {
		var self = this;
		if (!item) return;
		var src = String(item.source || '');
		var playItem = {
			name: item.name || item.title || '',
			artist: item.artist || '',
			album: item.album || '',
			duration: Number(item.duration) || 0,
			rid: item.rid || '',
			uid: item.rid || '',
			source: src
		};
		if (src !== '' && src !== KUWO_SOURCE && SEARCH_SOURCES.indexOf(src) >= 0) {
			this.playFromPlatform(playItem, !!enqueueOnly, src);
			return;
		}
		if (Number(item.rid) > 0) {
			playItem.source = KUWO_SOURCE;
			this.playItemBySource(playItem, !!enqueueOnly);
			return;
		}
		var name = String(item.name || '').trim();
		if (name === '') {
			this.setState({kuwoError: t('fav.noPlayable')});
			return;
		}
		this.searchAndPlayFavorite(name, !!enqueueOnly);
	}

	searchAndPlayFavorite(name, enqueueOnly) {
		var self = this;
		this.kuwoFetchText(searchOldTargetUrl(name, 1, SEARCH_RN, 'music')).then(function (text) {
			var parsed = parseOldSearchResponse(text, 'music');
			if (!parsed.ok || parsed.items.length === 0) {
				self.setState({kuwoError: t('fav.noPlayable')});
				return;
			}
			var first = parsed.items[0];
			first.source = KUWO_SOURCE;
			self.playItemBySource(first, !!enqueueOnly);
		}, function () {
			self.setState({kuwoError: t('fav.noPlayable')});
		});
	}

	/* ---------------- 渲染 ---------------- */

	statusLabel(rec) {
		if (rec.status === 'ok') return t('sources.statusOk');
		if (rec.status === 'failed') return t('sources.statusFailed');
		return t('sources.statusPending');
	}

	renderCard(rec) {
		var self = this;
		var info = rec.info || {};
		var headersBroken = this.headersJsonBroken(rec);
		var chips = rec.sources ? Object.keys(rec.sources).map(function (key) {
			var s = rec.sources[key];
			return (
				<span key={rec.id + ':' + key} className="lx-chip">
					{key}: {s.qualitys.length ? s.qualitys.join('/') : 'lyric/pic'}
				</span>
			);
		}) : null;
		return (
			<div className="lx-card" key={rec.id}>
				<div className="lx-card-head">
					<span className="lx-card-name">{this.displayName(rec)}</span>
					{info.version ? <span className="lx-card-version">v{info.version}</span> : null}
					<span className={'lx-card-status ' + rec.status}>{this.statusLabel(rec)}</span>
				</div>
				{info.author ? <div className="lx-card-meta">{t('sources.author')}: {info.author}</div> : null}
				{info.description ? <div className="lx-card-meta">{t('sources.description')}: {info.description}</div> : null}
				<div className="lx-card-sources">{chips}</div>
				{rec.status === 'failed' && rec.lastError ? <div className="lx-card-error">{rec.lastError}</div> : null}
				{/* G3：站点主页 + 注入头 JSON + 走代流开关（缺省 @homepage / 默认头 / 开） */}
				<div className="lx-card-relay">
					<label className="lx-card-relay-toggle">
						<input type="checkbox" checked={rec.relay !== false}
							onClick={function () { self.toggleRelay(rec); }} />
						{t('sources.relayLabel')}
					</label>
					<input className="lx-card-homepage" type="text" placeholder={t('sources.homepagePlaceholder')}
						value={rec.homepage || ''}
						onInput={function (e) { self.setHomepage(rec, e.target.value); }} />
					<textarea className="lx-card-headers" rows="2" spellcheck="false"
						placeholder={t('sources.headersPlaceholder')}
						value={rec.headersJson || ''}
						onInput={function (e) { self.setHeadersJson(rec, e.target.value); }} />
					{headersBroken ? <div className="lx-card-error">{t('sources.headersInvalid')}</div> : null}
					{rec.relay !== false ?
						<div className="lx-card-relay-base">{t('sources.relayBaseNote', {base: relayBase()})}</div> :
						<div className="lx-card-relay-base">{t('sources.relayOffNote')}</div>}
				</div>
				<div className="lx-card-actions">
					<label className="lx-card-toggle">
						<input type="checkbox" checked={rec.enabled !== false} onClick={function () { self.toggleEnabled(rec); }} />
						{t('sources.enabledLabel')}
					</label>
					<button type="button" className="ui mini basic button" disabled={rec.status !== 'ok'}
						onClick={function () { self.testRecord(rec); }}>{t('sources.test')}</button>
					<button type="button" className="ui mini basic red button"
						onClick={function () { self.removeRecord(rec); }}>{t('sources.delete')}</button>
				</div>
			</div>
		);
	}

	render() {
		var self = this;
		var sourceKeys = this.sourceOptions();
		var platformKeys = sourceKeys.filter(function (key) { return key !== KUWO_SOURCE; });
		var qualityKeys = this.qualityOptions(this.state.playSource);
		// 2026-12-30：内置酷我搜索走 kw.js（wapi/playUrl/lyric 直连经代流），不依赖 playSource；
		// lx 源只有 musicUrl/lyric/pic 没有 search，原来 isKuwo 要 playSource==='kuwo' 才显示搜索框，
		// 新浏览器（localStorage 空 ⇒ playSource ''）连结果卡里的输入框都没有 ⇒ 手机端「没法搜歌」。
		var isKuwo = true;

		var records = this.state.records;
		var total = this.state.kuwoTotal;
		var pn = Math.floor(Number(this.state.kuwoPn)) || 1;
		// kw.js:38 SEARCH_RN=20（本批搜索 rn 固定 20 条/页，已在本文件 :6 导入）；此处只做页数显示，翻页仍走现成 kuwoSearch(pn)
		var pages = total == null ? 1 : Math.max(1, Math.ceil(total / SEARCH_RN));

		var srcRows = records.map(function (rec) {
			var info = rec.info || {};
			var platforms = rec.sources ? Object.keys(rec.sources).join(' / ') : '';
			var enabled = rec.enabled !== false;
			return (
				<div key={rec.id} className={'ui6-src-row' + (enabled ? '' : ' off')} data-source-id={rec.id}
					data-enabled={enabled ? '1' : '0'}>
					<label className="ui6-src-switch" title={t('sources.enabledLabel')}>
						<input type="checkbox" checked={enabled}
							onClick={function () { self.toggleEnabled(rec); }} />
					</label>
					<span className="ui6-src-name">{self.displayName(rec)}</span>
					<span className="ui6-src-meta">
						{info.version ? 'v' + info.version : '—'}{platforms ? ' · ' + platforms : ''}
					</span>
				</div>
			);
		});

		/* 左列卡片（spec:39）：音源 (n / 20) = 名称 + 版本/平台 + 启用开关；在线导入与日志同卡 */
		var sourcesCard = (
			<div className="ui6-card ui6-sources-card" data-ui6="sources" key="ui6-sources">
				<div className="ui6-card-head">
					<i className="plug icon"></i>
					<span>{t('panel.sources', {count: records.length, max: MAX_SOURCES})}</span>
				</div>
				{/* 方案 B：点歌来源选择器（onPlaySourceSelect 原来绑定了却没有渲染节点）：内置酷我 + 可用源的平台键 */}
				<div className="ui6-src-playsource">
					<span className="ui6-src-playsource-label">{t('sources.playSourceLabel')}</span>
					<select className="ui6-src-playsource-select" onChange={this.onPlaySourceSelect} value={this.state.playSource}>
						<option value={KUWO_SOURCE}>{t('kuwo.platform')}</option>
						{platformKeys.map(function (key) {
							return <option key={key} value={key}>{key}</option>;
						})}
					</select>
				</div>
				<div className="ui6-src-list" data-count={records.length} data-max={MAX_SOURCES}>
					{records.length === 0 ? <div className="lx-empty">{t('sources.noSources')}</div> : srcRows}
				</div>
				<div className="ui6-src-import">
					<div className="lx-import-head">
						{t('sources.title')}
						<span className="lx-count">{t('sources.count', {count: this.state.records.length, max: MAX_SOURCES})}</span>
					</div>
					<div className="lx-import-row">
						<input className="lx-online-input" type="text" placeholder={t('sources.onlineUrl.placeholder')}
							value={this.state.onlineUrl}
							onInput={this.onOnlineUrlInput}
							onKeydown={function (e) { if (e.key === 'Enter') self.importOnline(); }} />
						<button type="button" className="ui mini primary button" disabled={this.state.importing}
							onClick={this.importOnline}>{this.state.importing ? t('sources.importing') : t('sources.import')}</button>
					</div>
					{/* UI-6d 本地文件导入：输入框是 render 树真实节点，change 交回现成 onFilePicked（sources.js:670），
					*  按钮只经 pickFile 打开系统选择器；accept 限定三类脚本文本 */}
					<div className="lx-import-row">
						<input className="lx-file-input" type="file" accept=".js,.text,.javascript"
							ref={(el) => { this.fileInput = el; }}
							onChange={this.onFilePicked} />
						<button type="button" className="ui mini basic button"
							onClick={this.pickFile}>{t('sources.importFile')}</button>
					</div>
				</div>
				{/* D7（spec/ui6b.md §一 D7，证据 i18n 键 panel.sourcesNote）：导入区只留「导入 / 数量 / 日志」，
				*  「本浏览器运行·非服务端」这类小字删除 */}
				<div className="ui6-src-log">
					{this.state.log.map(function (line) {
						return <div className="lx-log-line"><span className="lx-log-time">{line.time}</span> {line.text}</div>;
					})}
				</div>
			</div>
		);

		/* 中列搜索卡（spec:41）：搜索框 + 类型页签 + 来源 + 结果表格 + 分页（独立视图 view=search） */
		var resultsCard = (
			<div className="ui6-card ui6-results-card" data-ui6="results" key="ui6-results"
				data-total={total == null ? '' : total} data-pn={pn} data-pages={pages}>
				<div className="ui6-card-head">
					<i className="search icon"></i>
					<span>{total === null ?
						t('panel.resultsEmpty') :
						t('panel.results', {keyword: this.state.playSong, count: total})}</span>
				</div>
				{/* P3：结果卡工具栏显示当前「点歌来源」平台名 + 「搜索来源」下拉（内置酷我 / 酷狗 / 网易云） */}
				<div className="ui6-res-tools">
					<span className="ui6-res-fetchsrc">{t('panel.fetchSource', {source: platformLabel(this.state.playSource)})}</span>
					<span className="ui6-res-searchsrc-wrap">
						<span className="ui6-res-searchsrc-label">{t('panel.searchSource')}</span>
						<select className="ui6-res-searchsrc" value={this.state.searchSource} onChange={this.onSearchSourceSelect}>
							{SEARCH_SOURCES.map(function (key) {
								return <option key={key} value={key}>{platformLabel(key)}</option>;
							})}
						</select>
					</span>
				</div>
				{/* D2（spec/ui6b.md §一 D2）：旧调试表单整块删除（标题、空 select、无 label 的音质下拉、
				*  Fetch & play 按钮、重复标签）⇒ 本卡只留「关键词搜索 + 结果表 + 分页 + 每行〔播放｜加入队列〕」。
				*  D3（spec/ui6b.md §一 D3）：代流基址这类调试行不在主界面出现，只在设置页（settings.js）看。 */}
				{searchTypeSupported(this.state.searchSource) ? (
					<div className="ui6-res-types" data-type={this.state.searchType}>
						{[['music', 'search.typeMusic'], ['artist', 'search.typeArtist'], ['album', 'search.typeAlbum'], ['playlist', 'search.typePlaylist']].map(function (pair) {
							return (
								<button key={pair[0]}
									className={'ui6-res-type' + (self.state.searchType === pair[0] ? ' active' : '')}
									data-search-type={pair[0]}
									onClick={function () { self.onSearchType(pair[0]); }}>
									{t(pair[1])}
								</button>
							);
						})}
					</div>
				) : null}
				{isKuwo ? (
					<div className="ui6-res-search">
						<input className="ui6-res-keyword" type="text" placeholder={t('kuwo.keywordPlaceholder')}
							value={this.state.playSong}
							onInput={function (e) { self.setState({playSong: e.target.value}); }}
							onKeydown={function (e) { if (e.key === 'Enter') self.kuwoSearch(1); }} />
						<button type="button" className="ui mini primary button" disabled={this.state.kuwoBusy}
							onClick={function () { self.kuwoSearch(1); }}>
							{this.state.kuwoBusy ? t('kuwo.searching') : t('kuwo.search')}
						</button>
					</div>
				) : null}
				{this.state.playError ? <div className="lx-error">{this.state.playError}</div> : null}
				{this.state.downloadStatus ? <div className="ui6-dl-status">{this.state.downloadStatus}</div> : null}
				{this.state.kuwoFiltered > 0 ?
					<div className="ui6-res-filtered">{t('kuwo.filteredPaid', {count: this.state.kuwoFiltered})}</div> : null}
				{isKuwo ? this.renderKuwo() :
					<div className="kuwo-empty">{t('panel.resultsHint')}</div>}
				{isKuwo ? (
					<div className="ui6-res-pager">
						<button type="button" className="ui mini basic button" disabled={this.state.kuwoBusy || pn <= 1}
							onClick={function () { self.kuwoSearch(pn - 1); }}>{t('panel.prev')}</button>
						<span className="ui6-res-page">{total === null ?
							t('kuwo.noSearchYet') :
							t('panel.page', {pn: pn, pages: pages}) + ' · ' + t('kuwo.total', {total: total})}</span>
						<button type="button" className="ui mini basic button" disabled={this.state.kuwoBusy}
							onClick={this.kuwoNextPage}>{t('kuwo.next')}</button>
					</div>
				) : null}
			</div>
		);

		/* 音源管理明细卡（逐字沿用 renderCard 全套：走代流 / 主页 / 注入头 / 取链测试 / 删除 + 安全提示）
		*  只在顶栏「在线导入音源」或导航进入 view=sources 时由 CSS 显示（.ui6-app[data-view="sources"]） */
		var manageCard = (
			<div className="ui6-card ui6-manage-card" data-ui6="manage" key="ui6-manage">
				<div className="ui6-card-head">
					<i className="sliders icon"></i>
					<span>{t('sources.title')}</span>
					<span className="lx-count">{t('sources.count', {count: records.length, max: MAX_SOURCES})}</span>
				</div>
				<div className="lx-safety">
					<i className="shield icon"></i>
					{t('sources.safetyNote')}
				</div>
				<div className="lx-cards">
					{records.length === 0 ?
						<div className="lx-empty">{t('sources.noSources')}</div> :
						records.map(function (rec) { return self.renderCard(rec); })}
				</div>
			</div>
		);

		// Preact 10：render 返回数组 ⇒ 卡片成为 .ui6-main 网格的直接子元素（CSS 排格）
		// 方案E（搜索队列分离）：按 section 分开渲染 —— 主区只出搜索卡；未激活时返回空数组
		// （组件保持挂载以接收 ui6Search，App 切到 view=search 后即显出这张卡）；
		// 设置子页要音源管理（sourcesCard + manageCard）。
		var section = this.props && this.props.section ? this.props.section : '';
		if (section === 'results') return (this.props && this.props.active === false) ? [] : [resultsCard];
		if (section === 'manage') return [sourcesCard, manageCard];
		return ([sourcesCard, resultsCard, manageCard]);
	}
}
