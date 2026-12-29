import { h, Component } from 'preact';
import {UniqueID} from '../util'
import {t} from '../i18n'
import {LxHost, parseScriptHeader, MAX_SCRIPT_LENGTH} from './lxhost'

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
 */

const STORAGE_KEY = 'lxSources';   // 逐条音源记录（含脚本正文，仅存浏览器本地）
const UI_KEY = 'lxSourcesUi';      // 启用状态与顺序（与记录分离，便于按 id 匹配）
const MAX_SOURCES = 20;            // 产品约定：最多 20 个已导入源（界面层拦截）
const LOG_LIMIT = 50;

const ONLINE_URL_RX = /^https?:\/\//;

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

export default class Sources extends Component {

	state = {
		records: [],       // [{id, script, info, sources, enabled, status, lastError}]
		log: [],           // 导入日志：一行一条 {time, text}
		onlineUrl: '',
		importing: false,
		playSong: '',
		playSource: '',
		playQuality: '',
		playBusy: false,
		playError: ''      // 红字（取链失败/需代流）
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

		this.hydrate();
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
			ordered.push(rec);
		});
		records.forEach(function (rec) {
			var inUi = ui.some(function (entry) { return entry.id === rec.id; });
			if (!inUi) {
				rec.enabled = true;
				ordered.push(rec);
			}
		});
		this.setState({ records: ordered });
		this.logLine(t('sources.restore', {count: ordered.length, max: MAX_SOURCES}));
		ordered.forEach(function (rec) { self.initRecord(rec); });
	}

	save() {
		var records = this.state.records;
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(records.map(function (rec) {
				return {
					id: rec.id, script: rec.script, info: rec.info, sources: rec.sources,
					status: rec.status, lastError: rec.lastError
				};
			})));
			localStorage.setItem(UI_KEY, JSON.stringify(records.map(function (rec) {
				return { id: rec.id, enabled: rec.enabled !== false };
			})));
		} catch (e) {
			this.logLine(t('sources.persistFailed', {error: e.message}));
		}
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
			enabled: true, status: 'pending', lastError: ''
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

	/* ---------------- 初始化（宿主执行脚本，等 inited） ---------------- */

	initRecord(rec) {
		var self = this;
		var host;
		try {
			host = new LxHost(rec.script, {});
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

	onPlaySongInput(e) { this.setState({playSong: e.target.value}); }
	onPlaySourceSelect(e) {
		var key = e.target.value;
		var quality = this.qualityOptions(key)[0] || '';
		this.setState({playSource: key, playQuality: quality, playError: ''});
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
			this.setState({playError: t('sources.songPlaceholder')});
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
			// 现成点歌链路：/api/queue/add/play 端点与请求体形状逐字保留（player.js:238）
			var tracks = [{ artist: '', album: '', title: song, url: url }];
			if (self.props.events) self.props.events.publish({
				event: 'lxOnlineMeta', data: {url: url, source: sourceKey, quality: quality}
			});
			return fetch('/api/queue/add/play', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Accept': 'application/json',
				},
				body: JSON.stringify(tracks)
			}).then(function (response) {
				self.setState({playBusy: false});
				if (!response.ok) {
					var err = new Error(t('errors.httpFailed', {status: response.status}));
					self.setState({playError: t('sources.playEnqueueFailed', {error: err.message})});
					self.logLine(t('sources.playEnqueueFailed', {error: err.message}));
					return;
				}
				self.logLine(t('sources.playOk', {url: url.substring(0, 80)}));
			});
		}, function (err) {
			var msg = err && err.message ? err.message : String(err);
			self.setState({playBusy: false, playError: t('sources.playFailed', {error: msg})});
			self.logLine(t('sources.playFailed', {error: msg}));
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
				<div className="lx-card-actions">
					<label className="lx-card-toggle">
						<input type="checkbox" checked={rec.enabled !== false} onClick={function () { self.toggleEnabled(rec); }} />
						{t('sources.enabledLabel')}
					</label>
					<button className="ui mini basic button" disabled={rec.status !== 'ok'}
						onClick={function () { self.testRecord(rec); }}>{t('sources.test')}</button>
					<button className="ui mini basic red button"
						onClick={function () { self.removeRecord(rec); }}>{t('sources.delete')}</button>
				</div>
			</div>
		);
	}

	render() {
		var self = this;
		var sourceKeys = this.sourceOptions();
		var qualityKeys = this.qualityOptions(this.state.playSource);

		return (
			<div className="ui basic segment lx-sources">
				<div className="lx-safety">
					<i className="shield icon"></i>
					{t('sources.safetyNote')}
				</div>

				<div className="lx-import-zone">
					<div className="lx-import-head">
						{t('sources.title')}
						<span className="lx-count">{t('sources.count', {count: this.state.records.length, max: MAX_SOURCES})}</span>
					</div>
					<div className="lx-import-row">
						<input className="lx-online-input" type="text" placeholder={t('sources.onlinePlaceholder')}
							value={this.state.onlineUrl}
							onInput={function (e) { self.setState({onlineUrl: e.target.value}); }}
							onKeydown={function (e) { if (e.key === 'Enter') self.importOnline(); }} />
						<button className="ui mini primary button" disabled={this.state.importing}
							onClick={this.importOnline}>{this.state.importing ? t('sources.importing') : t('sources.import')}</button>
						<label className="ui mini basic button lx-local-import">
							<input type="file" accept=".js,.javascript" onChange={this.onFilePicked} />
							{t('sources.localImport')}
						</label>
					</div>
				</div>

				<div className="lx-play-zone">
					<div className="lx-import-head">{t('sources.playTitle')}</div>
					<div className="lx-import-row">
						<input className="lx-play-song" type="text" placeholder={t('sources.songPlaceholder')}
							value={this.state.playSong}
							onInput={function (e) { self.setState({playSong: e.target.value}); }} />
						<select className="lx-play-source" value={this.state.playSource} onChange={this.onPlaySourceSelect}>
							<option value="">{t('common.selectOption')}</option>
							{sourceKeys.map(function (key) { return <option value={key}>{key}</option>; })}
						</select>
						<select className="lx-play-quality" value={this.state.playQuality} onChange={this.onPlayQualitySelect}>
							{qualityKeys.length === 0 && this.state.playSource === 'local' ?
								<option value="">{t('sources.qualityNone')}</option> : null}
							{qualityKeys.map(function (q) { return <option value={q}>{q}</option>; })}
						</select>
						<button className="ui mini primary button" disabled={this.state.playBusy}
							onClick={this.playOnline}>{this.state.playBusy ? t('sources.busy') : t('sources.play')}</button>
					</div>
					{this.state.playError ? <div className="lx-error">{this.state.playError}</div> : null}
				</div>

				<div className="lx-cards">
					{this.state.records.length === 0 ?
						<div className="lx-empty">{t('sources.noSources')}</div> :
						this.state.records.map(function (rec) { return self.renderCard(rec); })}
				</div>

				<div className="lx-log">
					{this.state.log.map(function (line) {
						return <div className="lx-log-line"><span className="lx-log-time">{line.time}</span> {line.text}</div>;
					})}
				</div>
			</div>
		);
	}
}
