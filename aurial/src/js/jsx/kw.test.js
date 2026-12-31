#!/usr/bin/env node
/*
 * 酷我纯函数模块单测（UI-5 / G2b）—— 零依赖：只 require('./kw')、require('./lrc') 与 node 自带的 fs。
 *     node src/js/jsx/kw.test.js
 * 末行必须 `KW-TEST passed=<N> failed=0`（闸门 bin/gate-ui5.sh 逐字判这一行）。
 *
 * fixture 全部照 2026-12-29/30 取证响应的**形状**内嵌
 * （/home/loong/文档/Develop/kw_probe_20261230/raw/：search_run1.json / kw_Beyond.json /
 *   pu_676689898.json / lrc_19534406.json，失败形状取自 README §2~§4 的逐字返回）。
 *
 * 覆盖（spec/ui5.md §五 列的 13 项 + 本批补充的形状断言）：
 *   1 搜索 URL 的 key 已 URL 编码且含 pn/rn / 2 data.list 解析出 rid/name/artist/album/songTimeMinutes /
 *   3 URL 编码的 name 解码成中文 / 4 decodeURIComponent 抛错保留原串不崩 / 5 total 透出 /
 *   6 空 list 判「没有搜到」/ 7 取链成功返回 url / 8 取链 code=-1 返回 msg 原文 /
 *   9 取链无 data 返回错误串 / 10 lrclist 转 LRC 行首 [秒.两位小数] / 11 data 空对象判无词 /
 *   12 kw.js 源码不含 localStorage / 13 kw.js 源码不含直连 wapi.kuwo.cn 的 fetch /
 *   14 端点路径逐字 / 15 注入头逐字两键 / 16 代流包装形状 ?u=&h= / 17 面板形状可被现成 lrc.js 解析 /
 *   18 歌词 code=-1121 返回 msg 原文 / 19 下线 code=-1001 的 msg 原文 / 20 搜索 code=-1 的 msg 原文。
 */

var fs = require('fs');
var kw = require('./kw');
var lrc = require('./lrc');

var passed = 0;
var failed = 0;

function step(name, cond, detail) {
	if (cond) {
		passed++;
		console.log('ok ' + name);
	} else {
		failed++;
		console.log('FAIL ' + name + (detail ? ': ' + detail : ''));
	}
}

/* ---------- 取证响应形状（fixture，逐字取自取证样例） ---------- */

var SEARCH_FIXTURE = {
	code: 200, msg: 'success', reqId: '06c2b277-5290-4ebe-bbca-87eedd2e19b5', tId: '',
	data: {
		total: '7',
		list: [
			{
				musicrid: 'MUSIC_350122583', artist: '符斐宇', mvpayinfo: {}, pic: '', isstar: 0,
				rid: 350122583, duration: 243, score100: '0', content_type: '0', hasLossless: false,
				hasmv: 0, album: '春冬秋夏', albumid: 17842328, pay: '8913032', artistid: 0,
				albumpic: '', songTimeMinutes: '04:03', isListenFee: false, pic120: '',
				name: '%E5%87%8C%E6%99%A8%E4%B8%89%E7%82%B9', online: 1,
				payInfo: { cannotDownload: 0, cannotOnlinePlay: 0 }
			},
			{
				musicrid: 'MUSIC_5886682', artist: 'BEYOND', mvpayinfo: {}, pic: '', isstar: 0,
				rid: 5886682, duration: 324, score100: '81', content_type: '0', hasLossless: false,
				hasmv: 0, album: '乐与怒', albumid: 2676, pay: '16711935', artistid: 1250,
				albumpic: '', songTimeMinutes: '05:24', isListenFee: true, pic120: '',
				name: '海阔天空-《九五2班》网络电影插曲', online: 1,
				payInfo: { cannotDownload: 0, cannotOnlinePlay: 0 }
			}
		]
	},
	profileId: 'site', curTime: 1798565000000, success: true
};

var PLAY_OK_FIXTURE = {
	code: 200, msg: 'success', reqId: 'cb93cf2d-a87c-43d3-b15a-8f9d260f20ee', tId: '',
	data: { url: 'https://kw-lv.kuwo.cn/c79fe77d442bed2df3145e6038ad439b/6b33edac/resource/30106/trackmedia/M800000KeUxZ1o5fGZ.mp3' },
	profileId: 'site', curTime: 1798565431596, success: true
};
var PLAY_PAY_FIXTURE = { code: -1, msg: '该歌曲为付费内容，请下载酷我音乐客户端后付费收听' };
var PLAY_OFFLINE_FIXTURE = { code: -1001, msg: '该歌曲已下线' };
var PLAY_NODATA_FIXTURE = { code: 200, msg: 'success', data: {} };

var LRC_FIXTURE = {
	code: 200, msg: 'success', reqId: '379bd22f-7bca-4d27-ad73-2bed564c2ea8', tId: '',
	data: {
		lrclist: [
			{ lineLyric: '光辉岁月 - BEYOND', time: '0.0' },
			{ lineLyric: '词：黄家驹', time: '9.61' },
			{ lineLyric: '曲：黄家驹', time: '19.22' },
			{ lineLyric: '钟声响起归家的讯号', time: '28.83' },
			{ lineLyric: '年月把拥有变作失去', time: '54.7' },
			{ lineLyric: '缤纷色彩闪出的美丽', time: '116.259995' }
		]
	},
	profileId: 'site', curTime: 1798565000000, success: true
};
var LRC_EMPTY_FIXTURE = { code: 200, msg: 'success', reqId: 'x', tId: '', data: {}, profileId: 'site', success: true };
var LRC_MISSID_FIXTURE = { code: -1121, msg: 'musicId is required' };
var SEARCH_FAIL_FIXTURE = { code: -1, msg: '请求失败' };

var srcText = fs.readFileSync(require.resolve('./kw'), 'utf8');

/* ---------- 断言 ---------- */

/* 1. 搜索 URL：key 已 URL 编码，且带 pn/rn（spec §一.1） */
var su = kw.searchTargetUrl('凌晨三点', 2, 20);
step('search-url-encoded-key-with-pn-rn',
	su.indexOf('/openapi/v1/www/search/searchMusicBykeyWord?key=%E5%87%8C%E6%99%A8%E4%B8%89%E7%82%B9&pn=2&rn=20') >= 0 &&
	su.indexOf('https://wapi.kuwo.cn') === 0,
	su);

/* 2. data.list 解析出 rid/name/artist/album/songTimeMinutes（spec §五第 2 项） */
var sr = kw.parseSearchResponse(SEARCH_FIXTURE);
step('search-list-five-fields',
	sr.ok === true && sr.items.length === 2 &&
	sr.items[0].rid === 350122583 && sr.items[1].artist === 'BEYOND' &&
	sr.items[1].album === '乐与怒' && sr.items[1].songTimeMinutes === '05:24' &&
	sr.items[1].name === '海阔天空-《九五2班》网络电影插曲',
	JSON.stringify(sr.items));

/* 3. URL 编码的 name 解码成中文（取证脏数据：%E5%87%8C... = 凌晨三点） */
step('name-urlencoded-decoded-to-chinese',
	sr.items[0].name === '凌晨三点' && sr.items[0].rawName === '%E5%87%8C%E6%99%A8%E4%B8%89%E7%82%B9',
	sr.items[0].name);

/* 4. decodeURIComponent 抛错时保留原串不崩（裸 % 的畸形串 / UUID 串原样） */
var broken = kw.decodeName('%E5%87%8C%ZZ%E4%B8%89');
var uuid = kw.decodeName('a76e99b4c5d944fdba3eac64e9d3ecc3');
step('decode-name-failure-keeps-original',
	broken === '%E5%87%8C%ZZ%E4%B8%89' && uuid === 'a76e99b4c5d944fdba3eac64e9d3ecc3' &&
	kw.decodeName(null) === '',
	broken + ' / ' + uuid);

/* 5. total 透出（取证 data.total 是字符串数字） */
step('search-total-passed-through', sr.total === 7, 'total=' + sr.total);

/* 6. 空 list 判「没有搜到」 */
var srEmpty = kw.parseSearchResponse({ code: 200, msg: 'success', data: { total: '0', list: [] } });
step('search-empty-list-flagged', srEmpty.ok === true && srEmpty.empty === true && srEmpty.items.length === 0,
	JSON.stringify(srEmpty));

/* 7. 取链成功返回 data.url（spec §一.2） */
var pu = kw.parsePlayUrlResponse(PLAY_OK_FIXTURE);
step('playurl-success-returns-url',
	pu.ok === true && pu.url === PLAY_OK_FIXTURE.data.url && pu.error === '',
	JSON.stringify(pu));

/* 8. 取链 code=-1 返回 msg 原文（付费判定只认取链的 code/msg，spec §六.3） */
var pay = kw.parsePlayUrlResponse(PLAY_PAY_FIXTURE);
step('playurl-code-minus1-returns-raw-msg',
	pay.ok === false && pay.msg === '该歌曲为付费内容，请下载酷我音乐客户端后付费收听' &&
	pay.error === pay.msg && pay.code === -1 && pay.url === '',
	JSON.stringify(pay));

/* 9. 取链无 data 返回错误串（不静默） */
var nodata = kw.parsePlayUrlResponse(PLAY_NODATA_FIXTURE);
var notjson = kw.parsePlayUrlResponse('<html>502</html>');
step('playurl-without-data-returns-error',
	nodata.ok === false && nodata.error.length > 0 && nodata.url === '' &&
	notjson.ok === false && notjson.error.length > 0,
	JSON.stringify(nodata) + ' / ' + JSON.stringify(notjson));

/* 10. lrclist 转 LRC 行首形状 = [秒.两位小数]（spec §一.3；取证 raw/lrc_19534406.lrc 同形） */
var lrcText = kw.parseLyricResponse(LRC_FIXTURE).lrc;
var lrcRows = lrcText.split('\n');
step('lrclist-to-lrc-seconds-two-decimals',
	lrcRows[0] === '[0.00]光辉岁月 - BEYOND' && lrcRows[1] === '[9.61]词：黄家驹' &&
	lrcRows[4] === '[54.70]年月把拥有变作失去' && lrcRows[5] === '[116.26]缤纷色彩闪出的美丽' &&
	/^\[\d+\.\d{2}\]/.test(lrcRows[0]),
	lrcRows.join(' | '));

/* 11. 歌词 data 为空对象 ⇒ 判「无歌词」（取证：不存在的 rid 返回 data:{}） */
var lrcEmpty = kw.parseLyricResponse(LRC_EMPTY_FIXTURE);
step('lyric-empty-data-flagged-no-lyric',
	lrcEmpty.ok === true && lrcEmpty.empty === true && lrcEmpty.count === 0 && lrcEmpty.lrc === '',
	JSON.stringify(lrcEmpty));

/* 12. kw.js 源码不含 localStorage（搜索/取链/歌词都不落盘） */
step('kw-source-has-no-localStorage',
	srcText.indexOf('localStorage') < 0,
	'localStorage hits=' + (srcText.match(/localStorage/g) || []).length);

/* 13. kw.js 源码不含直连 wapi.kuwo.cn 的 fetch（只允许经代流包装的构造）
 *     C-12（2026-12-31）：路径字面量搬进常量模块后，kw.js 多了**本地纯常量**引用。
 *     C-16（2026-12-31）：上游 host/路径/Referer/UA 收进音源注册表 providerRegistry.js
 *       （注册表自己去引用 vendorPaths.js，kw.js 不再直连上游路径表）。
 *     原「源码不含 require(」⇒「源码里的 require 只许是下面逐字列出的两条」：
 *       kw.js 第 32-33 行的实际引用 = require('../api.js') + require('./providerRegistry.js')。
 *     白名单**按 kw.js 现实引用逐字写死两条**（不放开成通配，也不留 kw.js 已不再引用的旧条目：
 *       留旧条目＝断言放宽，将来谁把上游路径表直连回来这条断言就抓不到 ⇒ 2026-12-31 主会话拍板收紧）。
 *     意图不变：不发网络、不引任何外部包与 node 核心模块。 */
var requireSites = srcText.match(/require\([^)]*\)/g) || [];
var LOCAL_CONST_MODULES = ["require('../api.js')", "require('./providerRegistry.js')"];
var foreignRequires = requireSites.filter(function (r) { return LOCAL_CONST_MODULES.indexOf(r) < 0; });
step('kw-source-has-no-direct-wapi-fetch',
	srcText.indexOf('fetch(') < 0 && srcText.indexOf('fetch (') < 0 &&
	srcText.indexOf('XMLHttpRequest') < 0 && srcText.indexOf('navigator.sendBeacon') < 0 &&
	srcText.indexOf('http.get') < 0 && foreignRequires.length === 0,
	'fetch/XMLHttpRequest/sendBeacon 必须全部为 0; 外来 require=' + JSON.stringify(foreignRequires) +
	' 白名单=' + JSON.stringify(LOCAL_CONST_MODULES));

/* 14. 三个端点路径逐字（spec §二.2 与 brief §2，只允许出现在经代流包装的目标构造里） */
step('endpoint-paths-verbatim',
	kw.searchTargetUrl('x').indexOf('/openapi/v1/www/search/searchMusicBykeyWord?key=x&pn=1&rn=20') >= 0 &&
	kw.playUrlTargetUrl(19534406) === 'https://wapi.kuwo.cn/api/v1/www/music/playUrl?mid=19534406&type=music' &&
	kw.lyricTargetUrl(19534406) === 'https://wapi.kuwo.cn/openapi/v1/www/lyric/getlyric?musicId=19534406',
	kw.playUrlTargetUrl(19534406) + ' / ' + kw.lyricTargetUrl(19534406));

/* 15. 注入头逐字两键：Referer https://www.kuwo.cn/ + G3 那个固定 UA */
var hdr = JSON.parse(kw.kuwoHeadersJson());
step('injected-headers-verbatim',
	Object.keys(hdr).length === 2 && hdr.Referer === 'https://www.kuwo.cn/' &&
	hdr['User-Agent'] === 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36' &&
	kw.KUWO_HOMEPAGE === 'https://www.kuwo.cn' && kw.SEARCH_RN === 20,
	kw.kuwoHeadersJson());

/* 16. 经代流包装形状：`<基址>?u=<encodeURIComponent(目标)>&h=<base64(头)>`（spec §一.4） */
var wrapped = kw.relayWrappedUrl(kw.searchTargetUrl('凌晨三点', 1, 20), 'http://192.168.1.9:8090/', 'UmV=');
var wrapped2 = kw.relayWrappedUrl(kw.lyricTargetUrl(19534406), 'http://192.168.1.9:8090/stream', 'aGw=');
step('relay-wrapped-shape-u-and-h',
	wrapped === 'http://192.168.1.9:8090/stream?u=' + encodeURIComponent(kw.searchTargetUrl('凌晨三点', 1, 20)) + '&h=UmV=' &&
	wrapped2.indexOf('http://192.168.1.9:8090/stream?u=') === 0 && wrapped2.indexOf('&h=aGw=') > 0 &&
	kw.relayWrappedUrl('ftp://x/y', 'http://h:1/', 'a') === 'ftp://x/y' &&
	kw.relayWrappedUrl('https://a/b', '', 'a') === '',
	wrapped + ' || ' + wrapped2);

/* 17. 面板形状（mm:ss.xx）能被现成 lrc.js 解析并定位到正确行（lrc.js 逐字未改） */
var panel = kw.parseLyricResponse(LRC_FIXTURE).panelLrc;
var parsed = lrc.parseLrc(panel);
var idx = lrc.findIndex(parsed.lines, 55);
step('panel-lrc-parsable-by-lrcjs',
	parsed.valid === true && parsed.lines.length === LRC_FIXTURE.data.lrclist.length &&
	panel.split('\n')[1] === '[00:09.61]词：黄家驹' &&
	idx === 4 && parsed.lines[idx].text === '年月把拥有变作失去' &&
	Math.abs(parsed.lines[5].time - 116.26) < 1e-9,
	panel.split('\n').join(' | ') + ' idx=' + idx);

/* 18. 歌词缺参 code=-1121 ⇒ 返回 msg 原文（取证逐字返回） */
var lrcMiss = kw.parseLyricResponse(LRC_MISSID_FIXTURE);
step('lyric-code-minus1121-returns-raw-msg',
	lrcMiss.ok === false && lrcMiss.empty === true && lrcMiss.error === 'musicId is required',
	JSON.stringify(lrcMiss));

/* 19. 取链下线 code=-1001 ⇒ msg 原文（spec §一.2） */
var off = kw.parsePlayUrlResponse(PLAY_OFFLINE_FIXTURE);
step('playurl-code-minus1001-returns-raw-msg',
	off.ok === false && off.msg === '该歌曲已下线' && off.error === '该歌曲已下线',
	JSON.stringify(off));

/* 20. 搜索 code=-1（取证：缺 key ⇒ HTTP 500 的体）⇒ msg 原文，界面逐字一行 */
var sfail = kw.parseSearchResponse(SEARCH_FAIL_FIXTURE);
step('search-code-minus1-returns-raw-msg',
	sfail.ok === false && sfail.error === '请求失败' && sfail.empty === true && sfail.total === null,
	JSON.stringify(sfail));

/* ---------- 汇总 ---------- */
console.log('KW-TEST passed=' + passed + ' failed=' + failed);
if (failed > 0) process.exit(1);
