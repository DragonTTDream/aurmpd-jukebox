/*
 * WS 协议词汇常量表（C-14，2026-12-31）。
 *
 * 只收两类**会上线的字符串**，逐字节等于它替换掉的裸串 ⇒ 运行期发出去/比对的字符串不变：
 *   - WS-type：后端广播 JSON 里的 type 值。取证 src/mpd_client.c（拼 JSON 的
 *     "{\"type\":\"...\"}"：state :1448 / update_queue :1197 / song_change :1541 /
 *     playlists :1720 / playlist :1765）、src/audio_devices.c:44-45（audio_devices）、
 *     src/mpd_client.c:268（autostart）。
 *   - WS-cmd：前端发给后端的命令名。取证 src/mpd_client.h:42-81（X-macro 命令名表，
 *     GEN_STR 把宏名原样变成字符串）+ src/mpd_client.c:647-666（mpd_cmd_strs 前缀匹配）。
 *
 * 不收（判据见 plans/review-cards-2026-12-31.md 的 C-14 分类）：与协议无关的 UI 标识
 * （tab 名 'search'/'sources'/'favorites'/'queue'、data-ui6 属性、React key、`<input name>`）、
 * 事件总线内部名（'mpdstatus'/'mpdMessage'/'playerEnqueue'…… 后端 grep 0 命中，从不上线）、
 * 以及同词两义无法分离的串（'error' 既做 WS type 又做消息严重级；'lyric'/'musicUrl'/'pic'
 * 是 lxhost.js↔sources.js 的桥内动作名，后端 0 命中）。
 *
 * 为什么单独一个文件（不塞进 events.js）：`aurial/src/js/events.js` 是上游原样的
 * 发布/订阅总线（`export default class Events`），协议词汇与总线是两回事，
 * 分文件后加命令名只动本表、不动总线（2026-12-31 主会话拍板）。
 *
 * 写法（与 api.js / vendorPaths.js 同）：ES module export，babel（webpack loader，
 * presets es2015 + stage-0）编译成 CommonJS；node >= 22 可直接 require() 本文件
 * （ESM 语法检测，测试靠这点）⇒ 无顶层 await、无 node 内置模块；运行时语法 ES5 only
 * （产物在 node:12 容器构建）：禁 `?.`、`??`、`Object.fromEntries`、`replaceAll`、
 * 模板字符串、箭头函数。
 */

export const EVENTS = {
	/* ---- WS-type：后端广播的 type 值 ---- */
	STATE: 'state',
	UPDATE_QUEUE: 'update_queue',
	SONG_CHANGE: 'song_change',
	PLAYLISTS: 'playlists',
	PLAYLIST: 'playlist',
	AUDIO_DEVICES: 'audio_devices',
	AUTOSTART: 'autostart',
	/* B1 出声设备：服务端 mpd_put_outputs(buf,1) 出 type=outputnames（id→名字），
	 * mpd_put_outputs(buf,0) 出 type=outputs（id→0/1）。取证 src/mpd_client.c:1495
	 * （`names ? "outputnames" : "outputs"`）+ 广播处 :888-889（GET_OUTPUTS 只发名字）
	 * 与 :1359-1360（每秒 poll 发开/关）。*/
	OUTPUTNAMES: 'outputnames',
	OUTPUTS: 'outputs',
	/* S3b (2027-01-02): ack of MPD_API_UPDATE_URL. The reply is built verbatim as
	 * "{\"type\":\"update_url\",\"ok\":true,\"queue_sid\":N}" in src/mpd_client.c:737-739. */
	UPDATE_URL: 'update_url',
	/* B2 曲库浏览 / B3 服务端搜索（2027-01-01）：
	 * browse/search 是服务端回包的顶层 type（取证 src/mpd_client.c:1628 与 :1821）；
	 * song/directory/playlist/wrap 是 browse 与 search 的 data[] 条目级 type
	 * （取证 src/mpd_client.c:1661 / :1673 / :1680 / :1646（browse）
	 *  与 :1826 / :1845（search））。条目 type 'playlist' 与已有 WS-type PLAYLIST
	 *  逐字节相同 ⇒ 复用 PLAYLIST，不重复收。
	 * 同词两义说明：WS-type SEARCH 的值 'search' 与导航 tab 字面量同词。
	 * 本键只表示服务端回包 type；导航 id 的字面量留在 app.js 的 NAV_ITEMS 里不动
	 * （收录判据见本文件头部「不收」清单）。 */
	BROWSE: 'browse',
	SEARCH: 'search',
	SONG: 'song',
	DIRECTORY: 'directory',
	WRAP: 'wrap',

	/* ---- WS-cmd：前端发给后端的命令名（逐字节 = mpd_cmd_strs 里的宏名）---- */
	MPD_API_GET_PLAYLISTS: 'MPD_API_GET_PLAYLISTS',
	MPD_API_GET_PLAYLIST_SONGS: 'MPD_API_GET_PLAYLIST_SONGS',
	MPD_API_SAVE_QUEUE: 'MPD_API_SAVE_QUEUE',
	MPD_API_ADD_PLAYLIST: 'MPD_API_ADD_PLAYLIST',
	MPD_API_RM_PLAYLIST: 'MPD_API_RM_PLAYLIST',
	MPD_API_UPDATE_DB: 'MPD_API_UPDATE_DB',
	MPD_API_GET_AUTOSTART: 'MPD_API_GET_AUTOSTART',
	MPD_API_SET_AUTOSTART: 'MPD_API_SET_AUTOSTART',
	MPD_API_GET_AUDIO_DEVICES: 'MPD_API_GET_AUDIO_DEVICES',
	MPD_API_SET_AUDIO_DEVICE: 'MPD_API_SET_AUDIO_DEVICE',
	MPD_API_PLAY_TRACK: 'MPD_API_PLAY_TRACK',
	MPD_API_SET_NEXT: 'MPD_API_SET_NEXT',
	MPD_API_SET_PREV: 'MPD_API_SET_PREV',
	MPD_API_SET_PLAY: 'MPD_API_SET_PLAY',
	MPD_API_SET_PAUSE: 'MPD_API_SET_PAUSE',
	MPD_API_SET_STOP: 'MPD_API_SET_STOP',
	MPD_API_SET_VOLUME: 'MPD_API_SET_VOLUME',
	MPD_API_SET_SEEK: 'MPD_API_SET_SEEK',
	MPD_API_TOGGLE_RANDOM: 'MPD_API_TOGGLE_RANDOM',
	MPD_API_TOGGLE_REPEAT: 'MPD_API_TOGGLE_REPEAT',
	MPD_API_TOGGLE_SINGLE: 'MPD_API_TOGGLE_SINGLE',
	MPD_API_TOGGLE_CONSUME: 'MPD_API_TOGGLE_CONSUME',
	/* B1/B4（逐字节 = src/mpd_client.h:68,69,73 的 X-macro 名） */
	MPD_API_GET_OUTPUTS: 'MPD_API_GET_OUTPUTS',
	MPD_API_TOGGLE_OUTPUT: 'MPD_API_TOGGLE_OUTPUT',
	MPD_API_TOGGLE_CROSSFADE: 'MPD_API_TOGGLE_CROSSFADE',
	/* B2/B3（逐字节 = src/mpd_client.h:45 与 :56 的 X-macro 名；
	 * 命令串前缀匹配取证 src/mpd_client.c:659-666，参数切分取证 :651-657） */
	MPD_API_GET_BROWSE: 'MPD_API_GET_BROWSE',
	MPD_API_SEARCH: 'MPD_API_SEARCH',
	/* S3b（2027-01-02，逐字节 = src/mpd_client.h:68 的 X-macro 名）：
	 * 给队列条目换一条新链，参数形状 MPD_API_UPDATE_URL,<queue_sid>,<url>，
	 * url 取第二个逗号之后的全部（取证 src/mpd_client.c:723-731） */
	MPD_API_UPDATE_URL: 'MPD_API_UPDATE_URL'
};
