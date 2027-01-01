import {h, Component} from 'preact';
import AudioPlayer from '../audioplayer'
import {SecondsToTime, ArrayShuffle} from '../util'
import {CoverArt} from './common' 
import {VinylCover} from './vinyl'
import {Messages} from './app'
import {t, getLanguage, setLanguage} from '../i18n'
import {APP_VERSION, UPSTREAM_NAME} from '../version'
import {queueCacheRequest} from './queueCacheStore'
import {API} from '../api.js'
import {EVENTS} from '../wsProtocol.js'


// socket 与带队列的发送函数统一在 ../mpdws 中管理（连上之前会排队，不会抛异常）
import {socket, sendCommand} from '../mpdws';
export {socket};
const fetch = require('node-fetch');

/**
 * C-10 守卫专用：读「此刻真正生效的 state」。
 *
 * preact 10 的 setState 不是直接写 this.state：它把增量并进 this.__s（一份 state 的克隆），
 * 等到刷新渲染时才把 __s 交回 this.state（见 preact dist 里 Component.prototype.setState
 * 与 Component.prototype._render）。mpd 每秒推一条 state、mpdws 对每条消息逐个调用订阅者，
 * 同一次 tick 里连投多条时 this.state 还是旧的 ⇒ 守卫只读 this.state 就会把「已排队、未刷新」
 * 的变化看漏，把 N 条同内容广播全部放行成 N 次 setState。
 *
 * 取法：有排队增量（__s 存在且不等于 state）就读 __s，它就是最新值；否则读 state。
 * preact 哪天换掉这个内部字段时，本函数最坏退化成「只读 state」——守卫变松（多渲染），
 * 不会误吞真变化，方向是安全的。
 */
function liveState(c) {
	var s = c.state;
	var p = c.__s;
	return (p && p !== s) ? p : s;
}

/**
 * C-10 守卫专用：mpd 帧逐键浅比。mpdstate 每 tick 都是新解析出来的对象，
 * 直接比引用永远不等 ⇒ 只能逐键比标量。两边键数不同或任一键不等即判「有变化」。
 */
function shallowEqual(a, b) {
	if (a === b) return true;
	if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
	var ka = Object.keys(a), kb = Object.keys(b);
	if (ka.length !== kb.length) return false;
	for (var i = 0; i < ka.length; i++) {
		if (a[ka[i]] !== b[ka[i]]) return false;
	}
	return true;
}

export default class Player extends Component {
	noImage = 'css/aurial_200.png';

	static defaultProps = {
		trackBuffer: false
	}

	player = null;
	queue = []; // the queue we use internally for jumping between tracks, shuffling, etc
	state = {
		mpdstate:null,
		volume: 1.0,
		playing:null,
		album: null,
		query: '',
			source: ''
	}

	constructor(props, context) {
		super(props, context);
		this._eventSub = {
			subscriber: this,
			event: ["playerToggle", "playerStop", "playerNext", "playerPrevious", "playerEnqueue", "playerVolume","songchange","playtrack","browserSelected","lxOnlineMeta"]
		};
		props.events.subscribe(this._eventSub);

		// UI-6 顶栏：render 里以 this.xxx 形式引用的事件处理器必须逐条绑定（先例 sources.js:174-177）
		this.onMenuClick = this.onMenuClick.bind(this);
		this.onImportClick = this.onImportClick.bind(this);
		this.onSettingsClick = this.onSettingsClick.bind(this);
		this.onLangClick = this.onLangClick.bind(this);
		this.onQueryInput = this.onQueryInput.bind(this);
		this.onQueryKeydown = this.onQueryKeydown.bind(this);

	}

	componentWillUpdate(nextProps, nextState) {
	}
	componentDidMount() {
        // 监听连接建立事件
        this._onSocketOpen = (event) => {
			console.log('ws:Connected to the server');
			//sendCommand('Hello, server!');
		};
        // 监听接收到消息事件
        this._onSocketMessage = (event) => {
			console.log(`ws:Received message from server: ${event.data}`);//for debug
			var mpdrespond = null;
			try {
				mpdrespond = JSON.parse(event.data);
			} catch (error) {
				// 处理解析错误
				console.error("JSON解析失败:", error);
			}
			if (mpdrespond == null) return;
			if (mpdrespond.type == EVENTS.STATE){
				this.props.events.publish({event: "mpdstatus",data:mpdrespond.data});
				// C-10 白渲染：顶栏 render() 一个字段都不读 mpdstate，唯一的消费方是本类 togglePlay()
				// （命令式读 this.state，不参与渲染）。每 tick 走 setState 等于把整条顶栏白渲染一遍，
				// 所以这里**只写值、不排队渲染**：preact 的 this.state 就是普通对象，直接赋值不触发 render。
				this.state.mpdstate = mpdrespond;
			}else if(mpdrespond.type == EVENTS.UPDATE_QUEUE){
				console.log('queue'+JSON.stringify(mpdrespond.data));
				this.props.events.publish({event: "playerEnqueued"});
			}else if(mpdrespond.type ==EVENTS.SONG_CHANGE){
				//暂时没用，因为在只启动浏览器情况下不会触发song_change，当前播放队列就无法显示,而是通过tracklist记录播放歌曲id，发送songchange来实现改变歌曲
			}else{
				//其余消息(playlists/playlist/error等)通过事件总线广播，供本地歌单等组件消费
				this.props.events.publish({event: "mpdMessage", data: mpdrespond});
			}
		};
        // 监听连接关闭事件
        this._onSocketClose = (event) => {
			console.log('ws:Connection closed');
		};
        // 监听错误事件
        this._onSocketError = (event) => {
			console.error('ws:WebSocket error:', event);
		};
		socket.addEventListener('open', this._onSocketOpen);
		socket.addEventListener('message', this._onSocketMessage);
		socket.addEventListener('close', this._onSocketClose);
		socket.addEventListener('error', this._onSocketError);
	}
	componentWillUnmount() {
		// 组件卸载时用注册时的同一函数引用移除监听器
		if (this._onSocketOpen) socket.removeEventListener('open', this._onSocketOpen);
		if (this._onSocketMessage) socket.removeEventListener('message', this._onSocketMessage);
		if (this._onSocketClose) socket.removeEventListener('close', this._onSocketClose);
		if (this._onSocketError) socket.removeEventListener('error', this._onSocketError);
		this._onSocketOpen = null;
		this._onSocketMessage = null;
		this._onSocketClose = null;
		this._onSocketError = null;
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
    }
	// 入队/换队完成后给出可见反馈（成功/失败），不静默
	enqueueResult(action, tracks) {
		var count = tracks.length;
		var text = null;
		if (action === 'REPLACE') text = count > 0 ? t('player.playingCount', {count: count}) : t('player.queueCleared');
		else if (action === 'ADD') text = t('player.addedCount', {count: count});
		else if (action === 'ADDPLAY') text = t('player.addedPlayingCount', {count: count});
		if (text != null) Messages.message(this.props.events, text, "success", "checkmark");
	}

	receive(event) {
		switch (event.event) {

			case "playerToggle": this.togglePlay(); break;
			case "playerStop": this.stop(); break;
			case "playerNext": this.next(); break;
			case "playerPrevious": this.previous(); break;
			case "playerEnqueue":
				if (!event.data) break;
				if (event.data.action === 'DEL') {
					if (event.data.tracks) this.enqueue(event.data.action, event.data.tracks);
				} else if (Array.isArray(event.data.tracks)) {
					this.enqueue(event.data.action, event.data.tracks);
				}
				break;
			case "playerVolume": this.volume(event.data); break;
			case "songchange":this.setState({playing:event.data});break;
			case "playtrack":sendCommand(EVENTS.MPD_API_PLAY_TRACK + ',' + event.data.queue_sid); break;
			case "browserSelected": this.setState({album: event.data.tracks}); break;
			case "lxOnlineMeta": this.setState({source: String((event.data && event.data.source) || '')}); break;
		}
	}

	next() {
		sendCommand(EVENTS.MPD_API_SET_NEXT);
	}

	previous() {
		sendCommand(EVENTS.MPD_API_SET_PREV);
	}

	nextTrack() {
		var next = null;
		if (this.queue.length > 0) {
			var idx = this.state.playing == null ? 0 : Math.max(0, this.queue.indexOf(this.state.playing));

			if (idx < this.queue.length - 1) {
				idx++;
			} else {
				idx = 0;
			}

			next = this.queue[idx];
		}

		return next;
	}

	previousTrack() {
		var previous = null;
		if (this.queue.length > 0) {
			var idx = this.state.playing == null ? 0 : Math.max(0, this.queue.indexOf(this.state.playing));

			if (idx > 0) idx--;
			else idx = this.queue.length - 1;

			previous = this.queue[idx];
		}

		return previous;
	}

	togglePlay() {
		// mpdstate 在首条 state 广播到达前是 null，直接取 .data 会抛异常导致按钮失灵
		if (this.state.mpdstate && this.state.mpdstate.data && this.state.mpdstate.data.state == 2)
			sendCommand(EVENTS.MPD_API_SET_PAUSE);
		else
			sendCommand(EVENTS.MPD_API_SET_PLAY);
	}

	stop() {
		sendCommand(EVENTS.MPD_API_SET_STOP);
	}

	volume(volume) {
		this.setState({volume: volume});
		var volume = volume*100;
		if(volume >= 99)
			volume = 100;
		if(volume <= 1)
			volume = 0;
		sendCommand(EVENTS.MPD_API_SET_VOLUME+','+Math.floor(volume).toString()+' ')
	}

	enqueue(action, tracks) {
		// 先复制 track 对象，后续补 url 不会修改调用方传入的对象
		var copyTrack = function(track) {
			var copy = {};
			if (track && typeof track === 'object') {
				for (var k in track) {
					if (Object.prototype.hasOwnProperty.call(track, k)) copy[k] = track[k];
				}
			}
			return copy;
		};
		var list = null;
		if (Array.isArray(tracks)) list = tracks.map(copyTrack);
		else if (tracks && typeof tracks === 'object') list = copyTrack(tracks);
		if (!list) return;

		if (action === 'REPLACE' || action === 'ADD' || action === 'ADDPLAY') {
			if (!Array.isArray(list)) return;
			for (var j = 0; j < list.length; j++) {
				if (!('url' in list[j]))
					list[j].url = this.props.subsonic.getStreamUrl(list[j]);
			}
		}

		//track添加至mpd
		if(action === 'REPLACE'){
			fetch(API.QUEUE_REPLACE_PLAY,{ //replace the queue and play
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Accept': 'application/json',
				},
				body: JSON.stringify(list)
			})
			.then(response =>{
				if (!response.ok) {
					throw new Error(t('errors.httpFailed', {status: response.status}));
				}
				return response.json();//注意：返回的是JavaScript 对象
			})
			.then((data) => {
				this.enqueueResult('REPLACE', list);
			})
			.catch(error => {
				console.error('request error:', error.message);
				Messages.message(this.props.events, t('player.queueUpdateFailed', {error: error.message}), "error", "warning sign");
			});
		}

		if(action === 'ADD'){
			// 在线曲目走「先入队再缓存」（/api/queue/cache action=add）；本地条目保持旧端点
			var reqAdd = queueCacheRequest('add', list);
			fetch(reqAdd.url, reqAdd.options)
			.then(response =>{
				if (!response.ok) {
					throw new Error(t('errors.httpFailed', {status: response.status}));
				}
				return response.json();//注意：返回的是JavaScript 对象
			})
			.then((data) => {
				this.enqueueResult('ADD', list);
			})
			.catch(error => {
				console.error('request error:', error.message);
				Messages.message(this.props.events, t('player.queueUpdateFailed', {error: error.message}), "error", "warning sign");
			});
		}

		if(action === 'ADDPLAY'){ // add to queue and play
			// 在线曲目走 /api/queue/cache action=play；本地条目保持旧端点
			var reqPlay = queueCacheRequest('play', list);
			fetch(reqPlay.url, reqPlay.options)
			.then(response =>{
				if (!response.ok) {
					throw new Error(t('errors.httpFailed', {status: response.status}));
				}
				return response.json();//注意：返回的是JavaScript 对象
			})
			.then((data) => {
				this.enqueueResult('ADDPLAY', list);
			})
			.catch(error => {
				console.error('request error:', error.message);
				Messages.message(this.props.events, t('player.queueUpdateFailed', {error: error.message}), "error", "warning sign");
			});
		}

		if(action === 'DEL'){ // remove a track from queue
			fetch(API.QUEUE_DEL,{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Accept': 'application/json',
				},
				body: JSON.stringify(list)
			})
			.then(response =>{
				if (!response.ok) {
					throw new Error(t('errors.httpFailed', {status: response.status}));
				}
				return response.json();//注意：返回的是JavaScript 对象
			})
			.then((data) => {
				//实际不用返回tracks
			})
			.catch(error => {
				console.error('request error:', error.message);
				Messages.message(this.props.events, t('player.queueUpdateFailed', {error: error.message}), "error", "warning sign");
			});
		}
	}

	/* ---- UI-6 顶部条（spec §二：一行 56px，站内不得出现进度条/音量条/播放控制按钮） ---- */
	onMenuClick() { if (this.props.onNav) this.props.onNav('menu'); }
	onImportClick() { if (this.props.onNav) this.props.onNav('sources'); }
	onSettingsClick() { if (this.props.onNav) this.props.onNav('settings'); }
	onLangClick() { setLanguage(getLanguage() === 'zh-CN' ? 'en' : 'zh-CN'); }
	onQueryInput(e) { this.setState({query: e.target.value}); }
	onQueryKeydown(e) { if (e.key === 'Enter') this.publishSearch(); }
	publishSearch() {
		this.props.events.publish({event: "ui6Search", data: {text: this.state.query}});
	}

	render() {
		var placeholder = this.state.source
			? t('topbar.search.placeholder', {source: this.state.source})
			: t('topbar.search.placeholderPlain');
		return (
			<div className="ui6-topbar" data-ui6="topbar" data-version={APP_VERSION}>
				<button className="ui6-burger" title={t('topbar.menuTitle')} onClick={this.onMenuClick}>
					<i className="bars icon"></i>
				</button>
				{/* D6（spec/ui6b.md §一 D6，证据 player.js:312）：顶栏不再显示版本号；顶栏也不得出现播放控制/进度/音量 */}
				<div className="ui6-brand">
					<span className="ui6-brand-name">{t('app.title')}</span>
				</div>
				<div className="ui6-search">
					<input className="ui6-search-input" type="text" placeholder={placeholder} title={t('topbar.searchHint')}
						value={this.state.query} onInput={this.onQueryInput} onKeydown={this.onQueryKeydown} />
				</div>
				{/* 方案 B：顶栏去掉「在线导入音源」（导入已搬进设置）；「中/EN」与「设置」之间加「● 状态」，进设置子页看输出与状态 */}
				<button className="ui6-topbtn ui6-topbtn-lang" onClick={this.onLangClick}>{t('topbar.lang')}</button>
				<button className="ui6-topbtn ui6-topbtn-status" onClick={this.onSettingsClick}>
					<span className="ui6-stdot"></span>{t('topbar.status')}
				</button>
				<button className="ui6-topbtn ui6-topbtn-settings" onClick={this.onSettingsClick}>{t('panel.settingsTitle')}</button>
			</div>
		);
	}
}

/**
* 底部控制条（UI-6）：**整棵渲染树里唯一的播放控制 / 进度 / 音量**（spec §三 硬判据）。
*
* 顶栏里那三处渲染分支已删除，这里的三个子组件（PlayerPriorButton / PlayerPlayToggleButton /
* PlayerNextButton / PlayerProgress / PlayerVolume）与换算逻辑逐字沿用原实现：
*   - 播放控制只发既成事件 playerToggle / playerPrevious / playerNext（player.js receive 派发）；
*   - 音量单位仍是 0..1，下发前由 receive("playerVolume") -> volume() 乘 100（不改换算）；
*   - 进度跳转沿用 MPD_API_SET_SEEK,<songid>,<pos> 与拖动期间只本地预览的策略。
*/
export class PlaybackBar extends Component {
	_queueReq = 0;
	state = {
		mpdstate: null,
		playing: null,
		queue: null,
		volume: 1.0,
		/* mpd volume -1 = 输出没有音量控制（winmm 出声），音量条显示「不可控」用 */
		volumeNa: false,
		queueLen: 0
	}

	constructor(props, context) {
		super(props, context);
		this._eventSub = {
			subscriber: this,
			event: ["mpdstatus", "songchange", "playerVolume", "playerEnqueued"]
		};
		props.events.subscribe(this._eventSub);

		this.fetchQueue = this.fetchQueue.bind(this);
		this.currentTrack = this.currentTrack.bind(this);
	}

	componentDidMount() {
		// 服务器从不发 songchange，底栏的当前曲目只能由 mpdstatus + 队列算（同 nowplaying.js:217 fetchQueue）
		this.fetchQueue();
	}

	componentWillUnmount() {
		this._queueReq++;
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	/** 当前播放条目 = 队列里 queue_sid 等于 state.currentsongid 的那一条（逐字沿用 nowplaying.js:260） */
	currentTrack(queue, mpds) {
		if (!queue || !queue.length || !mpds) return null;
		for (var i = 0; i < queue.length; i++) {
			if (queue[i].queue_sid != null && queue[i].queue_sid == mpds.currentsongid) {
				return queue[i];
			}
		}
		return null;
	}

	fetchQueue() {
		var reqId = ++this._queueReq;
		fetch(API.QUEUE)
		.then(response => {
			if (!response.ok) {
				throw new Error(t('errors.httpFailed', {status: response.status}));
			}
			return response.json();
		})
		.then((data) => {
			if (reqId !== this._queueReq) return;  // 并发请求只接受最新一次响应
			var next = {queue: data, queueLen: (data && data.length) ? data.length : 0};
			var current = this.currentTrack(data, this.state.mpdstate);
			if (current != null) next.playing = current;
			this.setState(next);
		})
		.catch(error => {
			if (reqId !== this._queueReq) return;
			console.error('request error:', error.message);
		});
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus":
				var next = {mpdstate: event.data, queueLen: Number(event.data.queueLength) || 0};
				// 音量校准：mpd 广播的 volume 是 0..100 整数；本地拖动期间不被广播覆盖。
				// volume == -1 是 mpd 的「该输出没有音量控制」（winmm 一类），单独记 volumeNa
				// 给音量条显示「不可控」，滑条位置保持 0（不发假值，拖动仍照旧发命令）。
				var rawVol = (event.data.volume == null) ? null : Number(event.data.volume);
				if (rawVol != null && isFinite(rawVol) && !this.volDrag) {
					next.volumeNa = (rawVol < 0);
					next.volume = Math.min(1, Math.max(0, rawVol / 100));
				}
				// 当前曲目：用队列里 queue_sid == currentsongid 的那一条；队列里找不到就保留上一次的
				// （队列帧与 mpd 帧之间有抖动窗口，别把已显示的曲目抹成「未在播放」）；
				// 但 mpd 明说没有当前歌曲（currentsongid 缺省或 <0）时才清空。
				var current = this.currentTrack(this.state.queue, event.data);
				if (current != null) next.playing = current;
				else if (event.data.currentsongid == null || Number(event.data.currentsongid) < 0) next.playing = null;
				// C-10 渲染守卫：这条每秒必到，值没变就别 setState（mpdstate 每 tick 都是新对象，
				// 逐键浅比；playing 是队列里的对象引用，队列没动就是同一个引用）。
				var curBar = liveState(this);
				var barChanged = Object.keys(next).some(function (k) {
					if (k === 'mpdstate') return !shallowEqual(curBar.mpdstate, next.mpdstate);
					return curBar[k] !== next[k];
				});
				if (!barChanged) return;
				this.setState(next);
				break;
			case "playerEnqueued": this.fetchQueue(); break;
			case "songchange": this.setState({playing: event.data}); break;
			case "playerVolume": this.setState({volume: event.data}); break;
		}
	}

	/** 音量条几何与换算沿用原 PlayerVolume（单位 0..1，见 volume() 的 *100） */
	markDrag(on) { this.volDrag = on; }

	render() {
		var mpds = this.state.mpdstate;
		var playing = this.state.playing;
		var stateCode = mpds ? mpds.state : 1;
		var hasQueue = this.state.queueLen > 0;
		var title = playing != null ? String(playing.title || playing.url || '') : t('player.nothingPlaying');
		var artist = playing != null ? String(playing.artist || '') : '';
		var cover = null;
		/* Mini cover of the bottom bar. No cover art and a current track => the same
		 * CSS vinyl record as the now-playing card, at the size of this box
		 * (.ui6-pb-cover is 44x44, default.css:1799-1803; the CoverArt branch above
		 * asks for 48). spin follows the play state, stateCode == 2 is play.
		 * With no current track the old music-note placeholder stays untouched. */
		var vinyl = null;
		if (playing != null && playing.coverArt && this.props.subsonic) {
			cover = <CoverArt subsonic={this.props.subsonic} id={playing.coverArt} size={48} events={this.props.events} />;
		} else if (playing != null) {
			vinyl = <VinylCover size={44} spin={stateCode == 2} />;
		}
		return (
			<div className="ui6-playbar" data-ui6="playbar" data-state={stateCode} data-queue={this.state.queueLen}>
				<div className="ui6-pb-cover" data-has-track={playing != null ? "1" : "0"}>
					{cover != null ? cover : (vinyl != null ? vinyl : <span className="ui6-pb-cover-ph"><i className="music icon"></i></span>)}
				</div>
				<div className="ui6-pb-meta" data-has-track={playing != null ? "1" : "0"}>
					<span className="ui6-pb-title">{title}</span>
					{artist !== '' ? <span className="ui6-pb-artist">{artist}</span> : null}
				</div>
				<div className="ui6-pb-btns">
					<PlayerPriorButton key="prior" events={this.props.events} label={t('nowplaying.previous')} />
					<PlayerPlayToggleButton key="play" events={this.props.events}
						label={t(stateCode == 2 ? 'nowplaying.pause' : 'nowplaying.play')} />
					<PlayerNextButton key="next" events={this.props.events} label={t('nowplaying.next')} />
				</div>
				<PlayerProgress key="progress" events={this.props.events} playing={playing} withTime={true} />
				{/* D1（spec/ui6b.md §一 D1，证据 player.js:393）：控制条上的音量题字删除，
				*  整站 .ui6-volume 控件唯一（见下方 PlayerVolume 的渲染根） */}
				<div className="ui6-pb-vol">
					<PlayerVolume key="volume" events={this.props.events} volume={this.state.volume}
						na={this.state.volumeNa} onDragChange={this.markDrag.bind(this)} />
				</div>
				{/* D6（spec/ui6b.md §一 D6）：全站版本号唯一出现处 = 底部控制条右侧署名 */}
				<span className="ui6-pb-sign" data-version={APP_VERSION}>
					{UPSTREAM_NAME} · {t('app.title')} {APP_VERSION}
				</span>
			</div>
		);
	}
}
class PlayerPlayingTitle extends Component {
	render() {
		return (
			<span>
				{this.props.playing == null ? t('player.nothingPlaying') : this.props.playing.title}
			</span>
		);
	}
}

class PlayerPlayingInfo extends Component {
	render() {
		var album = t('player.nothingPlaying');
		if (this.props.playing != null) {
			album = this.props.playing.artist + " - " + this.props.playing.album;
			if (this.props.playing.date) album += " (" + this.props.playing.date + ")";
		}

		return (
			<span>
				{album}
			</span>
		);
	}
}

/**
* 可交互进度条：点击跳转，按住拖动本地预览、松手提交一次 seek。
*
* 用法：
*   - 目标秒数 = 比例 * totalTime；命令 MPD_API_SET_SEEK,<songid>,<pos>
*   - songid 取服务端广播的 state.currentsongid；为 -1（没有当前歌曲）或者
*     总时长未知时禁用交互，只显示进度并给出视觉提示。
*   - Pointer Events + setPointerCapture 同时覆盖鼠标与触摸；拖动期间只在本地
*     更新预览位置（不逐像素发命令），避免把 mpd 打爆。
*/
class PlayerProgress extends Component {
	state = {
		playerProgress: 0,
		loadingProgress: 0,
		totalTime: 0,
		elapsed: 0,
		songId: -1,
		preview: null,
		dragging: false
	}

	constructor(props, context) {
		super(props, context);
		this._eventSub = {
			subscriber: this,
			event: ["mpdstatus"]
		};
		props.events.subscribe(this._eventSub);

		this.onPointerDown = this.onPointerDown.bind(this);
		this.onPointerMove = this.onPointerMove.bind(this);
		this.onPointerUp = this.onPointerUp.bind(this);
		this.onPointerCancel = this.onPointerCancel.bind(this);
	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus": this.mpdstatus(event.data); break;
		}
	}

	//有时候status的totalTime为0，所以优先playing的时间
	totalTime(mpds) {
		var fromStatus = mpds && mpds.totalTime ? mpds.totalTime : 0;
		if (fromStatus > 0) return fromStatus;
		return (this.props.playing && this.props.playing.duration) ? this.props.playing.duration : 0;
	}

	seekable() {
		return this.state.songId >= 0 && this.state.totalTime > 0;
	}

	mpdstatus(mpds) {
		var totalTime = this.totalTime(mpds);
		var elapsed = mpds.elapsedTime || 0;
		var percent = totalTime > 0 ? Math.min(100, (elapsed / totalTime) * 100) : 0;
		var next = {totalTime: totalTime, elapsed: elapsed, playerProgress: percent};
		// songid 变化（换歌）时不要沿用上一首的 id
		if (mpds.currentsongid !== undefined) next.songId = mpds.currentsongid;
		// C-10 等值守卫（浅比较，不用 JSON.stringify）：state 每秒推一条，四个派生值逐个与现 state
		// 比（标量），全等就整条丢掉这条广播——同内容重复投递不再产生渲染。读 liveState 而不是 this.state
		// （preact 的排队增量在 __s 里，见文件头 liveState 注释）。
		var cur = liveState(this);
		if (cur.totalTime === next.totalTime && cur.elapsed === next.elapsed &&
			cur.playerProgress === next.playerProgress &&
			(next.songId === undefined || cur.songId === next.songId)) {
			return;
		}
		// 正在拖动时不覆盖本地预览
		if (!this.drag) this.setState(next);
		else this.setState({totalTime: totalTime, songId: next.songId, playerProgress: percent});
	}

	playerLoading(playing, loaded, total) {
		var percent = (loaded / total) * 100;
		this.setState({loadingProgress: percent});
	}

	ratioFromEvent(event) {
		// 比例必须按**可视轨道**量：根节点 .ui6-progress 还含右侧时间文本（实测 688.7 vs 轨道 626.7），
		// 用根节点算会整体偏小、点轨道右端到不了 100%
		var el = this.trackRef;
		if (!el) return 0;
		var rect = el.getBoundingClientRect();
		if (rect.width <= 0) return 0;
		return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
	}

	onPointerDown(event) {
		if (!this.seekable()) return;
		// 阻止拖拽时选中文字/触发页面滚动
		event.preventDefault();
		this.drag = true;
		this.dragSongId = this.state.songId;
		if (event.currentTarget.setPointerCapture) {
			try { event.currentTarget.setPointerCapture(event.pointerId); } catch (e) {}
		}
		this.setState({dragging: true, preview: this.ratioFromEvent(event)});
	}

	onPointerMove(event) {
		if (!this.drag) return;
		event.preventDefault();
		this.setState({preview: this.ratioFromEvent(event)});
	}

	onPointerUp(event) {
		if (!this.drag) return;
		this.drag = false;
		var ratio = this.state.preview == null ? this.ratioFromEvent(event) : this.state.preview;
		var total = this.state.totalTime;
		var pos = Math.round(ratio * total);
		if (pos < 0) pos = 0;
		if (total > 0 && pos > total) pos = total;
		// 拖动期间换了歌/歌曲已不在队列：这次的跳转已无意义，丢弃而不是发 -1
		if (this.state.songId < 0 || this.dragSongId !== this.state.songId) {
			this.setState({dragging: false, preview: null});
			return;
		}
		// 只提交一次 seek
		sendCommand(EVENTS.MPD_API_SET_SEEK + ',' + this.state.songId + ',' + pos);
		this.setState({dragging: false, preview: null, elapsed: pos, playerProgress: ratio * 100});
	}

	onPointerCancel(event) {
		// 系统取消（例如手势被接管）：放弃本次拖动，不发命令
		this.drag = false;
		this.setState({dragging: false, preview: null});
	}

	render() {
		var seekable = this.seekable();
		var percent = (this.state.dragging && this.state.preview != null) ? this.state.preview * 100 : this.state.playerProgress;
		var playerProgress = {width: percent + "%"};
		var loadingProgress = {width: this.state.loadingProgress + "%"};
		var headStyle = {left: Math.min(100, Math.max(0, percent)) + "%"};
		var className = "ui6-progress" + (seekable ? " seekable" : " disabled") + (this.state.dragging ? " dragging" : "");
		return (
			<div className={className}
				ref={(r) => { this.rootRef = r; }}
				title={seekable ? t('player.seekHint') : t('player.seekUnavailable')}
				data-seekable={seekable ? "1" : "0"}
				data-songid={this.state.songId}
				data-total={this.state.totalTime}
				data-elapsed={this.state.elapsed}
				data-percent={Math.round(percent)}>
				{/* 指针事件只挂在可视轨道上：在右侧时间文本区点/拖不触发 seek（setPointerCapture 也用轨道元素） */}
				<span className="ui6-pb-track"
					ref={(r) => { this.trackRef = r; }}
					onPointerDown={this.onPointerDown}
					onPointerMove={this.onPointerMove}
					onPointerUp={this.onPointerUp}
					onPointerCancel={this.onPointerCancel}>
					<span className="ui6-pb-load" style={loadingProgress}></span>
					<span className="ui6-pb-fill" style={playerProgress}></span>
					<span className="ui6-pb-head" style={headStyle}></span>
				</span>
				{this.props.withTime ? (
					<span className="ui6-pb-time">
						{SecondsToTime(this.state.elapsed)}/{SecondsToTime(this.state.totalTime)}
					</span>
				) : null}
			</div>
		);
	}}


/**
* 音量条：Pointer Events（鼠标 + 触摸通用），按住后用 setPointerCapture 捕获指针，
* 拖出元素边界也能继续调音量。
*/
class PlayerVolume extends Component {

	constructor(props, context) {
		super(props, context);

		this.onPointerDown = this.onPointerDown.bind(this);
		this.onPointerUp = this.onPointerUp.bind(this);
		this.onPointerMove = this.onPointerMove.bind(this);
		this.onPointerCancel = this.onPointerCancel.bind(this);
	}

	componentWillUnmount() {
	}

	onPointerDown(event) {
		this.drag = true;
		if (this.props.onDragChange) this.props.onDragChange(true);
		if (event.currentTarget.setPointerCapture) {
			try { event.currentTarget.setPointerCapture(event.pointerId); } catch (e) {}
		}
		this.onPointerMove(event);
	}

	onPointerUp(event) {
		this.drag = false;
		if (this.props.onDragChange) this.props.onDragChange(false);
	}

	onPointerCancel(event) {
		this.drag = false;
	}

	/* 比例必须按**可视轨道**量（与进度条同一写法，见 PlayerProgress.ratioFromEvent :666-674）。
	 * 根节点 .ui6-volume 是「轨道 + 6px gap + 百分比文字」的 flex 行（实测 根 160.000 /
	 * 轨道 113.203 / 文字 40.797 / gap 6.000 => 轨道只占根的 0.70752），用根算的话鼠标
	 * 走到轨道右端只发出 70.8%。轨道 rect 宽 <= 0（隐藏/未布局）时返回 -1 = 不发音量。
	 * 拖动本身不改：照旧 publish playerVolume，由 Player.volume() 发 MPD_API_SET_VOLUME。 */
	ratioFromEvent(event) {
		var el = this.trackRef;
		if (!el) return -1;
		var rect = el.getBoundingClientRect();
		if (rect.width <= 0) return -1;
		return Math.min(1.0, Math.max(0.0, (event.clientX - rect.left) / rect.width));
	}

	onPointerMove(event) {
		if (this.drag) {
			var volume = this.ratioFromEvent(event);
			if (volume < 0) return;
			this.props.events.publish({event: "playerVolume", data: volume});
		}
	}

	render() {
		var pct = Math.min(100, Math.max(0, this.props.volume * 100));
		/* 显示语义：mpd 出声不暴露音量时广播 volume:-1（服务端 mpd_status_get_volume 原样
		 * 转发），此时百分比文字显示「不可控」、滑条置灰（data-vol-na="1"，CSS 降饱和 +
		 * not-allowed）。拖动照旧发命令，不改服务端行为。 */
		var na = this.props.na ? 1 : 0;
		var playerVolume = {width: pct + "%"};
		var headStyle = {left: pct + "%"};
		return (
			<div className="ui6-volume"
				data-volume={Math.round(pct)}
				data-vol-pct={Math.round(pct)}
				data-vol-na={na}
				onPointerDown={this.onPointerDown} onPointerMove={this.onPointerMove}
				onPointerUp={this.onPointerUp} onPointerCancel={this.onPointerCancel}>
				<span className="ui6-vol-track"
					ref={(r) => { this.trackRef = r; }}>
					<span className="ui6-vol-fill" style={playerVolume}></span>
					<span className="ui6-vol-head" style={headStyle}></span>
				</span>
				<span className="ui6-vol-pct">{na ? t('volume.uncontrollable') : (Math.round(pct) + "%")}</span>
			</div>
		);
	}}

export class PlayerPlayToggleButton extends Component {
	state = {
		paused: false,
		playing: false,
		enabled: false
	}

	constructor(props, context) {
		super(props, context);

		this.onClick = this.onClick.bind(this);

		this._eventSub = {
			subscriber: this,
			event: ["mpdstatus"]
		};
		props.events.subscribe(this._eventSub);
	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus":this.mpdstatus(event.data);break;
		}
	}

	mpdstatus(mpds){
	var playing=false;var paused=false;var enabled = false;
	if(mpds.state == 2)//play
		playing = true;
	else if(mpds.state == 3)//pause
		paused = true;
	else if(mpds.state == 1){//stop
		playing = false;
		paused = false;
	}
	if(mpds.queueLength > 0 )
		enabled = true
	// C-10 等值守卫：playing/paused/enabled 三个标量与现 state 全等 ⇒ 这条广播没有任何可显示的
	// 变化（mpd 每秒推一条 state，播放态不变时这里是纯白渲染），直接返回不 setState。
	// 读 liveState（preact 的排队增量在 __s 里，见文件头注释），不读 this.state。
	var cur = liveState(this);
	if (cur.playing === playing && cur.paused === paused && cur.enabled === enabled)
		return;
	this.setState({paused: paused, playing: playing, enabled: enabled});
	}

	playerStart(playing) {
		this.setState({paused: false, playing: true, enabled: true});
	}

	playerFinish(playing) {
		this.setState({paused: false, playing: false});
	}

	playerPause(playing) {
		this.setState({paused: true});
	}

	onClick() {
		this.props.events.publish({event: "playerToggle"});
	}

	render() {
		return (
			<button className={"ui6-pb-btn " + (this.state.enabled ? "" : "disabled")}
				title={this.props.label} onClick={this.onClick}>
				<i className={this.state.paused || !this.state.playing ? "play icon" : "pause icon"} />
				<span className="ui6-pb-cap">{this.props.label}</span>
			</button>
		);
	}
}

export class PlayerStopButton extends Component {
	state = {
		enabled: false
	}

	constructor(props, context) {
		super(props, context);

		this.onClick = this.onClick.bind(this);

		this._eventSub = {
			subscriber: this,
			event: ["mpdstatus"]
		};
		props.events.subscribe(this._eventSub);
	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus":this.mpdstatus(event.data);break;
		}
	}

	mpdstatus(mpds){
		var enabled = true;
		if(mpds.state == 1) //stop
			enabled = false
		// C-10 等值守卫：enabled 是标量，与现 state 等值就吞掉这条每秒一次的广播。
		if (liveState(this).enabled === enabled)
			return;
		this.setState({enabled: enabled});
	}	


	playerFinish(playing) {
		this.setState({enabled: false});
	}

	onClick() {

		this.props.events.publish({event: "playerStop"});
	}

	render() {
		return (
			<button className={"ui icon button " + (this.state.enabled ? "" : "disabled")} onClick={this.onClick}>
				<i className="stop icon" />
			</button>
		);
	}
}

export class PlayerNextButton extends Component {
	state = {
		enabled: false
	}

	constructor(props, context) {
		super(props, context);

		this.onClick = this.onClick.bind(this);

		this._eventSub = {
			subscriber: this,
			event: ["mpdstatus"]
		};
		props.events.subscribe(this._eventSub);
	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus":this.mpdstatus(event.data);break;
		}
	}

	mpdstatus(mpds){
		var enabled = false;
		if(mpds.queueLength > 0)
			enabled = true
		// C-10 等值守卫：enabled 是标量，队列长度没变 ⇒ 按钮可用性没变，不 setState。
		if (liveState(this).enabled === enabled)
			return;
		this.setState({enabled: enabled});
	}	

	onClick() {
		this.props.events.publish({event: "playerNext"});
	}

	render() {
		return (
			<button className={"ui6-pb-btn " + (this.state.enabled ? "" : "disabled")}
				title={this.props.label} onClick={this.onClick}>
				<i className="fast forward icon" />
				<span className="ui6-pb-cap">{this.props.label}</span>
			</button>
		);
	}
}

export class PlayerPriorButton extends Component {
	state = {
		enabled: false
	}

	constructor(props, context) {
		super(props, context);

		this.onClick = this.onClick.bind(this);

		this._eventSub = {
			subscriber: this,
			event: ["mpdstatus"]
		};
		props.events.subscribe(this._eventSub);
	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus":this.mpdstatus(event.data);break;
		}
	}

	mpdstatus(mpds){
		var enabled = false;
		if(mpds.queueLength > 0)
			enabled = true
		// C-10 等值守卫：enabled 是标量，队列长度没变 ⇒ 按钮可用性没变，不 setState。
		if (liveState(this).enabled === enabled)
			return;
		this.setState({enabled: enabled});
	}		

	onClick() {
		this.props.events.publish({event: "playerPrevious"});
	}

	render() {
		return (
			<button className={"ui6-pb-btn " + (this.state.enabled ? "" : "disabled")}
				title={this.props.label} onClick={this.onClick}>
				<i className="fast backward icon" />
				<span className="ui6-pb-cap">{this.props.label}</span>
			</button>
		);
	}
}

export class PlayerShuffleButton extends Component {
	state = {
		shuffle: false
	}

	constructor(props, context) {
		super(props, context);
		this.onClick = this.onClick.bind(this);
		this._eventSub = {
			subscriber: this,
			event: ["mpdstatus"]
		};
		props.events.subscribe(this._eventSub);

	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus":this.mpdstatus(event.data);break;
		}
	}	

	mpdstatus(mpds){
		var enabled = false;
		if((mpds.random == 0)&&(this.state.shuffle == true))
			this.setState({shuffle: false});
		if((mpds.random == 1)&&(this.state.shuffle == false))
			this.setState({shuffle: true});
	}		

	onClick() {
		if(this.state.shuffle == false)
			sendCommand(EVENTS.MPD_API_TOGGLE_RANDOM + ',1');
		else
			sendCommand(EVENTS.MPD_API_TOGGLE_RANDOM + ',0');
	}

	render() {
		return (
			<button className="ui icon button" onClick={this.onClick}>
				<i className={"random icon " + (this.state.shuffle ? "red" : "")} />
			</button>
		);
	}
}

/**
* Repeat / single / consume toggle buttons.
*
* The active state always follows the server broadcast ("mpdstatus", taken from
* the mpd state message), so several browsers on the same queue stay in sync.
* The value sent is the opposite of the last known server state.
*/
export class PlayerModeButton extends Component {
	state = {
		active: false
	}

	constructor(props, context) {
		super(props, context);
		this.onClick = this.onClick.bind(this);
		this._eventSub = {
			subscriber: this,
			event: ["mpdstatus"]
		};
		props.events.subscribe(this._eventSub);
	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		switch (event.event) {
			case "mpdstatus": this.mpdstatus(event.data); break;
		}
	}

	mpdstatus(mpds) {
		/* 显示按服务端真值（state 广播的 repeat 是 mpd 的 repeat 档：0 关 / 1 整队列 / 2 单曲）：
		 *  - 「循环」在 repeat >= 1 时都算开（服务端回 2 时界面不再显示成「不循环」）；
		 *  - 「单曲」在 single==1 或 repeat==2 时算开（mpd 0.19+ 的 single 就是 repeat 档 2，
		 *    老/新协议两种回法都要认）；
		 *  - 其余（consume）保持原样。三个按钮各自独立，互不带动。 */
		var repeat = Number(mpds.repeat);
		if (!isFinite(repeat)) repeat = 0;
		var active;
		if (this.props.param === 'repeat') {
			active = repeat >= 1;
		} else if (this.props.param === 'single') {
			active = (Number(mpds.single) == 1) || repeat == 2;
		} else {
			active = (mpds[this.props.param] == 1);
		}
		if (active != this.state.active)
			this.setState({active: active});
	}

	onClick() {
		/* 循环 = 整个队列循环：只发 1 与 0。不发 2（mpd 的 2 是单曲档，属「单曲」按钮），
		 * 也不带动 single。值 = 服务端当前真值的反面（state 广播是唯一真相）。 */
		sendCommand(this.props.command + "," + (this.state.active ? 0 : 1));
	}

	render() {
		return (
			<button className="ui icon button" title={this.props.title} onClick={this.onClick}>
				<i className={this.props.icon + " icon " + (this.state.active ? "red" : "")} />
			</button>
		);
	}
}
