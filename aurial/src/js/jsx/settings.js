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
// 未识别类型的 WS 消息由 player.js 广播为 "mpdMessage" 事件（见文件头注释），
// 自动启停开关通过它接收 type=autostart 的回包（WS 协议词汇常量表见 ../wsProtocol.js）
import {sendCommand} from '../mpdws'
import {EVENTS} from '../wsProtocol.js'

const TEST_UNTESTED = 0;
const TEST_BUSY = 1;
const TEST_SUCCESS = 2;
const TEST_FAILED = 3;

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
		portMsg: ''
	};

	constructor(props, context) {
		super(props, context);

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

		this._eventSub = {
			subscriber: this,
			event: ["mpdMessage"]
		};
		props.events.subscribe(this._eventSub);
	}

	componentDidMount() {
		// 设置页在应用启动时就已挂载（标签页只是被 CSS 隐藏），所以这里先查一次，
		// 再在每次点开设置标签时重查，保证看到的是服务端当前值
		this.queryAutostart();
		this.queryAudioDevices();
		this.loadDownloadDirs();
		this.loadPort();
		this.autostartTab = document.querySelector('a.item[data-tab="settings"]');
		if (this.autostartTab) {
			this.autostartTabHandler = () => { this.queryAutostart(); this.queryAudioDevices(); };
			this.autostartTab.addEventListener('click', this.autostartTabHandler);
		}
	}

	componentWillUnmount() {
		this.clearAutostartTimer();
		this.clearAudioTimer();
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
	}

	// 服务端回包：type=autostart，data:{supported,enabled}
	//            type=audio_devices，data:{...}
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
		// G3 代流基址：以 http(s):// 或以 / 开头（同源相对，G7-S3）才收，非法就当页内红字提示，不改旧值
		var relayBase = String(this.state.relayBase || '').trim();
		if (/^(\/|https?:\/\/)/.test(relayBase)) {
			localStorage.setItem(RELAY_KEY, relayBase);
			this.setState({relayBase: relayBase, relayBaseBad: false});
		} else {
			this.setState({relayBaseBad: true});
			Messages.message(this.props.events, t('settings.relayBadBase'), "error", "warning sign");
		}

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

	render() {
		var testIcon = "circle thin";
		switch (this.state.testState) {
			case TEST_BUSY: testIcon = "loading spinner"; break;
			case TEST_SUCCESS: testIcon = "green checkmark"; break;
			case TEST_FAILED: testIcon = "red warning sign"; break;
			default: testIcon = "circle thin";
		}

		return (
			<div className="ui basic segment">
				<form className="ui form" onSubmit={this.save}>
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

					<h3 className="ui dividing header">
						{t('settings.connection')}
					</h3>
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
										<button className="ui blue button" type="submit">{t('settings.save')}</button>
					<button className="ui button" onClick={this.demo}>{t('settings.demo')}</button>
					<button className="ui icon button" onClick={this.test}>
						<i className={testIcon + " icon"}></i>
						{t('settings.test')}
					</button>
				</form>

				<Prompt ref={(r) => {this.demoPrompt = r;} } title={t('settings.demoTitle')}
					message={t('settings.demoMessage')}
					ok={t('settings.yes')} cancel={t('settings.no')} icon="red question" />
			</div>
		);
	}
}
