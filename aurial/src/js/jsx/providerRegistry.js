/*
 * 上游音源注册表（C-16，2026-12-31）：三家平台（酷我 / 酷狗 / 网易云）的地址与注入头。
 *
 * 每家一条描述符：`{ id, homepage?, referer, hosts, paths, headerUA }`。
 * 这里是上游 host / 路径 / Referer / UA 的**唯一书写处**——kw.js 只按 `PROVIDERS.<家>.<字段>`
 * 取值（保留原变量名做局部量），不再散写 host 常量（12-Factor：URL 与开关走配置注入）。
 * 加一家平台 = 本文件加一条描述符 + ../vendorPaths.js 加路径，kw.js 不动。
 *
 * 硬约束（与 vendorPaths.js 同）：每个值与它替换掉的 kw.js 字面量**逐字节相同**
 *   —— host 的 http:// 与 https:// 差别、结尾 `/`（homepage 无尾斜杠、referer 有尾斜杠）
 *   一律不许"顺手统一" ⇒ 运行期 URL 与注入头 base64 逐字不变（kw.test.js 判据 3 实算对拍）。
 * homepage 只写 kw.js 里本来就有的一家（酷我）；酷狗/网易在 kw.js 里没有主页常量，
 *   本表不新造值（sources.js 的主页在它自己的源记录里，不属本卡范围）。
 *
 * 写法：ES module export + ES5 运行时语法（产物在 node:12 容器里由 babel 编译）；
 *   禁 `?.` / `??` / `Object.fromEntries` / `replaceAll` / 模板字符串 / 箭头函数 / 顶层 await，
 *   不引 node 内置模块与外部包（测试要能 require）。
 */

import { VENDOR } from '../vendorPaths.js';

/* 与 G3 代流的固定 UA 逐字一致（sources.js 的 RELAY_DEFAULT_UA / jukebox-relay.py 常量）。
 * 三家注入头共用这一个 UA ⇒ 只写一次，各描述符的 headerUA 指向它。 */
var RELAY_FIXED_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

export const PROVIDERS = {
	/* ---- 酷我（kw.js 的 KUWO_* / SEARCH_* / SEARCH_OLD_* / PLAYLIST_* 常量出处） ---- */
	kuwo: {
		id: 'kuwo',                                        // 原 kw.js:33  KUWO_SOURCE
		homepage: 'https://www.kuwo.cn',                   // 原 kw.js:34  KUWO_HOMEPAGE（无尾斜杠）
		referer: 'https://www.kuwo.cn/',                   // 原 kw.js:35  KUWO_REFERER（有尾斜杠）
		hosts: {
			api: 'https://wapi.kuwo.cn',                   // 原 kw.js:32  KUWO_HOST
			search: 'http://search.kuwo.cn',               // 原 kw.js:84  SEARCH_OLD_HOST
			playlist: 'http://nplserver.kuwo.cn'           // 原 kw.js:112 PLAYLIST_HOST
		},
		paths: {
			search: '/openapi/v1/www/search/searchMusicBykeyWord',  // 原 kw.js:39 SEARCH_PATH
			lyric: '/openapi/v1/www/lyric/getlyric',                 // 原 kw.js:41 LYRIC_PATH
			playurl: VENDOR.KUWO_PLAYURL,                            // vendorPaths.KUWO_PLAYURL
			searchOld: '/r.s',                                       // 原 kw.js:85 SEARCH_OLD_PATH
			playlist: '/pl.svc'                                      // 原 kw.js:113 PLAYLIST_PATH
		},
		headerUA: RELAY_FIXED_UA
	},

	/* ---- 酷狗（kw.js 的 KUGOU_* 常量出处；路径全在 vendorPaths.js） ---- */
	kugou: {
		id: 'kugou',
		referer: 'https://www.kugou.com/',                 // 原 kw.js:57  kugouHeadersJson 里的字面量
		hosts: {
			api: 'http://mobilecdn.kugou.com'              // 原 kw.js:148 KUGOU_SEARCH_HOST
		},
		paths: {
			search: VENDOR.KUGOU_SEARCH_PATH,
			searchByType: VENDOR.KUGOU_SEARCH_PATHS,
			entityByType: VENDOR.KUGOU_ENTITY_PATHS
		},
		headerUA: RELAY_FIXED_UA
	},

	/* ---- 网易云（kw.js 的 NETEASE_* 常量出处；路径全在 vendorPaths.js） ---- */
	netease: {
		id: 'netease',
		referer: 'https://music.163.com/',                 // 原 kw.js:62  neteaseHeadersJson 里的字面量
		hosts: {
			https: 'https://music.163.com',                // 原 kw.js:153 NETEASE_SEARCH_HOST
			http: 'http://music.163.com'                   // 原 kw.js:155 NETEASE_HTTP_HOST
		},
		paths: {
			search: VENDOR.NETEASE_SEARCH_PATH,
			playlistDetail: VENDOR.NETEASE_PLAYLIST_DETAIL_PATH
		},
		headerUA: RELAY_FIXED_UA
	}
};
