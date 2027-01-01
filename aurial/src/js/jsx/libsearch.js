import { h, Component } from 'preact';
import {SecondsToTime} from '../util'
import {t} from '../i18n'
import {sendCommand} from '../mpdws'
import {EVENTS} from '../wsProtocol.js'

/*
 * B3 服务端搜索（2027-01-01，只动前端；服务端 C/C++ 一行未改）。
 *
 * 命令与回包形状逐字抄服务端代码，不改格式：
 *   发 `MPD_API_SEARCH,<searchstr>`
 *     取证 src/mpd_client.c:1039-1052 —— 第一逗号之后的全部就是查询串
 *     （`get_arg1` 取证 :651-653），查询串里带逗号不会被截断。
 *     服务端按「任意标签匹配」搜索整库（mpd_search_add_any_tag_constraint，:1816），
 *     最多回 300 条，第 301 条起用 {"type":"wrap"} 收尾（取证 :1841-1849）。
 *   回 `{"type":"search","data":[ ... ]}`            取证 src/mpd_client.c:1821
 *     歌曲 {"type":"song","uri":…,"duration":N,"title":…,"artist":…,"album":…}
 *          取证 src/mpd_client.c:1826-1836（browse 不回 artist/album，搜索回）
 *     收尾 {"type":"wrap"}                            取证 :1845
 *   出错时服务端出 {"type":"error","data":"<msg>"}（取证 :1855 经 jb_error_json，
 *   形状取证 :675）—— 本组件把它显示成一行可见提示，不静默。
 *
 * 回包经 player.js 广播成事件 "mpdMessage"（取证 src/js/jsx/player.js:118-121）。
 * 入队沿用既有封装（事件 playerEnqueue，消费方 player.js:245-330），
 * 每条两个动作：只入队 ADD / 入队并播放 ADDPLAY；
 * url 给搜索回包的 uri（服务端入队把它交给 mpd_run_add_id，取证 src/mpdqueue.cpp:142）。
 *
 * 空查询不发命令（判据在 submit 里，见下方 trim 分支）。
 */

function songRow(e) {
	return {
		uri: String(e.uri == null ? '' : e.uri),
		title: String(e.title == null ? '' : e.title),
		artist: String(e.artist == null ? '' : e.artist),
		album: String(e.album == null ? '' : e.album),
		duration: Number(e.duration) || 0
	};
}

export default class LibrarySearch extends Component {
	state = {
		term: '',
		submitted: '',
		searching: false,
		results: [],
		wrapped: false,
		error: ''
	}

	constructor(props, context) {
		super(props, context);
		this._eventSub = {
			subscriber: this,
			event: ["mpdMessage"]
		};
		props.events.subscribe(this._eventSub);

		this.onInput = this.onInput.bind(this);
		this.onDocumentKeyDown = this.onDocumentKeyDown.bind(this);
		this.submit = this.submit.bind(this);
		this.clear = this.clear.bind(this);
		this.enqueueRow = this.enqueueRow.bind(this);
		this.playRow = this.playRow.bind(this);
	}

	/* 回车提交走 document 级 keydown（照 browser.js:47-52 的既有做法）。
	 * 不用 <input onKeyDown>：本仓库 preact 10 把 onKeyDown 绑到原生事件名 "key"
	 * （取证 node_modules/preact/dist/preact.js:1 属性分支 `o=l.toLowerCase()...l.slice(2)`，
	 *  "keydown" 不是元素属性 ⇒ 退化成 "key"）⇒ 在浏览器里根本不会触发。 */
	componentDidMount() {
		document.addEventListener('keydown', this.onDocumentKeyDown);
	}

	componentWillUnmount() {
		document.removeEventListener('keydown', this.onDocumentKeyDown);
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	onDocumentKeyDown(e) {
		if (!e || e.key !== 'Enter') return;
		if (!this.searchInput || e.target !== this.searchInput) return;
		this.submit();
	}

	onInput(e) {
		this.setState({term: String((e && e.target && e.target.value) || '')});
	}

	submit() {
		var term = String(this.state.term || '').trim();
		// 空查询不发命令（服务端会按空约束回整库）
		if (term === '') {
			this.setState({submitted: '', searching: false, results: [], wrapped: false, error: ''});
			return;
		}
		this.setState({submitted: term, searching: true, results: [], wrapped: false, error: ''});
		sendCommand(EVENTS.MPD_API_SEARCH + ',' + term);
	}

	clear() {
		if (this.searchInput) this.searchInput.value = '';
		this.setState({term: '', submitted: '', searching: false, results: [], wrapped: false, error: ''});
	}

	receive(event) {
		if (event.event !== 'mpdMessage') return;
		var msg = event.data;
		if (!msg) return;
		if (msg.type === EVENTS.SEARCH) {
			if (!this.state.searching) return;
			var raw = Array.isArray(msg.data) ? msg.data : [];
			var out = [];
			var wrapped = false;
			for (var i = 0; i < raw.length; i++) {
				var row = raw[i];
				if (!row || typeof row !== 'object') continue;
				if (row.type === EVENTS.WRAP) { wrapped = true; continue; }
				if (row.type !== EVENTS.SONG) continue;
				out.push(songRow(row));
			}
			this.setState({results: out, wrapped: wrapped, searching: false, error: ''});
		} else if (msg.type === 'error') {
			// 'error' 同词两义（WS type 与消息严重级），不进 wsProtocol 表；只在本组件显示
			if (!this.state.searching) return;
			this.setState({searching: false, results: [], wrapped: false,
				error: String((msg.data == null ? '' : msg.data))});
		}
	}

	/* 入队两个动作：逐字照 settings.js:425-436 的既有封装形状（事件 playerEnqueue） */
	sendToQueue(row, play) {
		if (!row || !row.uri) return;
		if (!this.props.events) return;
		this.props.events.publish({
			event: 'playerEnqueue',
			data: {action: play ? 'ADDPLAY' : 'ADD', tracks: [{
				artist: row.artist, album: row.album, title: row.title,
				url: row.uri, source: 'local', duration: row.duration
			}]}
		});
	}

	enqueueRow(row) {
		this.sendToQueue(row, false);
	}

	playRow(row) {
		this.sendToQueue(row, true);
	}

	render() {
		var self = this;
		var results = Array.isArray(this.state.results) ? this.state.results : [];
		var done = !this.state.searching && this.state.submitted !== '';
		var rows = results.map(function (row, i) {
			return (
				<div className="ui6-ls-row" key={row.uri || i} data-uri={row.uri}>
					<span className="ui6-ls-title" title={row.uri}>{row.title || row.uri}</span>
					<span className="ui6-ls-artist">{row.artist}</span>
					<span className="ui6-ls-album">{row.album}</span>
					<span className="ui6-ls-dur">{SecondsToTime(row.duration)}</span>
					<span className="ui6-ls-ops">
						<button className="ui mini primary button ui6-ls-play" data-uri={row.uri}
							onClick={function () { self.playRow(row); }}>
							{t('search.play')}
						</button>
						<button className="ui mini basic button ui6-ls-enq" data-uri={row.uri}
							onClick={function () { self.enqueueRow(row); }}>
							{t('panel.enqueue')}
						</button>
					</span>
				</div>
			);
		});

		return (
			<div className="ui6-lsearch" data-ui6="libsearch" data-count={results.length}
				data-searching={this.state.searching ? '1' : '0'}>
				<div className="ui6-ls-bar">
					<input className="ui6-ls-input" type="text" placeholder={t('search.placeholder')}
						value={this.state.term} onInput={this.onInput}
						ref={(el) => { this.searchInput = el; }} />
					<button className="ui mini primary button ui6-ls-submit" onClick={this.submit}
						disabled={this.state.searching}>
						{t('search.submit')}
					</button>
					<button className="ui mini basic button ui6-ls-clear" onClick={this.clear}>
						{t('search.clear')}
					</button>
				</div>
				{this.state.searching ? <div className="ui6-ls-loading">{t('search.searching')}</div> : null}
				{this.state.error ? <div className="ui6-ls-error">{this.state.error}</div> : null}
				{done && results.length === 0 && this.state.error === '' ?
					<div className="ui6-ls-empty">{t('search.noResults', {term: this.state.submitted})}</div> : null}
				{rows.length > 0 ? (
					<div className="ui6-ls-list" data-term={this.state.submitted}>{rows}</div>
				) : null}
				{rows.length > 0 && this.state.wrapped ?
					<div className="ui6-ls-more">{t('search.more')}</div> : null}
				{this.state.submitted === '' && !this.state.searching ?
					<div className="ui6-ls-hint">{t('search.hint')}</div> : null}
			</div>
		);
	}
}
