/*
 * Queue cache request helper (2026-12-31).
 *
 * Online tracks are enqueued first and then downloaded in the background:
 *   POST /api/queue/cache {"action":"play"|"add","tracks":[{title,artist,album,duration,url}]}
 * Local files (source === 'local', or tracks without an http(s) url) keep the
 * existing /api/queue/add/* endpoints so local/Subsonic playback is untouched.
 *
 * This module only builds the request descriptor (url + fetch options); callers
 * keep their existing fetch() call sites, so sources.js fetch call count stays
 * unchanged (hard assertion in sources.test.js).
 */

/* C-12：路径常量收进 api.js（CommonJS 写法，node 22 可 require(ESM)） */
var apiMod = require('../api');
var API = apiMod.API;
var queueAddEndpoint = apiMod.queueAddEndpoint;

function isCacheableOnlineTrack(track) {
	if (!track || typeof track !== 'object') return false;
	var src = String(track.source == null ? '' : track.source).trim();
	if (src === '' || src === 'local') return false;
	var url = String(track.url == null ? '' : track.url).trim();
	if (url === '') return false;
	if (/^https?:\/\//i.test(url)) return true;
	if (url.charAt(0) === '/' &&
		(url.indexOf(API.PROXY) === 0 || url.indexOf(API.STREAM) === 0)) return true;
	return false;
}

function toCacheTrack(t) {
	return {
		title: t.title != null ? t.title : (t.name != null ? t.name : ''),
		artist: t.artist != null ? t.artist : '',
		album: t.album != null ? t.album : '',
		duration: Number(t.duration) || 0,
		url: t.url != null ? String(t.url) : ''
	};
}

/* action: 'play' (point-and-play) or 'add' (enqueue only). */
function queueCacheRequest(action, tracks) {
	var list = tracks instanceof Array ? tracks : (tracks ? [tracks] : []);
	var online = list.length > 0 && list.every(isCacheableOnlineTrack);
	if (online) {
		return {
			url: API.QUEUE_CACHE,
			options: {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Accept': 'application/json'
				},
				body: JSON.stringify({
					action: action === 'play' ? 'play' : 'add',
					tracks: list.map(toCacheTrack)
				})
			}
		};
	}
	/* Local / Subsonic / already-downloaded playlists stay on the old endpoints. */
	var endpoint = queueAddEndpoint(action);
	return {
		url: endpoint,
		options: {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Accept': 'application/json'
			},
			body: JSON.stringify(tracks)
		}
	};
}

/*
 * POST a whole batch in one request (2026-12-31).
 * Used by the entity/playlist enqueue path in sources.js: the caller resolves
 * every play url first and sends one descriptor, so a 50-track playlist is one
 * POST /api/queue/cache action=add instead of 50 enqueue events/POSTs.
 * The fetch lives here (new module) so sources.js keeps its 4 fetch call sites.
 * Rejects with err.status on a non-2xx response.
 */
function postQueueCache(action, tracks) {
	var req = queueCacheRequest(action, tracks);
	return fetch(req.url, req.options).then(function (response) {
		if (response.ok) return response.json();
		var err = new Error('HTTP ' + response.status);
		err.status = response.status;
		throw err;
	});
}

module.exports = {
	isCacheableOnlineTrack: isCacheableOnlineTrack,
	queueCacheRequest: queueCacheRequest,
	postQueueCache: postQueueCache
};
