/*
 * 上游音乐平台的路径表（2026-12-31，用户要求"本机接口与外部平台分开"）。
 *
 * 与 api.js 的区别：api.js 是**本机点歌台后端**的端点表（与 src/api_paths.h 一一对应）；
 * 本文件是**外部平台**（酷我 / 酷狗 / 网易）的路径片段，只被 jsx/kw.js 拼 URL 用。
 * 加一家平台 = 只动本文件 + kw.js，不碰本机端点表。
 *
 * 硬约束（与 api.js 同）：每个值与它替换掉的字面量**逐字节相同** ⇒ 发出去的 URL 不变。
 * 写法：ES module export + ES5 运行时语法（产物在 node:12 容器里由 babel 编译）；
 * 禁 `?.` / `??` / `Object.fromEntries` / `replaceAll` / 模板字符串 / 箭头函数 / 顶层 await。
 */

export const VENDOR = {
	/* 酷我（wapi.kuwo.cn） */
	KUWO_PLAYURL: '/api/v1/www/music/playUrl',

	/* 酷狗（mobilecdn.kugou.com） */
	KUGOU_SEARCH_PATH: '/api/v3/search/song',
	KUGOU_SEARCH_PATHS: {
		music: '/api/v3/search/song',
		artist: '/api/v3/search/singer',
		album: '/api/v3/search/album',
		playlist: '/api/v3/search/special'
	},
	KUGOU_ENTITY_PATHS: {
		artist: '/api/v3/singer/song',
		album: '/api/v3/album/song',
		playlist: '/api/v3/special/song'
	},

	/* 网易云（music.163.com） */
	NETEASE_SEARCH_PATH: '/api/search/get/web',
	NETEASE_PLAYLIST_DETAIL_PATH: '/api/playlist/detail'
};
