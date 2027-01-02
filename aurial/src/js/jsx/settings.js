import { h, Component } from 'preact';
import {APP_VERSION, UPSTREAM_URL, UPSTREAM_LABEL, REPO_URL, REPO_LABEL, LICENSE_NAME} from '../version'
import Subsonic from '../subsonic'
import {UniqueID} from '../util'
import {Messages} from './app'
import {Prompt} from './common'
import {t, getLanguage, setLanguage, languages} from '../i18n'
// G3 代流基址：键与默认值字符串由 sources.js 定义（基址只存 localStorage，代码逻辑不写死地址）
import {RELAY_KEY, RELAY_DEFAULT_BASE} from './sources'
// Step 3：下载目录（服务端 .mpd/aurmpd-download-dirs.json，跨设备共享）
import {fetchDownloadDirs, saveDownloadDirs} from './downloadStore'
// 端口设置卡：保存端口（服务端 .mpd/aurmpd-settings.json，写入 + 重启生效）
import {fetchPort, savePort, validatePort, PORT_DEFAULT} from './settingsStore'
import {fetchCache, saveCache, validateCache, CACHE_MIN, CACHE_MAX} from './cacheStore'
import {fetchLocalLibrary, saveLocalLibrary, fetchDirs} from './localLibraryStore'
// B8 能力自报 + B6 书签（2027-01-01）：取数封装各自一个文件（照 settingsStore.js 的形状），
// 本文件保持 0 个 fetch 调用点（settings.test.js 有 fetch 调用点计数锁）
import {fetchCapabilities, capabilityRows} from './capabilityStore'
import {fetchBookmarks, addBookmark, deleteBookmark} from './bookmarkStore'
// 未识别类型的 WS 消息由 player.js 广播为 "mpdMessage" 事件（见文件头注释），
// 自动启停开关通过它接收 type=autostart 的回包（WS 协议词汇常量表见 ../wsProtocol.js）
import {sendCommand, socket} from '../mpdws'
import {EVENTS} from '../wsProtocol.js'

const TEST_UNTESTED = 0;
const TEST_BUSY = 1;
const TEST_SUCCESS = 2;
const TEST_FAILED = 3;

// B4 交叉淡变预设（发给 MPD_API_TOGGLE_CROSSFADE 的值，逐字 = 单位与服务端一致，见 render 处注释）
const CROSSFADE_PRESETS = [0, 2000, 5000, 10000];

export default class Settings extends Component {

	state = {
		url: this.props.subsonic.url,
		user: this.props.subsonic.user,
		password: '',
		notifications: localStorage.getItem('notifications') === 'true',
		backgroundArt: localStorage.getItem('backgroundArt') === 'true',
		trackBuffer: localStorage.getItem('trackBuffer') || '0',
		relayBase: localStorage.getItem(RELAY_KEY) || RELAY_DEFAULT_BASE,
		relayBaseBad: false,
		testState: TEST_UNTESTED,
		lang: getLanguage(),
		// 开机自启由服务端说了算：supported=null 表示还没问到（先不渲染）
		autostartSupported: null,
		autostartEnabled: false,
		autostartPending: false,
		// 音频输出（扬声器）同样以服务端为准：supported=null 表示还没问到（先不渲染）
		audioSupported: null,
		audioCanSet: false,
		audioCurrent: '',
		audioDevices: [],
		audioPending: false,
		// Step 3：下载目录（服务端保存，多设备共享）
		downloadDirs: [],
		downloadDefault: '',
		newDir: '',
		dirError: '',
		// 端口设置卡：saved=文件里存的，effective=本进程真正在听的口，两者不等 ⇒ 红字提示重启
		portSaved: 0,
		portEffective: 0,
		portInput: '',
		portBad: false,
		portMsg: '',
		// 缓存上限块（2027-01-01，前端半边）：cacheKnown=GET /api/settings/cache 探到端点才渲染，
		// 探不到（404/网络拒绝/形状不认识）整块不出现，不写错误文案、不弹提示。
		cacheKnown: false,
		cacheMax: 0,
		cacheInput: '',
		cacheBad: false,
		cacheMsg: '',
		// 本地曲库目录（2.0.0）：探到 GET /api/settings/local-library 才渲染这一块
		// 2.0.0 settings sub-pages (tabs)
		settingsTab: 'general',
		localLibKnown: false,
		localLibDir: '',
		localLibEffective: '',
		localLibDefault: '',
		localLibExists: false,
		localLibInput: '',
		localLibBad: false,
		localLibMsg: '',
		// 2.0.0 目录选择器（GET /api/fs/dirs）：打开后列子目录，点「选择此目录」即保存
		dirBrowserOpen: false,
		dirBrowserPath: '',
		dirBrowserParent: '',
		dirBrowserRoots: [],
		dirBrowserDirs: [],
		dirBrowserErr: '',
		// B1 出声设备（MPD 输出）：名字与开/关分两条广播来，合并后一行一路；空数组 ⇒ 空态文案
		outputs: [],
		// B4 交叉淡变：crossfade=服务端 state 广播里的真值（秒），crossfadePending=最后一次点下的预设
		crossfade: null,
		crossfadePending: null,
		// B8 能力自报：GET /api/capabilities 的原文，纯展示（本地不拼列表）
		capabilities: null,
		capabilityError: '',
		// B6 书签：服务端 GET /api/bookmark 的列表 + 当前播放（songchange 带来，用来「收藏当前播放」）
		bookmarks: [],
		bookmarksError: '',
		current: null
	};

	constructor(props, context) {
		super(props, context);
		this._dead = false;

		this.save = this.save.bind(this);
		this.change = this.change.bind(this);
		this.demo = this.demo.bind(this);
		this.test = this.test.bind(this);
		this.changeLanguage = this.changeLanguage.bind(this);
		this.receive = this.receive.bind(this);
		this.toggleAutostart = this.toggleAutostart.bind(this);
		this.queryAutostart = this.queryAutostart.bind(this);
		this.queryAudioDevices = this.queryAudioDevices.bind(this);
		this.changeAudioDevice = this.changeAudioDevice.bind(this);
		this.refreshAudio = this.refreshAudio.bind(this);
		this.applyAudioDevice = this.applyAudioDevice.bind(this);
		// Step 3：下载目录
		this.loadDownloadDirs = this.loadDownloadDirs.bind(this);
		this.onNewDirInput = this.onNewDirInput.bind(this);
		this.addDownloadDir = this.addDownloadDir.bind(this);
		this.setDefaultDir = this.setDefaultDir.bind(this);
		this.removeDownloadDir = this.removeDownloadDir.bind(this);
		this.persistDownloadDirs = this.persistDownloadDirs.bind(this);
		// 端口设置卡
		this.loadPort = this.loadPort.bind(this);
		this.onPortInput = this.onPortInput.bind(this);
		this.savePortClick = this.savePortClick.bind(this);
		// B1 / B4
		this.queryOutputs = this.queryOutputs.bind(this);
		this.mergeOutputs = this.mergeOutputs.bind(this);
		this.toggleOutput = this.toggleOutput.bind(this);
		this.setCrossfade = this.setCrossfade.bind(this);
		this.installStateListener = this.installStateListener.bind(this);
		this.removeStateListener = this.removeStateListener.bind(this);
		// B8 / B6
		this.loadLocalLibrary = this.loadLocalLibrary.bind(this);
		this.onLocalLibInput = this.onLocalLibInput.bind(this);
		this.saveLocalLibClick = this.saveLocalLibClick.bind(this);
		this.openDirBrowser = this.openDirBrowser.bind(this);
		this.loadDirBrowser = this.loadDirBrowser.bind(this);
		this.closeDirBrowser = this.closeDirBrowser.bind(this);
		this.dirBrowserUp = this.dirBrowserUp.bind(this);
		this.dirBrowserRoot = this.dirBrowserRoot.bind(this);
		this.dirBrowserEnter = this.dirBrowserEnter.bind(this);
		this.dirBrowserChoose = this.dirBrowserChoose.bind(this);
		this.loadCapabilities = this.loadCapabilities.bind(this);
		this.loadBookmarks = this.loadBookmarks.bind(this);
		this.saveCurrentBookmark = this.saveCurrentBookmark.bind(this);
		this.deleteBookmarkRow = this.deleteBookmarkRow.bind(this);
		this.playBookmarkRow = this.playBookmarkRow.bind(this);

		// B1 合并缓存（不进 state：只有合并结果变化时才渲染，避免每秒一条 outputs 广播白渲染）
		this.outputOrder = [];
		this.outputNames = {};
		this.outputEnabled = {};
		this.outputRowsKey = '';

		this._eventSub = {
			subscriber: this,
			event: ["mpdMessage", "songchange"]
		};
		props.events.subscribe(this._eventSub);
	}

	/* 卸载后所有异步回调的 setState 一律忽略（Preact 10 静默丢弃，但避免旧请求
	 * 回调改写已卸载组件的 state / 触发额外工作）。 */
	setState(patch, cb) {
		if (this._dead) return;
		return Component.prototype.setState.call(this, patch, cb);
	}

	componentDidMount() {
		// 设置页在应用启动时就已挂载（标签页只是被 CSS 隐藏），所以这里先查一次，
		// 再在每次点开设置标签时重查，保证看到的是服务端当前值
		this.queryAutostart();
		this.queryAudioDevices();
		this.queryOutputs();
		this.loadDownloadDirs();
		this.loadPort();
		// 缓存上限块：先探端点，探不到就不渲染（GET 只在挂载时发一次，不在渲染路径里）
		this.loadCache();
		// 2.0.0 本地曲库目录：同样先探端点
		this.loadLocalLibrary();
		// B8/B6：打开设置页就看到服务端当前申报与当前书签列表（服务端是唯一真相）
		this.loadCapabilities();
		this.loadBookmarks();
		this.installStateListener();
		this.autostartTab = document.querySelector('a.item[data-tab="settings"]');
		if (this.autostartTab) {
			this.autostartTabHandler = () => { this.queryAutostart(); this.queryAudioDevices(); this.queryOutputs(); };
			this.autostartTab.addEventListener('click', this.autostartTabHandler);
		}
	}

	componentWillUnmount() {
		this._dead = true;
		this.clearAutostartTimer();
		this.clearAudioTimer();
		this.removeStateListener();
		if (this.autostartTab && this.autostartTabHandler) {
			this.autostartTab.removeEventListener('click', this.autostartTabHandler);
		}
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	clearAutostartTimer() {
		if (this.autostartTimer) {
			clearTimeout(this.autostartTimer);
			this.autostartTimer = null;
		}
	}

	queryAutostart() {
		sendCommand(EVENTS.MPD_API_GET_AUTOSTART);
	}

	receive(event) {
		if (event.event == "mpdMessage") this.mpdMessage(event.data);
		// B6：书签「收藏当前播放」用当前曲目，与播放条同源 = tracklist.js 广播的 songchange
		else if (event.event == "songchange") this.setState({current: event.data});
	}

	// 服务端回包：type=autostart，data:{supported,enabled}
	//            type=audio_devices，data:{...}
	//            type=outputnames，data:{"<输出id>":"<名字>"}      （B1，名字）
	//            type=outputs，    data:{"<输出id>":<0|1>}        （B1，开/关）
	mpdMessage(msg) {
		if (!msg) return;
		if (msg.type == EVENTS.AUTOSTART && msg.data) {
			this.clearAutostartTimer();
			// 以服务端回包校正 UI（SET 之后也走这里）
			this.setState({
				autostartSupported: !!msg.data.supported,
				autostartEnabled: !!msg.data.enabled,
				autostartPending: false
			});
		} else if (msg.type == EVENTS.AUDIO_DEVICES && msg.data) {
			this.audioMessage(msg.data);
		} else if (msg.type == EVENTS.OUTPUTNAMES && msg.data) {
			// B1：GET_OUTPUTS 的回包只有名字（src/mpd_client.c:887-889 → mpd_put_outputs(buf,1)）
			this.mergeOutputs(msg.data, 'name');
		} else if (msg.type == EVENTS.OUTPUTS && msg.data) {
			// B1：开/关由每秒 poll 全量广播（src/mpd_client.c:1359-1360 → mpd_put_outputs(buf,0)）
			this.mergeOutputs(msg.data, 'enabled');
		} else if (msg.type == 'error' && this.state.audioPending) {
			// 应用失败：回显服务端给的原因，不静默
			this.clearAudioTimer();
			this.setState({audioPending: false});
			var detail = msg.data;
			if (typeof detail !== 'string') {
				if (detail && typeof detail.message === 'string') detail = detail.message;
				else detail = t('download.unknown');
			}
			Messages.message(this.props.events,
				t('settings.audioFailedDetail', {error: detail}), "error", "warning sign");
		}
	}

	// ---- 音频输出设备 ----

	clearAudioTimer() {
		if (this.audioTimer) {
			clearTimeout(this.audioTimer);
			this.audioTimer = null;
		}
	}

	queryAudioDevices() {
		sendCommand(EVENTS.MPD_API_GET_AUDIO_DEVICES);
	}

	changeAudioDevice(e) {
		this.setState({audioCurrent: e.target.value});
	}

	refreshAudio(e) {
		if (e) e.preventDefault();
		this.queryAudioDevices();
	}

	applyAudioDevice(e) {
		if (e) e.preventDefault();
		if (!this.state.audioCanSet || this.state.audioPending) return;

		this.setState({audioPending: true});
		sendCommand(EVENTS.MPD_API_SET_AUDIO_DEVICE + ',' + this.state.audioCurrent);

		// 没有回包/失败时不静默：给可见提示
		this.clearAudioTimer();
		this.audioTimer = setTimeout(function() {
			this.audioTimer = null;
			this.setState({audioPending: false});
			Messages.message(this.props.events, t('settings.audioFailed'), "error", "warning sign");
		}.bind(this), 20000);
	}

	// 服务端回包：type=audio_devices，data:{supported,current,canSet,devices[]}
	audioMessage(data) {
		var devices = Array.isArray(data.devices) ? data.devices : [];
		var current = data.current || '';
		var known = devices.some(function(d) { return d.id === current; });
		var wasPending = this.state.audioPending;

		if (!known && devices.length) current = devices[0].id;

		this.clearAudioTimer();
		this.setState({
			audioSupported: !!data.supported,
			audioCanSet: !!data.canSet,
			audioDevices: devices,
			audioCurrent: current,
			audioPending: false
		});

		if (wasPending) {
			// 这是「应用」的回包：给反馈，并按需求重新查询一次校准实际状态
			Messages.message(this.props.events, t('settings.audioApplied'), "success", "volume up");
			this.queryAudioDevices();
		}
	}

	/* ---- B1 出声设备（MPD 输出）开关 ---- */

	queryOutputs() {
		sendCommand(EVENTS.MPD_API_GET_OUTPUTS);
	}

	// 合并两条广播：type=outputnames 给名字、type=outputs 给开/关，谁先到都能先把这一路列出来。
	// 形状（src/mpd_client.c:1485-1513）：data 是 { "<id>": 值 } 的映射，不是数组。
	mergeOutputs(part, field) {
		if (!part) return;

		var ids = Object.keys(part);
		for (var i = 0; i < ids.length; i++) {
			var id = String(ids[i]);
			if (this.outputOrder.indexOf(id) < 0) this.outputOrder.push(id);
			if (field == 'name') this.outputNames[id] = String(part[ids[i]]);
			else this.outputEnabled[id] = (Number(part[ids[i]]) === 1);
		}

		var list = [];
		for (var j = 0; j < this.outputOrder.length; j++) {
			var oid = this.outputOrder[j];
			list.push({
				id: oid,
				name: (this.outputNames[oid] != null ? this.outputNames[oid] : '#' + oid),
				enabled: (this.outputEnabled[oid] === true)
			});
		}

		// 开/关随 poll 每秒全量广播一条 ⇒ 内容没变就不渲染
		var key = this.rowsKey(list);
		if (key === this.outputRowsKey) return;
		this.outputRowsKey = key;
		this.setState({outputs: list});
	}

	rowsKey(list) {
		var parts = [];
		for (var i = 0; i < list.length; i++) {
			parts.push(list[i].id + ':' + list[i].name + (list[i].enabled ? ':1' : ':0'));
		}
		return parts.join('|');
	}

	toggleOutput(o) {
		if (!o) return;
		var next = (o.enabled ? 0 : 1);
		sendCommand(EVENTS.MPD_API_TOGGLE_OUTPUT + ',' + o.id + ',' + next);

		// 服务端不即时回显 enabled（开/关每秒才广播一条），先本地翻转显示，下一条 outputs 广播会校正
		var list = (this.state.outputs || []).map(function (row) {
			if (row.id !== o.id) return row;
			return {id: row.id, name: row.name, enabled: (next === 1)};
		});
		this.outputRowsKey = this.rowsKey(list);
		this.setState({outputs: list});
	}

	/* ---- B4 交叉淡变 ---- */

	setCrossfade(ms) {
		// 服务端是设值不是翻转（src/mpd_client.c:883-885：mpd_run_crossfade(毫秒)）
		sendCommand(EVENTS.MPD_API_TOGGLE_CROSSFADE + ',' + ms);
		this.setState({crossfadePending: ms});
	}

	// 当前值取服务端 state 广播里的 data.crossfade（src/mpd_client.c:1450,1458）。
	// 这条广播在 player.js 里转成 "mpdstatus" 事件，而 render.test.js 锁死了 mpdstatus 的
	// 订阅者数量（6 个，C-10 渲染守卫）⇒ 这里照 player.js 的写法直接挂 socket 监听，不进事件总线。
	installStateListener() {
		if (this._onSocketMessage) return;
		this._onSocketMessage = function (event) {
			var msg = null;
			try { msg = JSON.parse(event.data); } catch (e) { return; }
			if (!msg || msg.type != EVENTS.STATE || !msg.data) return;
			var cf = Number(msg.data.crossfade);
			if (isNaN(cf)) return;
			var pending = this.state.crossfadePending;
			if (cf === this.state.crossfade && (pending === null || pending === undefined)) return;
			if (cf === this.state.crossfade && Math.round(cf * 1000) !== pending) return;
			var next = {crossfade: cf};
			/* 只有服务端回显值等于刚点的预设(ms)时才清 pending；任意 1Hz STATE
			 * 广播（其它播放状态变化）不能提前把等待态清掉。 */
			if (pending === null || pending === undefined || Math.round(cf * 1000) === pending)
				next.crossfadePending = null;
			this.setState(next);
		}.bind(this);
		socket.addEventListener('message', this._onSocketMessage);
	}

	removeStateListener() {
		if (this._onSocketMessage) {
			socket.removeEventListener('message', this._onSocketMessage);
			this._onSocketMessage = null;
		}
	}

	/* ---- B8 能力自报 / B6 书签（2027-01-01）---- */

	loadCapabilities() {
		var self = this;
		fetchCapabilities().then(function (caps) {
			self.setState({capabilities: caps, capabilityError: ''});
		}, function (err) {
			self.setState({capabilityError: (err && err.message) ? err.message : String(err)});
		});
	}

	loadBookmarks() {
		var self = this;
		fetchBookmarks().then(function (rows) {
			self.setState({bookmarks: rows, bookmarksError: ''});
		}, function (err) {
			self.setState({bookmarksError: (err && err.message) ? err.message : String(err)});
		});
	}

	/* 「收藏当前播放为书签」：当前曲目来自 songchange（tracklist.js 广播，与播放条同源） */
	saveCurrentBookmark() {
		var self = this;
		var track = this.state.current;
		if (!track || !track.url) {
			Messages.message(this.props.events, t('settings.bookmarkSaveNone'), 'info', 'info circle');
			return;
		}
		addBookmark(track).then(function (rows) {
			self.setState({bookmarks: rows, bookmarksError: ''});
			Messages.message(self.props.events, t('settings.bookmarkSaved'), 'success', 'checkmark');
		}, function (err) {
			var detail = (err && err.message) ? err.message : String(err);
			self.setState({bookmarksError: detail});
			Messages.message(self.props.events,
				t('settings.bookmarkSaveFailed', {error: detail}), 'error', 'warning sign');
		});
	}

	deleteBookmarkRow(row) {
		var self = this;
		if (!row || !row.id) return;
		deleteBookmark(row.id).then(function (rows) {
			self.setState({bookmarks: rows, bookmarksError: ''});
			Messages.message(self.props.events, t('settings.bookmarkDeleted'), 'success', 'checkmark');
		}, function (err) {
			var detail = (err && err.message) ? err.message : String(err);
			self.setState({bookmarksError: detail});
			Messages.message(self.props.events,
				t('settings.bookmarkDeleteFailed', {error: detail}), 'error', 'warning sign');
		});
	}

	/* 点一行 = 现有队列 API：发 playerEnqueue ADDPLAY，由 player.js 走 POST /api/queue/add/play；
	   本文件不新增 fetch 调用点（settings.test.js 的 fetch 计数锁） */
	playBookmarkRow(row) {
		if (!row || !row.url) return;
		if (this.props.events) {
			this.props.events.publish({
				event: 'playerEnqueue',
				data: {action: 'ADDPLAY', tracks: [{
					artist: row.artist, album: row.album, title: row.title,
					url: row.url, source: row.source, duration: row.duration
				}]}
			});
		}
	}

	toggleAutostart(e) {
		var next = e.target.checked;
		// 先按点击结果显示，等服务端回包再校正
		this.setState({autostartEnabled: next, autostartPending: true});
		sendCommand(EVENTS.MPD_API_SET_AUTOSTART + ',' + (next ? 1 : 0));

		// 没有回包/失败时不静默：给可见提示并回到原值
		this.clearAutostartTimer();
		this.autostartTimer = setTimeout(function() {
			this.autostartTimer = null;
			this.setState({autostartEnabled: !next, autostartPending: false});
			Messages.message(this.props.events, t('settings.autostartFailed'), "error", "warning sign");
		}.bind(this), 5000);
	}

	// Language switches instantly (no Save needed) and is persisted by i18n.
	changeLanguage(e) {
		var lang = setLanguage(e.target.value);
		this.setState({lang: lang});
	}

	save(e) {
		e.preventDefault();

		// G3 代流基址先校验：非法时整次保存都不做（不能先写别的项/报“已保存”）
		var relayBase = String(this.state.relayBase || '').trim();
		if (!/^(\/|https?:\/\/)/.test(relayBase)) {
			this.setState({relayBaseBad: true});
			Messages.message(this.props.events, t('settings.relayBadBase'), "error", "warning sign");
			return;
		}

		localStorage.setItem('url', this.state.url);
		localStorage.setItem('username', this.state.user);

		if (this.state.password !== '') {
			var salt = UniqueID();
			localStorage.setItem('token', Subsonic.createToken(this.state.password, salt));
			localStorage.setItem('salt', salt);
		}

		localStorage.setItem('notifications', this.state.notifications);
		localStorage.setItem('backgroundArt', this.state.backgroundArt);
		localStorage.setItem('trackBuffer', this.state.trackBuffer);
		localStorage.setItem(RELAY_KEY, relayBase);
		this.setState({relayBase: relayBase, relayBaseBad: false});

		Messages.message(this.props.events, t('settings.saved'), "success", "Save");

		// reload app with new settings
		var subsonic = new Subsonic(
			localStorage.getItem('url'),
			localStorage.getItem('username'),
			localStorage.getItem('token'),
			localStorage.getItem('salt'),
			this.props.subsonic.version,
			this.props.subsonic.appName
		);

		// publish new settings to negate need to reload the page - App consumes these
		this.props.events.publish({event: "appSettings",
			data: {
				subsonic: subsonic,
				trackBuffer: localStorage.getItem('trackBuffer')
			}
		});
	}

	demo(e) {
		e.preventDefault();
		this.demoPrompt.show(function(approve) {
			if (!approve) return;

			this.setState({
				url: "http://demo.subsonic.org",
				user: "guest",
				password: "guest"
			});

		}.bind(this));
	}

	test(e) {
		e.preventDefault();

		var salt = UniqueID();

		var subsonic = new Subsonic(
			this.state.url,
			this.state.user,
			Subsonic.createToken(this.state.password, salt),
			salt,
			this.props.subsonic.version,
			this.props.subsonic.appName
		);

		this.setState({testState: TEST_BUSY});

		subsonic.ping({
			success: function(data) {
				if (data.status === "ok") {
					this.setState({testState: TEST_SUCCESS});
					Messages.message(this.props.events, t('settings.testSuccess'), "success", "plug");
				} else {
					console.log(data.error);
					this.setState({testState: TEST_FAILED});
					Messages.message(this.props.events, data.error.message, "error", "plug");
				}
			}.bind(this),
			error: function(err) {
				this.setState({testState: TEST_FAILED});
				Messages.message(this.props.events, t('settings.testFailed', {error: err.message}), "error", "plug");
			}.bind(this)
		});
	}

	change(e) {
		switch (e.target.name) {
			case "url": this.setState({url: e.target.value}); break;
			case "user": this.setState({user: e.target.value}); break;
			case "password": this.setState({password: e.target.value}); break;
			case "notifications": this.setState({notifications: e.target.checked}); break;
			case "backgroundArt": this.setState({backgroundArt: e.target.checked}); break;
			case "trackBuffer": this.setState({trackBuffer: e.target.value}); break;
			case "relayBase": this.setState({relayBase: e.target.value}); break;
		}

		this.setState({testState: TEST_UNTESTED});
	}

	/* ---------------- Step 3：下载目录（服务端保存，改动即 POST） ---------------- */

	loadDownloadDirs() {
		var self = this;
		fetchDownloadDirs().then(function (cfg) {
			self.setState({
				downloadDirs: cfg.dirs || [],
				downloadDefault: cfg.default || '',
				dirError: ''
			});
		}, function (err) {
			self.setState({dirError: t('download.dirsLoadFailed', {error: err && err.message ? err.message : String(err)})});
		});
	}

	onNewDirInput(e) {
		this.setState({newDir: e.target.value, dirError: ''});
	}

	persistDownloadDirs(dirs, def) {
		var self = this;
		this.setState({dirError: ''});
		return saveDownloadDirs({dirs: dirs, default: def}).then(function () {
			self.setState({downloadDirs: dirs, downloadDefault: def});
			return true;
		}, function (err) {
			self.setState({dirError: t('download.dirsSaveFailed', {error: err && err.message ? err.message : String(err)})});
			return false;
		});
	}

	addDownloadDir() {
		var path = String(this.state.newDir || '').trim();
		if (path === '') {
			this.setState({dirError: t('download.dirEmpty')});
			return;
		}
		var dirs = (this.state.downloadDirs || []).slice();
		var dup = false;
		for (var i = 0; i < dirs.length; i++) {
			if (dirs[i] && dirs[i].path === path) { dup = true; break; }
		}
		if (dup) {
			this.setState({dirError: t('download.dirDup')});
			return;
		}
		var id = 'd' + Date.now().toString(36) + Math.floor(Math.random() * 1000);
		dirs.push({id: id, path: path});
		var def = this.state.downloadDefault || path;
		this.setState({newDir: ''});
		this.persistDownloadDirs(dirs, def);
	}

	setDefaultDir(path) {
		if (!path || path === this.state.downloadDefault) return;
		this.persistDownloadDirs((this.state.downloadDirs || []).slice(), path);
	}

	removeDownloadDir(path) {
		var dirs = (this.state.downloadDirs || []).filter(function (d) { return d && d.path !== path; });
		var def = this.state.downloadDefault;
		if (def === path) def = dirs.length ? dirs[0].path : '';
		this.persistDownloadDirs(dirs, def);
	}

	/* ---------------- 端口设置（写入 + 重启生效；校验以服务端 src/http_server.cpp 同一规则为准） ---------------- */

	loadPort() {
		var self = this;
		fetchPort().then(function (p) {
			var saved = (p && typeof p.saved === 'number' && p.saved > 0) ? p.saved : 0;
			var eff = (p && typeof p.effective === 'number' && p.effective > 0) ? p.effective : 0;
			self.setState({
				portSaved: saved,
				portEffective: eff,
				// 预填：有保存值用保存值，没有就用当前生效值
				portInput: String(saved > 0 ? saved : eff),
				portBad: false,
				portMsg: ''
			});
		}, function (err) {
			self.setState({portBad: true, portMsg: t('settings.portLoadFailed', {error: err && err.message ? err.message : String(err)})});
		});
	}

	onPortInput(e) {
		this.setState({portInput: e.target.value, portBad: false, portMsg: ''});
	}

	savePortClick() {
		var self = this;
		var bad = validatePort(this.state.portInput);
		if (bad !== '') {
			// 校验不过：只写红字，不发请求
			this.setState({portBad: true, portMsg: t(bad)});
			return;
		}
		var port = parseInt(String(this.state.portInput).trim(), 10);
		savePort(port).then(function (r) {
			var eff = (r && typeof r.effective === 'number' && r.effective > 0) ? r.effective : self.state.portEffective;
			self.setState({portSaved: port, portEffective: eff, portBad: false, portMsg: ''});
			Messages.message(self.props.events, t('settings.saved'), "success", "Save");
		}, function (err) {
			self.setState({portBad: true, portMsg: t('settings.portSaveFailed', {error: err && err.message ? err.message : String(err)})});
		});
	}

	/* ---------------- 缓存上限（前端半边；端点探不到就整块不渲染，见 cacheStore.js） ---------------- */

	loadCache() {
		var self = this;
		fetchCache().then(function (c) {
			if (!c || c.supported !== true) {
				/* 端点不存在/形状不认识：保持 cacheKnown=false ⇒ 整块不出现，不写任何错误文案 */
				return;
			}
			var n = (typeof c.max === 'number' && isFinite(c.max) && c.max > 0) ? Math.floor(c.max) : 0;
			self.setState({cacheKnown: true, cacheMax: n, cacheInput: String(n > 0 ? n : CACHE_MIN), cacheBad: false, cacheMsg: ''});
		}, function () {
			/* fetchCache 自己把失败折叠成 supported:false；这里的拒绝只兜底，不显示 */
		});
	}

	onCacheInput(e) {
		this.setState({cacheInput: e.target.value, cacheBad: false, cacheMsg: ''});
	}

	saveCacheClick() {
		var self = this;
		var bad = validateCache(this.state.cacheInput);
		if (bad !== '') {
			// 前端拦下：只写红字，不发请求
			this.setState({cacheBad: true, cacheMsg: t(bad, {min: CACHE_MIN, max: CACHE_MAX})});
			return;
		}
		var n = parseInt(String(this.state.cacheInput).trim(), 10);
		saveCache(n).then(function (r) {
			var echo = (r && typeof r.max === 'number' && isFinite(r.max) && r.max > 0) ? Math.floor(r.max) : n;
			self.setState({cacheMax: echo, cacheInput: String(echo), cacheBad: false, cacheMsg: ''});
			Messages.message(self.props.events, t('settings.saved'), "success", "Save");
		}, function (err) {
			self.setState({cacheBad: true, cacheMsg: t('settings.cacheSaveFailed', {error: err && err.message ? err.message : String(err)})});
		});
	}

	/* ---------------- 本地曲库目录（2.0.0；端点探不到就整块不渲染） ---------------- */

	loadLocalLibrary() {
		var self = this;
		fetchLocalLibrary().then(function (c) {
			if (!c || c.supported !== true) return;
			self.setState({
				localLibKnown: true,
				localLibDir: c.dir || '',
				localLibEffective: c.effective || '',
				localLibDefault: c.defaultDir || '',
				localLibExists: !!c.exists,
				localLibInput: c.dir || '',
				localLibBad: false,
				localLibMsg: ''
			});
		}, function () {});
	}

	onLocalLibInput(e) {
		this.setState({localLibInput: e.target.value, localLibBad: false, localLibMsg: ''});
	}

	saveLocalLibClick() {
		this.saveLocalLibraryPath(this.state.localLibInput);
	}

	saveLocalLibraryPath(input) {
		var self = this;
		saveLocalLibrary(input).then(function (r) {
			var dir = (r && typeof r.dir === 'string') ? r.dir : '';
			var eff = (r && typeof r.effective === 'string') ? r.effective : dir;
			self.setState({
				localLibDir: dir,
				localLibEffective: eff,
				localLibDefault: (r && typeof r['default'] === 'string') ? r['default'] : self.state.localLibDefault,
				localLibExists: !!(r && r.exists),
				localLibInput: dir,
				localLibBad: false,
				localLibMsg: ''
			});
			Messages.message(self.props.events, t('settings.saved'), "success", "Save");
		}, function (err) {
			self.setState({localLibBad: true, localLibMsg: t('settings.localLibrarySaveFailed', {error: err && err.message ? err.message : String(err)})});
		});
	}

	/* ---------------- 目录选择器（2.0.0） ---------------- */

	openDirBrowser() {
		var start = String(this.state.localLibInput || this.state.localLibEffective || '').trim();
		this.setState({dirBrowserOpen: true, dirBrowserErr: ''});
		this.loadDirBrowser(start);
	}

	loadDirBrowser(path) {
		var self = this;
		fetchDirs(path).then(function (r) {
			if (!r || r.supported !== true) {
				self.setState({dirBrowserOpen: false, dirBrowserErr: ''});
				return;
			}
			self.setState({
				dirBrowserPath: r.path,
				dirBrowserParent: r.parent || '',
				dirBrowserRoots: r.roots || [],
				dirBrowserDirs: r.dirs || [],
				dirBrowserErr: ''
			});
		}, function (err) {
			self.setState({dirBrowserErr: t('settings.localLibraryPickFailed', {error: err && err.message ? err.message : String(err)})});
		});
	}

	closeDirBrowser() {
		this.setState({dirBrowserOpen: false, dirBrowserErr: ''});
	}

	dirBrowserUp() {
		if (this.state.dirBrowserParent) this.loadDirBrowser(this.state.dirBrowserParent);
	}

	dirBrowserRoot(p) {
		if (p) this.loadDirBrowser(p);
	}

	dirBrowserEnter(p) {
		if (p) this.loadDirBrowser(p);
	}

	dirBrowserChoose() {
		var path = this.state.dirBrowserPath;
		if (!path) return;
		this.setState({localLibInput: path, dirBrowserOpen: false, dirBrowserErr: ''});
		this.saveLocalLibraryPath(path);
	}

	render() {
		var testIcon = "circle thin";
		switch (this.state.testState) {
			case TEST_BUSY: testIcon = "loading spinner"; break;
			case TEST_SUCCESS: testIcon = "green checkmark"; break;
			case TEST_FAILED: testIcon = "red warning sign"; break;
			default: testIcon = "circle thin";
		}

		// B4 当前值：只显服务端 state 广播回的真值（单位=秒，服务端不回显毫秒）
		var cfVal = (typeof this.state.crossfade === 'number') ? this.state.crossfade : null;
		var cfLabel = (cfVal === null) ? t('settings.cfUnknown')
			: (cfVal === 0 ? t('settings.cfOff') : t('settings.cfSec', {sec: cfVal}));

		return (
			<div className="ui basic segment">
				<form className="ui form" onSubmit={this.save}>
					<div className="ui6-settings-tabs" role="tablist">
						{[['general', 'settings.tabGeneral'], ['playback', 'settings.tabPlayback'], ['library', 'settings.tabLibrary'], ['sources', 'settings.tabSources'], ['service', 'settings.tabService'], ['subsonic', 'settings.tabSubsonic']].map(function (tab) {
							var active = this.state.settingsTab === tab[0];
							return (
								<button key={tab[0]} type="button" role="tab" aria-selected={active ? 'true' : 'false'}
									className={'ui6-settings-tab' + (active ? ' active' : '')}
									data-settings-tab={tab[0]}
									onClick={function () { this.setState({settingsTab: tab[0]}); }.bind(this)}>
									{t(tab[1])}
								</button>
							);
						}.bind(this))}
					</div>
					<div className={"ui6-settings-section" + (this.state.settingsTab === 'general' ? ' active' : '')} data-settings-section="lang">
					<h3 className="ui dividing header">
						{t('settings.language')}
					</h3>
					<div className="field">
						<select name="lang" onChange={this.changeLanguage} value={this.state.lang}>
							{languages.map(function(language) {
								return <option key={language.code} value={language.code}>{language.label}</option>;
							})}
						</select>
					</div>

					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'subsonic' ? ' active' : '')} data-settings-section="subsonic">
					<h3 className="ui dividing header">
						{t('settings.connection')}
					</h3>
					<p className="subsonic-hint">{t('settings.subsonicHint')}</p>
					<div className="field">
						<label>{t('settings.url')}</label>
						<input name="url" placeholder="http://yourname.subsonic.com" type="text" onChange={this.change} value={this.state.url} />
					</div>
					<div className="two fields">
						<div className="field">
							<label>{t('settings.username')}</label>
							<input name="user" placeholder="username" type="text" onChange={this.change} value={this.state.user} />
						</div>
						<div className="field">
							<label>{t('settings.password')} (<i>{t('settings.passwordHint')}</i>)</label>
							<input name="password" placeholder="password" type="password" onChange={this.change} value={this.state.password} />
						</div>
					</div>
					<div className="subsonic-actions">
						<button className="ui button" type="button" onClick={this.demo}>{t('settings.demo')}</button>
						<button className="ui icon button" type="button" onClick={this.test}>
							<i className={testIcon + " icon"}></i>
							{t('settings.test')}
						</button>
					</div>

					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'general' ? ' active' : '')} data-settings-section="prefs">
					<h3 className="ui dividing header">
						{t('settings.preferences')}
					</h3>
					<div className="field">
						<label>{t('settings.bufferLabel')}</label>
						<select name="trackBuffer" onChange={this.change} value={this.state.trackBuffer}>
							<option value="0">{t('settings.bufferDisabled')}</option>
							<option value="10">{t('settings.buffer10')}</option>
							<option value="30">{t('settings.buffer30')}</option>
						</select>
					</div>
					<div className="field">
						<div className="ui checkbox">
							<input name="notifications" type="checkbox" onChange={this.change} checked={this.state.notifications}/>
							<label>{t('settings.notifications')}</label>
						</div>
					</div>
					<div className="field">
						<div className="ui checkbox">
							<input name="backgroundArt" type="checkbox" onChange={this.change} checked={this.state.backgroundArt}/>
							<label>{t('settings.backgroundArt')}</label>
						</div>
					</div>
					{/* supported=false（例如 Linux 版）或还没问到回包时，这一项完全不渲染 */}
					{this.state.autostartSupported === true ? (
						<div className="field autostart-field">
							<div className={'ui checkbox' + (this.state.autostartPending ? ' autostart-pending' : '')}>
								<input name="autostart" type="checkbox" onChange={this.toggleAutostart} checked={this.state.autostartEnabled}/>
								<label>{t('settings.autostart')}</label>
							</div>
						</div>
					) : null}
					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'playback' ? ' active' : '')} data-settings-section="audio">
					{/* 音频输出设备：supported=false（未检测到设备）时整块不渲染，与「开机自启」一致；
					    canSet=false（例如 Linux）时禁用「应用」并提示手改 mpd.conf */}
					{this.state.audioSupported === true ? (
						<div className="field audio-output-field">
							<h3 className="ui dividing header">{t('settings.audioOutput')}</h3>
							<div className="audio-output-controls">
								<select className="audio-device-select" name="audioDevice" onChange={this.changeAudioDevice} value={this.state.audioCurrent} disabled={!this.state.audioCanSet}>
									{this.state.audioDevices.map(function(device) {
										return <option key={device.id} value={device.id}>{device.name}</option>;
									})}
								</select>
								<button className="ui button audio-refresh-button" type="button" onClick={this.refreshAudio} disabled={this.state.audioPending}>{t('settings.audioRefresh')}</button>
								<button className="ui blue button audio-apply-button" type="button" onClick={this.applyAudioDevice} disabled={!this.state.audioCanSet || this.state.audioPending}>{t('settings.audioApply')}</button>
							</div>
							{this.state.audioCanSet ? null : (
								<div className="ui pointing label audio-output-hint">{t('settings.audioManualHint')}</div>
							)}
						</div>
					) : null}
					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'playback' ? ' active' : '')} data-settings-section="outputs">
					{/* B1 出声设备开关（一路一行：名称 + 当前开/关 + 开关按钮）。
					    名字来自 type=outputnames（GET_OUTPUTS 的回包：mpd_client.c:887-889 → mpd_put_outputs(buf,1)），
					    开/关来自 type=outputs（每秒 poll 全量广播：:1359-1360 → mpd_put_outputs(buf,0)）；
					    两条合并，谁先到都先列出来。没有数据时只写一行空态文案，不弹窗。 */}

					<h3 className="ui dividing header outputs-header">{t('settings.outputs')}</h3>
					<div className="field outputs-field">
						{(this.state.outputs || []).length === 0 ? (
							<div className="outputs-empty">{t('settings.outputsEmpty')}</div>
						) : (this.state.outputs || []).map(function (o) {
							return (
								<div className="output-row" key={o.id} data-output-id={o.id}>
									<span className="output-name" title={o.name}>{o.name}</span>
									<span className="output-state">{o.enabled ? t('settings.outputOn') : t('settings.outputOff')}</span>
									<button className="ui mini basic button output-toggle" type="button"
										data-output-id={o.id}
										onClick={function () { this.toggleOutput(o); }.bind(this)}>{t('settings.outputToggle')}</button>
								</div>
							);
						}.bind(this))}
					</div>

					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'playback' ? ' active' : '')} data-settings-section="crossfade">
					{/* B4 交叉淡变：四个预设按钮，点哪个就发哪个值。服务端是**设值**不是翻转
					    （mpd_client.c:883-885：mpd_run_crossfade(毫秒)）；当前值取服务端 state 广播里的
					    data.crossfade（:1450,1458，单位=秒，服务端不回显毫秒）。 */}

					<h3 className="ui dividing header crossfade-header">{t('settings.crossfade')}</h3>
					<div className="field crossfade-field">
						<span className="crossfade-current">{cfLabel}</span>
						{CROSSFADE_PRESETS.map(function (ms) {
							return (
								<button className="ui mini basic button crossfade-preset" type="button"
									key={ms} data-crossfade={ms}
									onClick={function () { this.setCrossfade(ms); }.bind(this)}
								>{ms === 0 ? t('settings.cfOff') : t('settings.cfSec', {sec: (ms / 1000)})}</button>
							);
						}.bind(this))}
						{(this.state.crossfadePending === null || this.state.crossfadePending === undefined) ? null : (
							<span className="crossfade-pending">{t('settings.cfSetting', {ms: this.state.crossfadePending})}</span>
						)}
						<div className="crossfade-hint">{t('settings.crossfadeHint')}</div>
					</div>

					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'service' ? ' active' : '')} data-settings-section="port">
					{/* 2.0.1: 原右栏「输出与状态」卡并入「服务」子页 */}
					<div className="ui6-settings-embed" data-embed="output-status">{this.props.outputCard}</div>
					{/* 端口设置卡：写进服务端 .mpd/aurmpd-settings.json，重启 aurmpd 才生效（全仓只有一个 mg_http_listen 调用点，不做运行时换监听）。
					    输入框形状与上面的 Subsonic 地址逐字一致（type=text，仓库里 0 处数字输入控件，不新造控件形制）；
					    校验用 settingsStore.validatePort（1024-65535 且 != 6600，与后端同一规则），不过只写红字不发请求 */}
					<h3 className="ui dividing header">{t('settings.portSection')}</h3>
					<div className="field port-field">
						<label>{t('settings.port')}</label>
						<input name="portInput" placeholder={t('settings.portPlaceholder')} type="text"
							value={this.state.portInput} onInput={this.onPortInput} />
						<div className="port-hint">{t('settings.portHint')}</div>
						<div className="port-state">
							<span className="port-effective">{t('settings.portEffective', {port: (this.state.portEffective > 0 ? this.state.portEffective : PORT_DEFAULT)})}</span>
							<span className="port-saved">{t('settings.portSavedLabel', {port: (this.state.portSaved > 0 ? this.state.portSaved : PORT_DEFAULT)})}</span>
							<button className="ui mini blue button port-save-btn" type="button" onClick={this.savePortClick}>{t('settings.save')}</button>
						</div>
						{this.state.portBad && this.state.portMsg ? (
							<div className="ui pointing label port-error">{this.state.portMsg}</div>
						) : null}
						{(this.state.portBad === false && this.state.portSaved > 0 && this.state.portEffective > 0 && this.state.portSaved !== this.state.portEffective) ? (
							<div className="ui pointing label port-restart">{t('settings.portRestartNeeded', {saved: this.state.portSaved, effective: this.state.portEffective})}</div>
						) : null}
					</div>

					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'library' ? ' active' : '')} data-settings-section="cache">
					{/* 缓存上限块（2027-01-01，前端半边）：GET /api/settings/cache 探到才渲染。
					    服务端当前把上限写死成 CACHE_MAX_FILES（src/http_server.cpp:1937，本轮不许碰），
					    这条路由还没有 ⇒ GET 404 ⇒ 整块一个节点都不出现（不刷错、不弹提示）。
					    探到之后：数字输入 + 保存，范围 10-200（与后端常量同一口径，前端先拦，拦下不发请求）。 */}
					{this.state.cacheKnown ? (
						<div className="ui6-cache-block" data-cache-max={this.state.cacheMax}
							data-cache-min={CACHE_MIN} data-cache-upper={CACHE_MAX}>
							<h3 className="ui dividing header cache-header">{t('settings.cacheSection')}</h3>
							<div className="field cache-field">
								<label>{t('settings.cacheMax')}</label>
								<input className="cache-input" name="cacheInput" type="text"
									value={this.state.cacheInput} onInput={this.onCacheInput} />
								<div className="cache-hint">{t('settings.cacheHint', {min: CACHE_MIN, max: CACHE_MAX})}</div>
								<div className="cache-state">
									<span className="cache-current">{t('settings.cacheCurrent', {max: this.state.cacheMax})}</span>
									<button className="ui mini blue button cache-save-btn" type="button"
										onClick={this.saveCacheClick}>{t('settings.save')}</button>
								</div>
								{this.state.cacheBad && this.state.cacheMsg ? (
									<div className="ui pointing label cache-error">{this.state.cacheMsg}</div>
								) : null}
							</div>
						</div>
					) : null}
					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'library' ? ' active' : '')} data-settings-section="locallib">
					{/* 2.0.0 本地曲库目录：GET /api/settings/local-library 探到才渲染。
					    服务端保存目录并在 cache/local 建 junction，然后让 MPD 重扫曲库。 */}
					{this.state.localLibKnown ? (
						<div className="ui6-local-library-block" data-local-library-dir={this.state.localLibDir}
							data-local-library-effective={this.state.localLibEffective}>
							<h3 className="ui dividing header local-library-header">{t('settings.localLibrarySection')}</h3>
							<div className="field local-library-field">
								<label>{t('settings.localLibraryDir')}</label>
								<input className="local-library-input" name="localLibraryInput" type="text"
									placeholder={t('settings.localLibraryPlaceholder')}
									value={this.state.localLibInput} onInput={this.onLocalLibInput} />
								<button className="ui mini button local-library-browse-btn" type="button"
									onClick={this.openDirBrowser}>{t('settings.localLibraryBrowse')}</button>
								<div className="local-library-hint">{t('settings.localLibraryHint')}</div>
								<div className="local-library-state">
									<span className="local-library-current">{t('settings.localLibraryCurrent', {dir: (this.state.localLibEffective || t('settings.localLibraryDefault'))})}</span>
									<button className="ui mini blue button local-library-save-btn" type="button"
										onClick={this.saveLocalLibClick}>{t('settings.save')}</button>
								</div>
								{this.state.localLibBad && this.state.localLibMsg ? (
									<div className="ui pointing label local-library-error">{this.state.localLibMsg}</div>
								) : null}
								{this.state.dirBrowserOpen ? (
									<div className="ui6-dirbrowser" data-dirbrowser-path={this.state.dirBrowserPath}>
										<div className="dirbrowser-head">
											<span className="dirbrowser-path">{t('settings.localLibraryCurrentPath', {path: this.state.dirBrowserPath || '...'})}</span>
											<button className="ui mini button dirbrowser-up-btn" type="button" disabled={!this.state.dirBrowserParent}
												onClick={this.dirBrowserUp}>{t('settings.localLibraryUp')}</button>
											<button className="ui mini button dirbrowser-close-btn" type="button"
												onClick={this.closeDirBrowser}>×</button>
										</div>
										{this.state.dirBrowserErr ? (
											<div className="ui pointing label dirbrowser-error">{this.state.dirBrowserErr}</div>
										) : null}
										{(this.state.dirBrowserRoots || []).length > 0 ? (
											<div className="dirbrowser-roots">
												<span className="dirbrowser-roots-label">{t('settings.localLibraryRoots')}:</span>
												{(this.state.dirBrowserRoots || []).map(function (r) {
													return <button key={r} type="button" className="ui mini button dirbrowser-root-btn"
														onClick={this.dirBrowserRoot.bind(this, r)}>{r}</button>;
												}.bind(this))}
											</div>
										) : null}
										<div className="dirbrowser-list">
											{(this.state.dirBrowserDirs || []).length === 0 ? (
												<div className="dirbrowser-empty">{t('settings.localLibraryNoSubdirs')}</div>
											) : (this.state.dirBrowserDirs || []).map(function (d) {
												return <button key={d.path} type="button" className="ui mini button dirbrowser-dir-btn"
													title={d.path} onClick={this.dirBrowserEnter.bind(this, d.path)}>
													<i className="folder icon"></i>{d.name}</button>;
											}.bind(this))}
										</div>
										<div className="dirbrowser-actions">
											<button className="ui mini blue button dirbrowser-choose-btn" type="button"
												onClick={this.dirBrowserChoose}>{t('settings.localLibraryChoose')}</button>
										</div>
									</div>
								) : null}
							</div>
						</div>
					) : null}
					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'service' ? ' active' : '')} data-settings-section="cap">
					{/* B8 能力自报：GET /api/capabilities 的原文（服务端由代码事实导出），纯展示 */}
					<h3 className="ui dividing header capabilities-header">{t('settings.capabilitiesHeader')}</h3>
					<div className="field capabilities-field">
						<div className="capabilities-hint">{t('settings.capabilitiesHint')}</div>
						{this.state.capabilityError ? (
							<div className="capabilities-error">{t('settings.capabilitiesFailed', {error: this.state.capabilityError})}</div>
						) : null}
						{this.state.capabilities ? (
							<div>
								<div className="capabilities-version">
									{t('settings.capabilitiesVersion', {version: this.state.capabilities.version})}
								</div>
								<div className="capabilities-endpoints">
									<div className="capabilities-subhead">{t('settings.capEndpoints')}</div>
									{(this.state.capabilities.endpoints || []).length === 0 ? (
										<div className="capabilities-empty">{t('settings.capabilitiesEmpty')}</div>
									) : (this.state.capabilities.endpoints || []).map(function (row) {
										return (
											<div className="capability-row" key={row.method + ' ' + row.path}>
												<span className="capability-method">{row.method}</span>
												<span className="capability-path">{row.path}</span>
											</div>
										);
									})}
								</div>
								<div className="capabilities-ws">
									<div className="capabilities-subhead">{t('settings.capWsCommands')}</div>
									{(this.state.capabilities.wsCommands || []).length === 0 ? (
										<div className="capabilities-empty">{t('settings.capabilitiesWsEmpty')}</div>
									) : (this.state.capabilities.wsCommands || []).map(function (cmd) {
										return <span className="capability-ws-cmd" key={cmd}>{cmd}</span>;
									})}
								</div>
							</div>
						) : (
							<div className="capabilities-loading">{t('settings.capabilitiesLoading')}</div>
						)}
					</div>

					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'general' ? ' active' : '')} data-settings-section="bookmarks">
					{/* B6 书签：GET /api/bookmark 列表；点一行 = 现有队列 API 入队并播放；「收藏当前播放」= POST add */}
					<h3 className="ui dividing header bookmarks-header">{t('settings.bookmarksHeader')}</h3>
					<div className="field bookmarks-field">
						<button className="ui mini blue button bookmark-save-current" type="button"
							onClick={this.saveCurrentBookmark}>{t('settings.bookmarksSaveCurrent')}</button>
						<div className="bookmarks-hint">{t('settings.bookmarksHint')}</div>
						{this.state.bookmarksError ? (
							<div className="bookmarks-error">{t('settings.bookmarksFailed', {error: this.state.bookmarksError})}</div>
						) : null}
						<div className="bookmarks-list">
							{(this.state.bookmarks || []).length === 0 ? (
								<div className="bookmarks-empty">{t('settings.bookmarksEmpty')}</div>
							) : (this.state.bookmarks || []).map(function (row) {
								return (
									<div className="bookmark-row" key={row.id}>
										<button className="ui mini basic button bookmark-title" type="button"
											onClick={function () { this.playBookmarkRow(row); }.bind(this)}
											title={row.url}>{row.title}</button>
										<button className="ui mini basic red button bookmark-del" type="button"
											onClick={function () { this.deleteBookmarkRow(row); }.bind(this)}
										>{t('settings.bookmarksDelete')}</button>
									</div>
								);
							}.bind(this))}
						</div>
					</div>

					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'sources' ? ' active' : '')} data-settings-section="dldirs">
					{/* 2.0.1: 原右栏「音源 (n/20)」「在线导入脚本」两卡并入「音源」子页 */}
					<div className="ui6-settings-embed" data-embed="sources-manage">{this.props.sourcesManage}</div>
					{/* Step 3：下载目录（可保存多个，默认目录可改；改动即 POST /api/download/dirs） */}
					<h3 className="ui dividing header">{t('settings.downloadDirs')}</h3>
					<div className="field dl-dirs-field">
						<div className="dl-dirs-list">
							{(this.state.downloadDirs || []).length === 0 ? (
								<div className="dl-dirs-empty">{t('settings.downloadDirsEmpty')}</div>
							) : (this.state.downloadDirs || []).map(function (d) {
								var isDef = d.path === this.state.downloadDefault;
								return (
									<div className="dl-dir-row" key={d.id || d.path}>
										<span className="dl-dir-path" title={d.path}>{d.path}</span>
										{isDef ? <span className="dl-dir-default">{t('settings.downloadDefaultTag')}</span> : (
											<button className="ui mini basic button dl-dir-setdef" type="button"
												onClick={function () { this.setDefaultDir(d.path); }.bind(this)}>{t('settings.downloadSetDefault')}</button>
										)}
										<button className="ui mini basic red button dl-dir-del" type="button"
											onClick={function () { this.removeDownloadDir(d.path); }.bind(this)}>{t('settings.downloadDelete')}</button>
									</div>
								);
							}.bind(this))}
						</div>
						<div className="dl-dir-add">
							<input name="newDownloadDir" type="text" placeholder={t('settings.downloadDirPlaceholder')}
								value={this.state.newDir} onInput={this.onNewDirInput} />
							<button className="ui mini blue button dl-dir-add-btn" type="button"
								onClick={this.addDownloadDir}>{t('settings.downloadAdd')}</button>
						</div>
						<div className="dl-dir-hint">{t('settings.downloadDirHint')}</div>
						{this.state.dirError ? (
							<div className="ui pointing label dl-dir-error">{this.state.dirError}</div>
						) : null}
					</div>

					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'sources' ? ' active' : '')} data-settings-section="relay">
					{/* G3 代流基址：输入框形状与上面的 Subsonic 地址逐字一致；
					    在线直链播放前会被改写成 `<基址>?u=<编码后的直链>&h=<base64 头>`，
					    由代流替 mpd 注入 Referer/User-Agent（mpd 该 build 的 curl 插件无 header 项） */}
					<h3 className="ui dividing header">{t('settings.relaySection')}</h3>
					<div className="field relay-field">
						<label>{t('settings.relayBase')}</label>
						<input name="relayBase" placeholder={t('settings.relayBasePlaceholder')} type="text" onChange={this.change} value={this.state.relayBase} />
						<div className="relay-hint">{t('settings.relayHint')}</div>
						{this.state.relayBaseBad ? (
							<div className="ui pointing label relay-base-bad">{t('settings.relayBadBase')}</div>
						) : null}
					</div>

					</div>

					<div className={"ui6-settings-section" + (this.state.settingsTab === 'service' ? ' active' : '')} data-settings-section="about">
					<div className="ui section divider"></div>

					<h3 className="ui dividing header">
						{t('settings.about')}
					</h3>
					<div className="ui inverted segment about-box">
						<p><strong>{t('settings.basedOn')}:</strong> <a href={UPSTREAM_URL} target="_blank" rel="noopener">{UPSTREAM_LABEL}</a> <span className="repo-note">({t('app.upstream')})</span></p>
						<p><strong>{t('app.thisRepo')}:</strong> <a href={REPO_URL} target="_blank" rel="noopener">{REPO_LABEL}</a></p>
						<p><strong>{t('settings.version')}:</strong> {APP_VERSION} &nbsp;·&nbsp; <strong>{t('settings.license')}:</strong> {LICENSE_NAME}</p>
						<p className="repo-note">{t('settings.repoNote')}</p>
					</div>
					</div>

					{['general', 'subsonic', 'sources'].indexOf(this.state.settingsTab) >= 0 ? (
						<div className="ui6-settings-actions">
							<button className="ui blue button" type="submit">{t('settings.save')}</button>
						</div>
					) : null}
				</form>

				<Prompt ref={(r) => {this.demoPrompt = r;} } title={t('settings.demoTitle')}
					message={t('settings.demoMessage')}
					ok={t('settings.yes')} cancel={t('settings.no')} icon="red question" />
			</div>
		);
	}
}
