/*
 * 酷我（kuwo.cn）在线搜索播放的纯函数模块（UI-5 / G2b）—— clean-room 自写，GPL-2.0。
 *
 * 形状：CommonJS（module.exports 导出），既能被 node 直接 require 跑单测
 * （`node src/js/jsx/kw.test.js`），也能被 webpack 里的 preact 组件 import
 * （babel 把 import 编译成 require），与 lrc.js / lxhost.js 同一套写法。
 *
 * 红线（spec/ui5.md §三）：
 *   - 全部纯函数：输入字符串/对象，输出字符串/数组/对象，不持有任何全局状态；
 *   - **不发网络**：本文件里没有任何网络调用 API，任何请求都由调用方（sources.js）
 *     经**同源代流**发出 —— 酷我 wapi 的 Access-Control-Allow-Origin 只放
 *     https://www.kuwo.cn（取证 README §4），浏览器直连必被 CORS 挡；
 *   - 不碰浏览器本地存储（kw.test.js 逐字断言本文件源码不含这两类标识）；
 *   - 零依赖：不引任何包（连 node 核心模块都不引）。
 *
 * 接口事实**全部来自 2026-12-29/30 实测取证**（/home/loong/文档/Develop/kw_probe_20261230/README.md，
 * 原始响应在同目录 raw/）；取证未覆盖的行为一律不猜，见 work/ui1/RESULT-ui5.md §六。
 *   搜索：/openapi/v1/www/search/searchMusicBykeyWord?key=&pn=&rn=      （pn 从 1 起，rn 本批固定 20）
 *   取链：/api/v1/www/music/playUrl?mid=<rid>&type=music                （成功 data.url；失败 code/msg）
 *   歌词：/openapi/v1/www/lyric/getlyric?musicId=<rid>                  （data.lrclist[] = {lineLyric, time}）
 * 注入头逐字（spec §二 与 brief §2）：Referer https://www.kuwo.cn/ + G3 那个固定 UA。
 */

/* ---------------- 取证常量（逐字，不许自扩） ---------------- */

var KUWO_HOST = 'https://wapi.kuwo.cn';
var KUWO_SOURCE = 'kuwo';
var KUWO_HOMEPAGE = 'https://www.kuwo.cn';
var KUWO_REFERER = 'https://www.kuwo.cn/';
// 与 G3 代流的固定 UA 逐字一致（sources.js 的 RELAY_DEFAULT_UA / jukebox-relay.py 常量）
var KUWO_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

var SEARCH_PATH = '/openapi/v1/www/search/searchMusicBykeyWord';
var PLAYURL_PATH = '/api/v1/www/music/playUrl';
var LYRIC_PATH = '/openapi/v1/www/lyric/getlyric';

// 取证未测 rn/pn 上限 ⇒ 本批 rn 固定 20，"下一页"无上限保护（spec §六.1，写进结论）
var SEARCH_RN = 20;
var SEARCH_PN_MIN = 1;

var TARGET_URL_RX = /^https?:\/\//;
var PLAYURL_OK_RX = /^https?:\/\//;

/** 注入给代流的头 JSON 文本（逐字两键：Referer + User-Agent） */
function kuwoHeadersJson() {
	return JSON.stringify({ 'Referer': KUWO_REFERER, 'User-Agent': KUWO_USER_AGENT });
}

/* ---------------- 目标 URL 构造（只构造，不发请求） ---------------- */

function intOf(value, fallback) {
	var n = Math.floor(Number(value));
	if (!isFinite(n) || n <= 0) return fallback;
	return n;
}

/** 搜索目标 URL：key 一律 URL 编码（取证：含逗号的未编码 key 直接 HTTP 500），pn 从 1 起 */
function searchTargetUrl(keyword, pn, rn) {
	var key = encodeURIComponent(String(keyword == null ? '' : keyword));
	var page = intOf(pn, SEARCH_PN_MIN);
	if (page < SEARCH_PN_MIN) page = SEARCH_PN_MIN;
	var size = intOf(rn, SEARCH_RN);
	return KUWO_HOST + SEARCH_PATH + '?key=' + key + '&pn=' + page + '&rn=' + size;
}

/* ---------------- 旧版搜索接口（2026-12-30 实测：wapi 搜索对任意 key 只回同一批无关结果） ---------------- */

var SEARCH_OLD_HOST = 'http://search.kuwo.cn';
var SEARCH_OLD_PATH = '/r.s';

var SEARCH_OLD_TYPES = ['music', 'artist', 'album', 'playlist'];

/** 检索类型归一化：只认实测过的四类，其它一律回 music（缺省也是 music） */
function normalizeSearchType(ft) {
	var type = (ft == null) ? 'music' : String(ft);
	return SEARCH_OLD_TYPES.indexOf(type) >= 0 ? type : 'music';
}

/**
 * 旧版搜索目标 URL（2026-12-30 实测：r.s 对「光辉岁月」20/20 命中，wapi 对任意 key 只回 4 条无关热门）。
 * pn 入参仍是 1 起（与 wapi 那条同形），旧接口用 0 起的 pn。
 * ft（检索类型，放最后，缺省 'music'）：music / artist / album / playlist 全 200（2026-12-30 实测）。
 */
function searchOldTargetUrl(keyword, pn, rn, ft) {
	var key = encodeURIComponent(String(keyword == null ? '' : keyword));
	var page = intOf(pn, SEARCH_PN_MIN);
	if (page < SEARCH_PN_MIN) page = SEARCH_PN_MIN;
	var size = intOf(rn, SEARCH_RN);
	var type = normalizeSearchType(ft);
	return SEARCH_OLD_HOST + SEARCH_OLD_PATH + '?all=' + key + '&ft=' + type + '&itemset=web_2013&client=kt&pn=' +
		(page - 1) + '&rn=' + size + '&rformat=json&encoding=utf8';
}

/** 取链目标 URL（取证参数逐字：mid + type=music） */
function playUrlTargetUrl(mid) {
	return KUWO_HOST + PLAYURL_PATH + '?mid=' + encodeURIComponent(String(mid == null ? '' : mid)) +
		'&type=music';
}

/** 歌词目标 URL（取证参数逐字：musicId） */
function lyricTargetUrl(musicId) {
	return KUWO_HOST + LYRIC_PATH + '?musicId=' + encodeURIComponent(String(musicId == null ? '' : musicId));
}

/**
 * 经代流包装（形状逐字 spec §一.4）：`<代流基址>?u=<encodeURIComponent(目标)>&h=<base64(JSON 头)>`
 * 基址归一化与 G3 的 relayTargetUrl 同形：去尾斜杠/尾 ?，只写到 scheme://host:port 时补 /stream。
 * 本函数只产字符串，不发请求；h 的 base64 由调用方算（浏览器 btoa），kw.js 不碰浏览器 API。
 */
function relayWrappedUrl(target, base, headersB64) {
	var t = String(target || '');
	if (!TARGET_URL_RX.test(t)) return t;               // 非 http(s) 目标不包装
	var endpoint = String(base == null ? '' : base).trim().replace(/\?+$/, '').replace(/\/+$/, '');
	if (endpoint === '') return '';                      // 没基址 ⇒ 交调用方判失败（不猜地址）
	// G7-S3：以 / 开头的同源相对基址不补 /stream（本体的端点就叫 /api/proxy）
	var link = (/\/stream$/.test(endpoint) || endpoint.charAt(0) === '/' ? endpoint : endpoint + '/stream');
	return link + '?u=' + encodeURIComponent(t) + '&h=' + String(headersB64 == null ? '' : headersB64);
}

/* ---------------- 歌名解码 ---------------- */

/**
 * `name` 解码：取证里 name 常是 URL 编码串（%E5%87%8C%E6%99%A8%E4%B8%89%E7%82%B9 = 凌晨三点），
 * 也有 UUID 串（UGC 上传）。解码失败（裸 % 之类的畸形串）**保留原串**，不抛异常。
 */
function decodeName(name) {
	var raw = String(name == null ? '' : name);
	if (raw.indexOf('%') < 0) return raw;
	var out = raw;
	try { out = decodeURIComponent(raw); } catch (e) { out = raw; }
	return out;
}

/* ---------------- 小工具 ---------------- */

function pad2(n) { var v = Math.floor(Number(n)); return (v < 10 ? '0' : '') + v; }

/** 秒 → 取证的百分秒文本（9 → "9.00"，54.7 → "54.70"，116.259995 → "116.26"） */
function secondsText(seconds) {
	var v = Number(seconds);
	if (!isFinite(v) || v < 0) v = 0;
	return v.toFixed(2);
}

/** 秒 → 现成 lrc.js 认的形状 `mm:ss.xx`（lrc.js 的 TIME_RX 只认 mm:ss[.xx]，不改它） */
function clockText(seconds) {
	var v = Number(seconds);
	if (!isFinite(v) || v < 0) v = 0;
	var cs = Math.round(v * 100);
	var m = Math.floor(cs / 6000);
	var s = Math.floor((cs % 6000) / 100);
	var hundred = cs % 100;
	return pad2(m) + ':' + pad2(s) + '.' + pad2(hundred);
}

function textOf(v) { return String(v == null ? '' : v); }

function timeOf(entry) {
	var v = Number(entry == null ? NaN : entry.time);
	if (!isFinite(v) || v < 0) return null;   // 取证只给非负秒；畸形值 ⇒ 调用方跳过该行
	return v;
}

function msgOf(obj, fallback) {
	var msg = textOf(obj.msg);
	return msg === '' ? (fallback || '') : msg;
}

/* ---------------- 搜索响应解析 ---------------- */

/**
 * 解析搜索响应（取证形状：顶层 code/msg/data{total,list[]}，list 条目 22 键）。
 * 返回 `{ok, total, items, empty, error}`：
 *   items = [{rid, musicrid, name(已解码), rawName, artist, album, songTimeMinutes, duration}]
 *   total = data.total 的数值（非数字 ⇒ null），empty = 条目 0 条（界面判「没有搜到」）
 *   code 非 200 ⇒ ok=false，error = 平台 msg 原文（界面一行红字，逐字展示）
 */
function parseSearchResponse(data) {
	var obj = (data && typeof data === 'object') ? data : null;
	if (obj === null) return { ok: false, total: null, items: [], empty: true, error: '酷我搜索没有返回 JSON 对象' };

	var code = Number(obj.code);
	var msg = msgOf(obj, '酷我搜索请求失败');
	if (obj.code != null && isFinite(code) && code !== 200) {
		return { ok: false, total: null, items: [], empty: true, error: msg };
	}

	var payload = (obj.data && typeof obj.data === 'object') ? obj.data : {};
	var rawList = (payload.list instanceof Array) ? payload.list : [];
	var totalNum = Number(payload.total);
	var items = [];
	for (var i = 0; i < rawList.length; i++) {
		var row = rawList[i];
		if (!row || typeof row !== 'object') continue;
		items.push({
			rid: Number(row.rid),
			musicrid: textOf(row.musicrid),
			name: decodeName(row.name),
			rawName: textOf(row.name),
			artist: textOf(row.artist),
			album: textOf(row.album),
			songTimeMinutes: textOf(row.songTimeMinutes),
			duration: Number(row.duration)
		});
	}
	return {
		ok: true,
		total: isFinite(totalNum) ? totalNum : null,
		items: items,
		empty: items.length === 0,
		error: ''
	};
}

/* ---------------- 旧版搜索响应解析（单引号伪 JSON） ---------------- */

function oldTextOf(v) {
	return textOf(v).replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/\s+/g, ' ').trim();
}

/**
 * 解析旧版搜索响应：body 是单引号伪 JSON（不是合法 JSON），先转成标准 JSON 再取列表。
 * ft（检索类型，第二形参，缺省 'music'；旧行为逐字不变）：
 *   music    → abslist[]（rid/name/artist/album/DURATION）
 *   artist   → abslist[]（ARTIST/ARTISTID/PICPATH/SONGNUM/ALBUMNUM/COUNTRY）
 *   album    → albumlist[]（albumid/name/artist/pub/pic/musiccnt/company）
 *   playlist → abslist[]（playlistid/name/nickname/songnum/pic/intro/playcnt）
 * 总数在 HIT 或 total（旧 music 响应沿用 TOTAL）。
 * 返回形状与 parseSearchResponse 相同：{ok, total, items, empty, error}
 */
function parseOldSearchResponse(text, ft) {
	var type = normalizeSearchType(ft);
	var raw = textOf(text);
	if (raw === '') return { ok: false, total: null, items: [], empty: true, error: '酷我搜索没有返回内容' };
	var conv = raw
		.replace(/([{,]\s*)'([A-Za-z_0-9]+)':/g, '$1"$2":')
		.replace(/:\s*'([^']*)'/g, function (m, v) { return ':' + JSON.stringify(v); });
	var obj = null;
	try { obj = JSON.parse(conv); } catch (e) { obj = null; }
	if (!obj || typeof obj !== 'object') return { ok: false, total: null, items: [], empty: true, error: '酷我搜索响应解析失败' };
	var items = [];
	if (type === 'artist') {
		var aList = (obj.abslist instanceof Array) ? obj.abslist : [];
		for (var ai = 0; ai < aList.length; ai++) {
			var arow = aList[ai];
			if (!arow || typeof arow !== 'object') continue;
			var aname = oldTextOf(arow.ARTIST);
			if (aname === '') continue;
			items.push({
				id: Number(arow.ARTISTID),
				name: aname,
				artist: aname,
				pic: textOf(arow.PICPATH),
				songCount: Number(arow.SONGNUM),
				albumCount: Number(arow.ALBUMNUM),
				country: oldTextOf(arow.COUNTRY)
			});
		}
	} else if (type === 'album') {
		var bList = (obj.albumlist instanceof Array) ? obj.albumlist : [];
		for (var bi = 0; bi < bList.length; bi++) {
			var brow = bList[bi];
			if (!brow || typeof brow !== 'object') continue;
			var bname = oldTextOf(brow.name);
			if (bname === '') continue;
			items.push({
				id: Number(brow.albumid),
				name: bname,
				artist: oldTextOf(brow.artist),
				pub: oldTextOf(brow.pub),
				pic: textOf(brow.pic),
				musicCount: Number(brow.musiccnt),
				company: oldTextOf(brow.company)
			});
		}
	} else if (type === 'playlist') {
		var pList = (obj.abslist instanceof Array) ? obj.abslist : [];
		for (var pi = 0; pi < pList.length; pi++) {
			var prow = pList[pi];
			if (!prow || typeof prow !== 'object') continue;
			var pname = oldTextOf(prow.name);
			if (pname === '') continue;
			items.push({
				id: Number(prow.playlistid),
				name: pname,
				nickname: oldTextOf(prow.nickname),
				songCount: Number(prow.songnum),
				pic: textOf(prow.pic),
				intro: oldTextOf(prow.intro),
				playCount: Number(prow.playcnt)
			});
		}
	} else {
		var rawList = (obj.abslist instanceof Array) ? obj.abslist : [];
		for (var i = 0; i < rawList.length; i++) {
			var row = rawList[i];
			if (!row || typeof row !== 'object') continue;
			var dur = Number(row.DURATION);
			var ridText = textOf(row.DC_TARGETID);
			var mr = textOf(row.MUSICRID).replace(/^[A-Za-z]+_/, '');
			var rid = Number(ridText || mr);
			if (!(rid > 0)) continue;
			items.push({
				rid: rid,
				musicrid: textOf(row.MUSICRID),
				name: oldTextOf(row.SONGNAME || row.NAME),
				rawName: textOf(row.SONGNAME || row.NAME),
				artist: oldTextOf(row.ARTIST),
				album: oldTextOf(row.ALBUM),
				songTimeMinutes: (isFinite(dur) && dur > 0) ? (pad2(Math.floor(dur / 60)) + ':' + pad2(dur % 60)) : '',
				duration: isFinite(dur) ? dur : 0
			});
		}
	}
	var totalRaw = (obj.TOTAL != null) ? obj.TOTAL : ((obj.HIT != null) ? obj.HIT : obj.total);
	var totalNum = Number(totalRaw);
	return { ok: true, total: isFinite(totalNum) ? totalNum : null, items: items, empty: items.length === 0, error: '' };
}

/* ---------------- 取链响应解析 ---------------- */

/**
 * 解析取链响应（取证形状：成功 `{code:200,data:{url}}`；
 * 付费 `{code:-1,msg:"该歌曲为付费内容，请下载酷我音乐客户端后付费收听"}`；下线 code=-1001）。
 * 返回 `{ok, url, msg, code, error}`：失败时 msg = 平台 msg **原文**（界面逐字一行显示）。
 * 付费判定本批**只认取链接口的 code/msg**（spec §六.3：pay/isListenFee/payInfo 语义未取证）。
 */
function parsePlayUrlResponse(data) {
	var obj = (data && typeof data === 'object') ? data : null;
	if (obj === null) return { ok: false, url: '', msg: '', code: null, error: '酷我取链没有返回 JSON 对象' };

	var code = (obj.code == null) ? null : Number(obj.code);
	var payload = (obj.data && typeof obj.data === 'object') ? obj.data : null;
	var url = payload ? textOf(payload.url) : '';
	if (url !== '' && PLAYURL_OK_RX.test(url)) {
		return { ok: true, url: url, msg: msgOf(obj, ''), code: code, error: '' };
	}

	var fallback = '酷我取链失败';
	if (payload === null) fallback = '酷我取链没有返回 data';
	var msg = msgOf(obj, fallback);
	return { ok: false, url: '', msg: msg, code: code, error: msg };
}

/* ---------------- 歌词：lrclist → LRC ---------------- */

/**
 * 取证形状 `data.lrclist[] = {lineLyric, time:"9.61"(字符串秒)}` → LRC 文本，
 * 行首逐字 `[{time.toFixed(2)}]{lineLyric}`（spec §一.3；取证产物 raw/lrc_19534406.lrc 同形）。
 * time 不是非负数字的行跳过（取证只出现非负秒，畸形值不自扩规则）。
 */
function lrclistToLrc(list) {
	if (!(list instanceof Array)) return '';
	var rows = [];
	for (var i = 0; i < list.length; i++) {
		var t = timeOf(list[i]);
		if (t === null) continue;
		rows.push('[' + secondsText(t) + ']' + textOf(list[i].lineLyric));
	}
	return rows.join('\n');
}

/** 同一批行转成现成歌词面板（lrc.js，逐字不改）认得的 `mm:ss.xx` 形状 */
function lrclistToPanelLrc(list) {
	if (!(list instanceof Array)) return '';
	var rows = [];
	for (var i = 0; i < list.length; i++) {
		var t = timeOf(list[i]);
		if (t === null) continue;
		rows.push('[' + clockText(t) + ']' + textOf(list[i].lineLyric));
	}
	return rows.join('\n');
}

/**
 * 解析歌词响应（取证形状：`data.lrclist[]`；不存在的 rid ⇒ `{"code":200,"data":{}}` ⇒ 判无词；
 * 缺 musicId ⇒ code -1121；`musicId=abc` ⇒ code -1 msg 参数错误）。
 * 返回 `{ok, empty, count, lrc(取证形状), panelLrc(面板形状), error}`。
 */
function parseLyricResponse(data) {
	var obj = (data && typeof data === 'object') ? data : null;
	if (obj === null) return { ok: false, empty: true, count: 0, lrc: '', panelLrc: '', error: '酷我歌词没有返回 JSON 对象' };

	var code = Number(obj.code);
	if (obj.code != null && isFinite(code) && code !== 200) {
		var bad = msgOf(obj, '酷我取词失败');
		return { ok: false, empty: true, count: 0, lrc: '', panelLrc: '', error: bad };
	}

	var payload = (obj.data && typeof obj.data === 'object') ? obj.data : {};
	var list = (payload.lrclist instanceof Array) ? payload.lrclist : [];
	var rows = [];
	for (var i = 0; i < list.length; i++) {
		if (timeOf(list[i]) !== null) rows.push(list[i]);
	}
	var empty = rows.length === 0;
	return {
		ok: true,
		empty: empty,
		count: rows.length,
		lrc: empty ? '' : lrclistToLrc(rows),
		panelLrc: empty ? '' : lrclistToPanelLrc(rows),
		error: ''
	};
}

module.exports = {
	KUWO_HOST: KUWO_HOST,
	KUWO_SOURCE: KUWO_SOURCE,
	KUWO_HOMEPAGE: KUWO_HOMEPAGE,
	KUWO_REFERER: KUWO_REFERER,
	KUWO_USER_AGENT: KUWO_USER_AGENT,
	SEARCH_PATH: SEARCH_PATH,
	PLAYURL_PATH: PLAYURL_PATH,
	LYRIC_PATH: LYRIC_PATH,
	SEARCH_RN: SEARCH_RN,
	kuwoHeadersJson: kuwoHeadersJson,
	searchTargetUrl: searchTargetUrl,
	searchOldTargetUrl: searchOldTargetUrl,
	playUrlTargetUrl: playUrlTargetUrl,
	lyricTargetUrl: lyricTargetUrl,
	relayWrappedUrl: relayWrappedUrl,
	decodeName: decodeName,
	secondsText: secondsText,
	clockText: clockText,
	parseSearchResponse: parseSearchResponse,
	parseOldSearchResponse: parseOldSearchResponse,
	parsePlayUrlResponse: parsePlayUrlResponse,
	parseLyricResponse: parseLyricResponse,
	lrclistToLrc: lrclistToLrc,
	lrclistToPanelLrc: lrclistToPanelLrc
};
