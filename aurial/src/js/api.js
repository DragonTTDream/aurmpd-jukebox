/*
 * REST path constants for the frontend (C-12, 2026-12-31).
 *
 * Single source of truth for every /api/... string the UI sends or matches.
 * Hard rule: each value below is byte-identical to the literal it replaced, so
 * the URL that reaches the server is unchanged. The server side of the same
 * list is src/api_paths.h (C-11); vendor paths (kuwo / kugou / netease) are
 * listed here too because they were plain path literals inside kw.js.
 *
 * Shape (same style as kw.js / entityQueue.js / i18n.js):
 *   - ES module exports: babel (webpack loader, presets es2015 + stage-0)
 *     compiles them to CommonJS, so ES modules use `import {API} from './api'`
 *     and CommonJS modules use `var API = require('./api').API`.
 *   - node >= 22 can require() this file directly (ESM syntax detection),
 *     which is what kw.test.js / entityQueueCheck.js rely on. No top-level
 *     await, no node builtins, no `fs`.
 *   - ES5 runtime syntax only (the bundle is built in a node:12 container):
 *     no `?.`, no `??`, no Object.fromEntries, no replaceAll, no template
 *     strings, no arrow functions.
 */

export const API = {
	/* ---- 本机 REST 端点（与 src/api_paths.h 一一对应，逐字节相同）---- */
	HELLO: '/api/hello',
	QUEUE: '/api/queue',
	QUEUE_ADD: '/api/queue/add/',            /* 后端按 /api/queue/add/* 匹配 */
	QUEUE_ADD_PLAY: '/api/queue/add/play',
	QUEUE_REPLACE: '/api/queue/replace/',    /* 后端按 /api/queue/replace/* 匹配 */
	QUEUE_REPLACE_PLAY: '/api/queue/replace/play',
	QUEUE_DEL: '/api/queue/del',
	QUEUE_CACHE: '/api/queue/cache',
	CACHE_STATS: '/api/cache/stats',
	LIBRARY: '/api/library',
	SOURCES: '/api/sources',
	FAVORITES: '/api/favorites',
	DOWNLOAD: '/api/download',
	DOWNLOAD_DIRS: '/api/download/dirs',
	DOWNLOAD_STATUS: '/api/download/status',
	PROXY: '/api/proxy',
	STREAM: '/api/stream',                    /* 代流的兼容别名（与 PROXY 同语义） */
	SETTINGS_PORT: '/api/settings/port',

	/* ---- 上游平台路径（kw.js 取证常量，不是本机端点）---- */
	KUWO_PLAYURL: '/api/v1/www/music/playUrl',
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
	NETEASE_SEARCH_PATH: '/api/search/get/web',
	NETEASE_PLAYLIST_DETAIL_PATH: '/api/playlist/detail'
};

/*
 * 旧端点的选择器（queueCacheStore.js 的三元原样搬来，逐字节同形）：
 * 'add' 只入队，其它（'play'）入队并播放。
 */
export function queueAddEndpoint(action) {
	return action === 'add' ? API.QUEUE_ADD : API.QUEUE_ADD_PLAY;
}
