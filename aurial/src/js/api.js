/*
 * REST path constants for the frontend (C-12, 2026-12-31).
 *
 * Single source of truth for every /api/... string the UI sends or matches.
 * Hard rule: each value below is byte-identical to the literal it replaced, so
 *  the URL that reaches the server is unchanged. The server side of the same
 *  list is src/api_paths.h (C-11).
 *
 *  边界（2026-12-31 用户要求「本机接口与外部平台分开」）：本表**只放本机点歌台后端端点**。
 *  外部音乐平台（酷我/酷狗/网易）的路径在同级 `vendorPaths.js`，只被 `jsx/kw.js` 用。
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
	/* B8/B5/B6（2027-01-01，逐字节 = src/api_paths.h 里的同名常量）*/
	CAPABILITIES: '/api/capabilities',        /* 服务端能力自报（GET） */
	LYRICS_LOCAL: '/api/lyrics/local',        /* 本地同名 .lrc（GET，?path= 相对曲库根） */
	BOOKMARK: '/api/bookmark',                /* 书签：GET 列 / POST 增删 */
	/* 2.0.0：在线队列条目的来源记账本（服务端持久化，跨浏览器/重启共用） */
	MINT_BOOK: '/api/mint-book',

	/* 缓存上限（前端半边，2027-01-01）：后端目前把上限写死成 CACHE_MAX_FILES
	 * （src/http_server.cpp:1937），本路径还没有 kApiRoutes 条目 - 探不到就整块隐藏
	 * （见 jsx/cacheStore.js 的 fetchCache）。后端加路由后前端自动出块。 */
	SETTINGS_CACHE: '/api/settings/cache',
	/* 2.0.0：本地曲库目录（GET 读 / POST 写；服务端建 cache/local junction 并让 MPD 重扫） */
	SETTINGS_LOCAL_LIBRARY: '/api/settings/local-library',
	/* 2.0.0：本地曲库目录选择器（GET ?path=，列一层子目录 + 盘符/根） */
	FS_DIRS: '/api/fs/dirs'

	/* 上游平台路径不在本表：见同级 vendorPaths.js（只被 jsx/kw.js 用） */
};

/*
 * 旧端点的选择器（queueCacheStore.js 的三元原样搬来，逐字节同形）：
 * 'add' 只入队，其它（'play'）入队并播放。
 */
export function queueAddEndpoint(action) {
	return action === 'add' ? API.QUEUE_ADD : API.QUEUE_ADD_PLAY;
}
