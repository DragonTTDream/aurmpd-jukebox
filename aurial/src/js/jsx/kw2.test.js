#!/usr/bin/env node
/*
 * 需求② 自查脚本：kg（酷狗）/ wy（网易云）四类检索 URL + 解析器 + 实体取歌解析。
 *     node src/js/jsx/kw2.test.js
 * fixture 形状来自 2026-12-31 本机 curl 实测：
 *   kg  : /api/v3/search/{song,singer,album,special}、/api/v3/{singer/song,album/song,special/song}
 *   wy  : /api/search/get/web?type=1|100|10|1000、/api/playlist/detail
 * 末行 `KW2-TEST passed=<N> failed=0`。
 */

var kw = require('./kw');

var passed = 0;
var failed = 0;
function step(name, cond, detail) {
	if (cond) { passed++; console.log('ok ' + name); }
	else { failed++; console.log('FAIL ' + name + (detail ? ': ' + detail : '')); }
}

/* ---------------- fixtures（实测响应删减字段，保留断言用到的） ---------------- */

var KG_SONG = {
	status: 1, errcode: 0, error: '',
	data: { total: 480, info: [
		{ hash: '0ae369f40dd14ee0f15f824e248345e2', songname: '摇滚圣徒', singername: '周杰伦、Hosea、Alan柯有伦、杨瑞代', album_name: '摇滚圣徒', album_id: '220555383', duration: 228 }
	] }
};
var KG_SINGER = {
	status: 1, errcode: 0, error: '',
	data: [{ singername: '周杰伦', singerid: 3520 }, { singername: '情敌周杰伦', singerid: 720479 }]
};
var KG_ALBUM = {
	status: 1, errcode: 0, error: '',
	data: { total: 500, info: [
		{ albumid: 960399, albumname: '魔杰座', singername: '周杰伦', songcount: 11, publishtime: '2008-10-15 00:00:00', imgurl: 'http://imge.kugou.com/stdmusic/{size}/20241118/20241118160622508429.jpg' }
	] }
};
var KG_SPECIAL = {
	status: 1, errcode: 0, error: '',
	data: { total: 112, info: [
		{ specialid: 6409645, specialname: '周杰伦必听热歌｜播放属于我们的青春记忆', nickname: '酷乐推荐', songcount: 195, playcount: 41550154, imgurl: 'http://imge.kugou.com/soft/collection/{size}/20261105/20261105174305581202.jpg' }
	] }
};
var KG_ENTITY_SONGS = {
	data: { total: 1906, info: [
		{ hash: 'B3A52A7A958BF0AED0EBFBA2E9A818B7', songname: '晴天', singername: '周杰伦', album_name: '叶惠美', album_id: '95777', duration: 269 }
	] }
};

var WY_SONG = {
	code: 200,
	result: { songCount: 100, songs: [
		{ id: 5257138, name: '屋顶', duration: 319039, artists: [{ name: '周杰伦' }, { name: '温岚' }], album: { name: '男女情歌对唱冠军全记录' } }
	] }
};
var WY_ARTIST = {
	code: 200,
	result: { artistCount: 83, artists: [
		{ id: 6452, name: '周杰伦', picUrl: 'http://p1.music.126.net/x.jpg', musicSize: 591, albumSize: 46, alias: ['Jay Chou', '周董'] }
	] }
};
var WY_ALBUM = {
	code: 200,
	result: { albumCount: 46, albums: [
		{ id: 18909, name: '魔杰座', picUrl: 'http://p2.music.126.net/y.jpg', artist: { name: '周杰伦' }, publishTime: 1223913600000, size: 11, company: '杰威尔' }
	] }
};
var WY_PLAYLIST = {
	code: 200,
	result: { playlistCount: 462, playlists: [
		{ id: 6792103822, name: '周杰伦-Jay 『网易云精选』', coverImgUrl: 'http://p1.music.126.net/z.jpg', creator: { nickname: 'Buradarrr' }, trackCount: 145, playCount: 36138944, description: 'desc' }
	] }
};
var WY_PLAYLIST_DETAIL = {
	code: 200,
	result: { trackCount: 10, tracks: [
		{ id: 5257138, name: '屋顶', duration: 319039, artists: [{ name: '周杰伦' }, { name: '温岚' }, { name: '吴宗宪' }], album: { name: '男女情歌对唱冠军全记录' } }
	] }
};

/* ---------------- URL 断言 ---------------- */

step('kg-url-music-unchanged',
	kw.kugouSearchTargetUrl('周杰伦', 2, 20, 'music') ===
	'http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=%E5%91%A8%E6%9D%B0%E4%BC%A6&page=2&pagesize=20&showtype=1');
step('kg-url-artist-album-playlist',
	kw.kugouSearchTargetUrl('x', 1, 20, 'artist').indexOf('/api/v3/search/singer?') > 0 &&
	kw.kugouSearchTargetUrl('x', 1, 20, 'album').indexOf('/api/v3/search/album?') > 0 &&
	kw.kugouSearchTargetUrl('x', 1, 20, 'playlist').indexOf('/api/v3/search/special?') > 0);
step('wy-url-four-types',
	kw.neteaseSearchTargetUrl('x', 0, 20, 'music').indexOf('&type=1&limit=20&offset=0') > 0 &&
	kw.neteaseSearchTargetUrl('x', 0, 20, 'artist').indexOf('&type=100&limit=20&offset=0') > 0 &&
	kw.neteaseSearchTargetUrl('x', 0, 20, 'album').indexOf('&type=10&limit=20&offset=0') > 0 &&
	kw.neteaseSearchTargetUrl('x', 40, 20, 'playlist').indexOf('&type=1000&limit=20&offset=40') > 0);
step('kg-entity-urls',
	kw.kugouSingerSongsTargetUrl(3520, 2, 50) === 'http://mobilecdn.kugou.com/api/v3/singer/song?singerid=3520&page=2&pagesize=50&showtype=1' &&
	kw.kugouAlbumSongsTargetUrl(960399, 1, 50) === 'http://mobilecdn.kugou.com/api/v3/album/song?albumid=960399&page=1&pagesize=50&showtype=1' &&
	kw.kugouPlaylistSongsTargetUrl(6409645, 1, 50) === 'http://mobilecdn.kugou.com/api/v3/special/song?specialid=6409645&page=1&pagesize=50&showtype=1');
step('wy-entity-urls',
	kw.neteasePlaylistDetailTargetUrl(6792103822) === 'http://music.163.com/api/playlist/detail?id=6792103822' &&
	kw.neteaseArtistSongsTargetUrl('周杰伦', 2, 20) === kw.neteaseSearchTargetUrl('周杰伦', 20, 20, 'music') &&
	kw.neteaseAlbumSongsTargetUrl('魔杰座', '周杰伦', 1, 20) === kw.neteaseSearchTargetUrl('魔杰座 周杰伦', 0, 20, 'music'));
/* 网易云注入头必须带 Cookie=os=pc（无 Cookie 时平台只回前 10 首，实测见
 * 记录/代码审查-2026-12-31/歌单入队条数-2026-12-31.txt 的四臂对拍） */
step('wy-headers-cookie',
	(function () {
		var h = JSON.parse(kw.neteaseHeadersJson());
		return h.Cookie === 'os=pc' &&
			String(h.Referer || '').indexOf('music.163.com') >= 0 &&
			String(h['User-Agent'] || '').length > 0;
	})());

/* ---------------- 解析器断言 ---------------- */

var gs = kw.parseKugouSearchResponse(KG_SONG, 'music');
step('kg-parse-music',
	gs.ok && gs.total === 480 && gs.items.length === 1 && gs.items[0].source === 'kg' &&
	gs.items[0].rid === 0 && gs.items[0].uid === '0ae369f40dd14ee0f15f824e248345e2' &&
	gs.items[0].name === '摇滚圣徒' && gs.items[0].artist.indexOf('周杰伦') === 0 &&
	gs.items[0].album === '摇滚圣徒' && gs.items[0].duration === 228,
	JSON.stringify(gs));

var ga = kw.parseKugouSearchResponse(KG_SINGER, 'artist');
step('kg-parse-artist',
	ga.ok && ga.total === 2 && ga.items.length === 2 && ga.items[0].id === 3520 &&
	ga.items[0].name === '周杰伦' && ga.items[0].artist === '周杰伦' && ga.items[0].type === 'artist' &&
	ga.items[0].source === 'kg' && ga.items[0].songCount === 0,
	JSON.stringify(ga));

var gb = kw.parseKugouSearchResponse(KG_ALBUM, 'album');
step('kg-parse-album',
	gb.ok && gb.total === 500 && gb.items.length === 1 && gb.items[0].id === 960399 &&
	gb.items[0].name === '魔杰座' && gb.items[0].artist === '周杰伦' && gb.items[0].type === 'album' &&
	gb.items[0].total === 11 && gb.items[0].musicCount === 11 &&
	gb.items[0].cover.indexOf('stdmusic/400/') > 0,
	JSON.stringify(gb));

var gp = kw.parseKugouSearchResponse(KG_SPECIAL, 'playlist');
step('kg-parse-playlist',
	gp.ok && gp.total === 112 && gp.items.length === 1 && gp.items[0].id === 6409645 &&
	gp.items[0].name.indexOf('周杰伦必听热歌') === 0 && gp.items[0].nickname === '酷乐推荐' &&
	gp.items[0].songCount === 195 && gp.items[0].total === 195 &&
	gp.items[0].playCount === 41550154 && gp.items[0].type === 'playlist',
	JSON.stringify(gp));

var ge = kw.parseKugouEntitySongsResponse(KG_ENTITY_SONGS);
step('kg-parse-entity-songs',
	ge.ok && ge.total === 1906 && ge.items.length === 1 && ge.items[0].source === 'kg' &&
	ge.items[0].rid === 0 && ge.items[0].uid === 'B3A52A7A958BF0AED0EBFBA2E9A818B7' &&
	ge.items[0].name === '晴天' && ge.items[0].album === '叶惠美' && ge.items[0].duration === 269,
	JSON.stringify(ge));

var ws = kw.parseNeteaseSearchResponse(WY_SONG, 'music');
step('wy-parse-music',
	ws.ok && ws.total === 100 && ws.items.length === 1 && ws.items[0].source === 'wy' &&
	ws.items[0].rid === 0 && ws.items[0].uid === '5257138' && ws.items[0].name === '屋顶' &&
	ws.items[0].artist === '周杰伦 / 温岚' && ws.items[0].album === '男女情歌对唱冠军全记录' &&
	ws.items[0].duration === 319,
	JSON.stringify(ws));

var wa = kw.parseNeteaseSearchResponse(WY_ARTIST, 'artist');
step('wy-parse-artist',
	wa.ok && wa.total === 83 && wa.items.length === 1 && wa.items[0].id === 6452 &&
	wa.items[0].name === '周杰伦' && wa.items[0].cover.indexOf('p1.music.126.net') > 0 &&
	wa.items[0].songCount === 591 && wa.items[0].albumCount === 46 &&
	wa.items[0].country.indexOf('Jay Chou') >= 0 && wa.items[0].type === 'artist' && wa.items[0].source === 'wy',
	JSON.stringify(wa));

var wb = kw.parseNeteaseSearchResponse(WY_ALBUM, 'album');
step('wy-parse-album',
	wb.ok && wb.total === 46 && wb.items.length === 1 && wb.items[0].id === 18909 &&
	wb.items[0].name === '魔杰座' && wb.items[0].artist === '周杰伦' &&
	wb.items[0].musicCount === 11 && wb.items[0].total === 11 && wb.items[0].type === 'album' &&
	wb.items[0].pub === '2008',
	JSON.stringify(wb));

var wp = kw.parseNeteaseSearchResponse(WY_PLAYLIST, 'playlist');
step('wy-parse-playlist',
	wp.ok && wp.total === 462 && wp.items.length === 1 && wp.items[0].id === 6792103822 &&
	wp.items[0].name.indexOf('周杰伦-Jay') === 0 && wp.items[0].nickname === 'Buradarrr' &&
	wp.items[0].songCount === 145 && wp.items[0].total === 145 &&
	wp.items[0].playCount === 36138944 && wp.items[0].type === 'playlist',
	JSON.stringify(wp));

var wd = kw.parseNeteasePlaylistSongsResponse(WY_PLAYLIST_DETAIL);
step('wy-parse-playlist-detail-tracks',
	wd.ok && wd.total === 10 && wd.items.length === 1 && wd.items[0].source === 'wy' &&
	wd.items[0].rid === 0 && wd.items[0].uid === '5257138' && wd.items[0].name === '屋顶' &&
	wd.items[0].artist === '周杰伦 / 温岚 / 吴宗宪' &&
	wd.items[0].album === '男女情歌对唱冠军全记录' && wd.items[0].duration === 319,
	JSON.stringify(wd));

console.log('KW2-TEST passed=' + passed + ' failed=' + failed);
if (failed > 0) process.exit(1);
