/*
 * Favorites store shared by every view. GET/POST /api/favorites keeps the list
 * in .mpd/aurmpd-favorites.json on the jukebox machine, so favorites follow the
 * user across devices. All fetch() calls for favorites live here (the network
 * call-site count inside sources.js is pinned by its unit test).
 */

var items = [];
var listeners = [];

function notify() {
	var snap = items.slice();
	for (var i = 0; i < listeners.length; i++) {
		try { listeners[i](snap); } catch (e) {}
	}
}

function ridOf(item) {
	if (!item) return '';
	if (item.rid != null && String(item.rid) !== '') return item.rid;
	if (item.uid != null && String(item.uid) !== '') return item.uid;
	if (item.musicrid != null && String(item.musicrid) !== '') return item.musicrid;
	return '';
}

export function favoriteId(item) {
	var src = String((item && item.source) || '');
	var rid = ridOf(item);
	var name = String((item && (item.name != null ? item.name : (item.title || ''))) || '');
	return src + ':' + String(rid) + ':' + name;
}

export function normalizeFavorite(item) {
	var name = String((item && (item.name != null ? item.name : (item.title || ''))) || '');
	var artist = String((item && (item.artist != null ? item.artist : (item.singer || ''))) || '');
	var album = String((item && item.album != null) ? item.album : '');
	var duration = Number(item && item.duration) || 0;
	var rid = ridOf(item);
	var source = String((item && item.source) || (item && item.sourceKey) || 'kuwo');
	var out = {
		id: favoriteId({source: source, rid: rid, name: name}),
		name: name,
		artist: artist,
		album: album,
		duration: duration,
		rid: rid,
		source: source
	};
	return out;
}

export function getFavorites() {
	return items.slice();
}

/* Snapshot helper used by views that render the current favorites list. */
export function useFavorites() {
	return items.slice();
}

export function subscribeFavorites(fn) {
	if (typeof fn !== 'function') return function () {};
	listeners.push(fn);
	return function () {
		var i = listeners.indexOf(fn);
		if (i >= 0) listeners.splice(i, 1);
	};
}

export function isFavorite(item) {
	if (!item) return false;
	var id = favoriteId(item);
	for (var i = 0; i < items.length; i++) {
		if (items[i] && items[i].id === id) return true;
	}
	return false;
}

export function loadFavorites() {
	if (typeof fetch !== 'function') return Promise.resolve(items.slice());
	return fetch('/api/favorites').then(function (r) {
		if (!r || !r.ok) throw new Error('http ' + (r ? r.status : '?'));
		return r.json();
	}).then(function (payload) {
		var arr = (payload && payload.items instanceof Array) ? payload.items : [];
		var out = [];
		for (var i = 0; i < arr.length; i++) {
			var x = arr[i];
			if (!x || typeof x !== 'object') continue;
			var src = String(x.source || '');
			var rid = ridOf(x);
			var name = String(x.name != null ? x.name : (x.title || ''));
			out.push({
				id: String(x.id || favoriteId({source: src, rid: rid, name: name})),
				name: name,
				artist: String(x.artist || ''),
				album: String(x.album || ''),
				duration: Number(x.duration) || 0,
				rid: rid,
				source: src
			});
		}
		items = out;
		notify();
		return items.slice();
	}, function () {
		return items.slice();
	});
}

export function saveFavorites(list) {
	if (typeof fetch !== 'function') return Promise.resolve(null);
	return fetch('/api/favorites', {
		method: 'POST',
		headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
		body: JSON.stringify({items: list || []})
	}).then(function (r) {
		if (!r || !r.ok) throw new Error('http ' + (r ? r.status : '?'));
		return r.json();
	});
}

/* Toggle one item; optimistic UI update then write back to the jukebox machine.
 * Resolves true when the server write succeeded, false when it was rolled back. */
export function toggleFavorite(item) {
	if (!item) return Promise.resolve(false);
	var fav = normalizeFavorite(item);
	var prev = items.slice();
	var exists = false;
	for (var i = 0; i < items.length; i++) {
		if (items[i] && items[i].id === fav.id) { exists = true; break; }
	}
	if (exists) {
		items = items.filter(function (x) { return x && x.id !== fav.id; });
	} else {
		items = items.concat([fav]);
	}
	notify();
	return saveFavorites(items).then(function () {
		return true;
	}, function () {
		items = prev;
		notify();
		return false;
	});
}

export function removeFavorite(id) {
	var prev = items.slice();
	items = items.filter(function (x) { return x && x.id !== id; });
	notify();
	return saveFavorites(items).then(function () {
		return true;
	}, function () {
		items = prev;
		notify();
		return false;
	});
}
