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

function buildDescriptor(action, list, online, original) {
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
	var body = (list.length === 1 && original && !Array.isArray(original)) ? original : list;
	return {
		url: endpoint,
		options: {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Accept': 'application/json'
			},
			body: JSON.stringify(body)
		}
	};
}

/* Split a mixed batch into contiguous online/local runs, preserving order.
 * Only the first run keeps the original action (play/add); later runs always enqueue
 * with 'add' so a 'play' request still plays just the first track. */
function queueCacheRequests(action, tracks) {
	var list = tracks instanceof Array ? tracks : (tracks ? [tracks] : []);
	if (list.length === 0) return [buildDescriptor(action, list, false, tracks)];
	var out = [];
	var i = 0;
	var first = true;
	while (i < list.length) {
		var online = isCacheableOnlineTrack(list[i]);
		var j = i + 1;
		while (j < list.length && isCacheableOnlineTrack(list[j]) === online) j++;
		var seg = list.slice(i, j);
		out.push(buildDescriptor(first ? action : 'add', seg, online, tracks));
		first = false;
		i = j;
	}
	return out;
}

/* action: 'play' (point-and-play) or 'add' (enqueue only). Kept for callers/tests that
 * only need the single-request (homogeneous) case. */
function queueCacheRequest(action, tracks) {
	return queueCacheRequests(action, tracks)[0];
}

/*
 * POST a batch, splitting mixed online/local tracks into ordered requests.
 * Used by entity/playlist enqueue paths and player ADD/ADDPLAY. Rejects with
 * err.status on a non-2xx response.
 */
function postQueueCache(action, tracks) {
	var reqs = queueCacheRequests(action, tracks);
	var chain = Promise.resolve(null);
	reqs.forEach(function (req) {
		chain = chain.then(function () {
			return fetch(req.url, req.options).then(function (response) {
				if (response.ok) return response.json();
				var err = new Error('HTTP ' + response.status);
				err.status = response.status;
				throw err;
			});
		});
	});
	return chain;
}

module.exports = {
	isCacheableOnlineTrack: isCacheableOnlineTrack,
	queueCacheRequest: queueCacheRequest,
	queueCacheRequests: queueCacheRequests,
	postQueueCache: postQueueCache
};
