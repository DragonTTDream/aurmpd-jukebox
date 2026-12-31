/*
 * Pure helpers for entity (artist/album/playlist) batch enqueue (2026-12-31).
 *
 * CommonJS (module.exports) like kw.js / lxhost.js so node can require it
 * directly for tests and webpack/babel can import named exports in sources.js.
 * No network, no storage, no DOM.
 */

var MAX_ENTITY_SONGS = 500;
var MAX_ENTITY_PAGES = 20;

/** Build the /api/queue/cache track object for one resolved entity song. */
function entityTrack(item, playUrl, source) {
	var it = item || {};
	var title = (it.name != null && it.name !== '') ? it.name
		: (it.rawName != null ? it.rawName : '');
	return {
		artist: it.artist || '',
		album: it.album || '',
		title: title,
		url: String(playUrl || ''),
		source: String(source || it.source || ''),
		duration: Number(it.duration) || 0
	};
}

/*
 * Resolve every song (sequentially) into a track. A failed lookup is skipped
 * and counted, never aborts the whole batch.
 * resolveOne(song) -> track | Promise<track>; a falsy/urlless result counts as
 * failed. Returns Promise<{tracks, failed}>.
 */
function resolveEntityTracks(songs, resolveOne) {
	var list = (songs instanceof Array) ? songs : [];
	var tracks = [];
	var failed = 0;
	function step(i) {
		if (i >= list.length) return Promise.resolve({tracks: tracks, failed: failed});
		return Promise.resolve()
			.then(function () { return resolveOne(list[i]); })
			.then(function (track) {
				if (track && track.url) tracks.push(track);
				else failed++;
				return step(i + 1);
			}, function () {
				failed++;
				return step(i + 1);
			});
	}
	return step(0);
}

/*
 * Decide whether the entity pager should fetch the next page.
 *   rawInPage     = accepted items + filtered paid/VIP items on this page
 *   pageSize      = request rn
 *   total         = server total (null/NaN when unknown)
 *   collectedRaw  = accepted items + filtered paid items collected so far
 *   collectedTracks = accepted items collected so far
 *   cap           = max songs (0/null -> MAX_ENTITY_SONGS)
 */
function entityShouldFetchNextPage(rawInPage, pageSize, total, collectedRaw, collectedTracks, cap) {
	var limit = Number(cap) > 0 ? Number(cap) : MAX_ENTITY_SONGS;
	if (!(rawInPage > 0)) return false;
	if (collectedTracks >= limit || collectedRaw >= limit) return false;
	if (total != null && isFinite(Number(total)) && Number(total) > 0 &&
		collectedRaw >= Number(total)) return false;
	if (pageSize > 0 && rawInPage < pageSize) return false;
	return true;
}

module.exports = {
	MAX_ENTITY_SONGS: MAX_ENTITY_SONGS,
	MAX_ENTITY_PAGES: MAX_ENTITY_PAGES,
	entityTrack: entityTrack,
	resolveEntityTracks: resolveEntityTracks,
	entityShouldFetchNextPage: entityShouldFetchNextPage
};
