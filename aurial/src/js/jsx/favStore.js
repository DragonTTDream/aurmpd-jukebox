/*
 * Favorites store shared by every view. GET/POST /api/favorites keeps the
 * list in .mpd/aurmpd-favorites.json on the jukebox machine, so favorites follow
 * the user across devices. All fetch() calls for favorites live here (the
 * network call-site count inside sources.js is pinned by its unit test).
 *
 * v2 (2026-12-31): multiple folders. The server document is
 *   {version:2, folders:[{id, name, items:[...]}], items:[default folder items]}
 * Legacy {items:[...]} responses are migrated into folder "default".
 * CommonJS exports (like kw.js) so node can require this module for fav2.test.js.
 */

/* C-12：路径常量收进 api.js（CommonJS 写法，node 22 可 require(ESM)） */
var API = require('../api').API;

var DEFAULT_FOLDER_ID = 'default';
var DEFAULT_FOLDER_NAME = '默认收藏夹';

var folders = [{ id: DEFAULT_FOLDER_ID, name: DEFAULT_FOLDER_NAME, items: [] }];
var items = [];        // legacy view: default folder items
var listeners = [];
var folderListeners = [];

function defaultFolderName() { return DEFAULT_FOLDER_NAME; }

function cloneFolder(f) {
	var list = [];
	var src = (f && f.items instanceof Array) ? f.items : [];
	for (var i = 0; i < src.length; i++) {
		var x = src[i];
		if (x && typeof x === 'object') list.push(x);
	}
	return { id: String(f && f.id != null ? f.id : ''), name: String(f && f.name != null ? f.name : ''), items: list };
}

function getFolders() {
	var out = [];
	for (var i = 0; i < folders.length; i++) out.push(cloneFolder(folders[i]));
	return out;
}

function findFolder(list, ref) {
	var want = String(ref == null ? '' : ref);
	if (want === '') want = DEFAULT_FOLDER_ID;
	for (var i = 0; i < list.length; i++) {
		if (list[i] && String(list[i].id) === want) return i;
	}
	for (var j = 0; j < list.length; j++) {
		if (list[j] && String(list[j].name) === want) return j;
	}
	return -1;
}

function defaultItemsOf(list) {
	var idx = findFolder(list, DEFAULT_FOLDER_ID);
	if (idx < 0) return [];
	return list[idx].items.slice();
}

function notifyFolders() {
	var snap = getFolders();
	for (var i = 0; i < folderListeners.length; i++) {
		try { folderListeners[i](snap); } catch (e) {}
	}
}

function notify() {
	var snap = items.slice();
	for (var i = 0; i < listeners.length; i++) {
		try { listeners[i](snap); } catch (e) {}
	}
}

function publish() {
	items = defaultItemsOf(folders);
	notify();
	notifyFolders();
}

function ridOf(item) {
	if (!item) return '';
	if (item.rid != null && String(item.rid) !== '') return item.rid;
	if (item.uid != null && String(item.uid) !== '') return item.uid;
	if (item.musicrid != null && String(item.musicrid) !== '') return item.musicrid;
	return '';
}

function favoriteId(item) {
	var src = String((item && item.source) || '');
	var rid = ridOf(item);
	var name = String((item && (item.name != null ? item.name : (item.title || ''))) || '');
	return src + ':' + String(rid) + ':' + name;
}

function normalizeFavorite(item) {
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

function normalizeStoredItem(x) {
	if (!x || typeof x !== 'object') return null;
	var src = String(x.source || '');
	var rid = ridOf(x);
	var name = String(x.name != null ? x.name : (x.title || ''));
	return {
		id: String(x.id || favoriteId({source: src, rid: rid, name: name})),
		name: name,
		artist: String(x.artist || ''),
		album: String(x.album || ''),
		duration: Number(x.duration) || 0,
		rid: rid,
		source: src
	};
}

function itemsFromArray(arr) {
	var out = [];
	if (!(arr instanceof Array)) return out;
	for (var i = 0; i < arr.length; i++) {
		var x = normalizeStoredItem(arr[i]);
		if (x) out.push(x);
	}
	return out;
}

/* Apply a server document (v2 folders or legacy items) into local state. */
function applyDoc(payload) {
	if (!payload || typeof payload !== 'object') return false;
	var hasFolders = payload.folders instanceof Array;
	var hasItems = payload.items instanceof Array;
	if (!hasFolders && !hasItems) return false;
	var out = [];
	if (hasFolders) {
		for (var i = 0; i < payload.folders.length; i++) {
			var f = payload.folders[i];
			if (!f || typeof f !== 'object') continue;
			var fid = String(f.id != null ? f.id : '');
			if (fid === '') fid = 'f' + (out.length + 1);
			out.push({
				id: fid,
				name: String(f.name != null ? f.name : fid),
				items: itemsFromArray(f.items)
			});
		}
	}
	if (findFolder(out, DEFAULT_FOLDER_ID) < 0) {
		out.unshift({
			id: DEFAULT_FOLDER_ID,
			name: DEFAULT_FOLDER_NAME,
			items: hasItems ? itemsFromArray(payload.items) : []
		});
	}
	folders = out;
	publish();
	return true;
}

function getFavorites() {
	return items.slice();
}

/* Snapshot helper used by views that render the current favorites list. */
function useFavorites() {
	return items.slice();
}

function getFolderItems(folder) {
	var idx = findFolder(folders, folder == null ? DEFAULT_FOLDER_ID : folder);
	if (idx < 0) return [];
	return folders[idx].items.slice();
}

function subscribeFavorites(fn) {
	if (typeof fn !== 'function') return function () {};
	listeners.push(fn);
	return function () {
		var i = listeners.indexOf(fn);
		if (i >= 0) listeners.splice(i, 1);
	};
}

function subscribeFolders(fn) {
	if (typeof fn !== 'function') return function () {};
	folderListeners.push(fn);
	return function () {
		var i = folderListeners.indexOf(fn);
		if (i >= 0) folderListeners.splice(i, 1);
	};
}

function isFavorite(item, folder) {
	if (!item) return false;
	var id = favoriteId(item);
	var list = getFolderItems(folder == null ? DEFAULT_FOLDER_ID : folder);
	for (var i = 0; i < list.length; i++) {
		if (list[i] && list[i].id === id) return true;
	}
	return false;
}

function loadFavorites() {
	if (typeof fetch !== 'function') return Promise.resolve(getFavorites());
	return fetch(API.FAVORITES).then(function (r) {
		if (!r || !r.ok) throw new Error('http ' + (r ? r.status : '?'));
		return r.json();
	}).then(function (payload) {
		applyDoc(payload);
		return getFavorites();
	}, function () {
		return getFavorites();
	});
}

function postJson(body) {
	return fetch(API.FAVORITES, {
		method: 'POST',
		headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
		body: JSON.stringify(body)
	}).then(function (r) {
		if (!r || !r.ok) {
			var readErr = (r && typeof r.json === 'function')
				? r.json().then(function (e) { return e; }, function () { return null; })
				: Promise.resolve(null);
			return readErr.then(function (e) {
				throw new Error((e && e.error) ? String(e.error) : ('http ' + (r ? r.status : '?')));
			});
		}
		return r.json();
	});
}

function saveFavorites(list) {
	if (typeof fetch !== 'function') return Promise.resolve(null);
	return postJson({items: list || []}).then(function (payload) {
		applyDoc(payload);
		return payload;
	});
}

function addFavorites(list, folder) {
	var arr = [];
	var src = (list instanceof Array) ? list : (list ? [list] : []);
	for (var i = 0; i < src.length; i++) {
		if (!src[i]) continue;
		arr.push(normalizeFavorite(src[i]));
	}
	if (arr.length === 0 || typeof fetch !== 'function') return Promise.resolve(false);
	var body = {action: 'add', folder: String(folder == null || folder === '' ? DEFAULT_FOLDER_ID : folder), items: arr};
	return postJson(body).then(function (payload) {
		applyDoc(payload);
		return true;
	}, function () {
		return false;
	});
}

function removeFavorites(folder, ids) {
	var ref = String(folder == null || folder === '' ? DEFAULT_FOLDER_ID : folder);
	var list = (ids instanceof Array) ? ids.slice() : (ids != null ? [ids] : []);
	if (list.length === 0 || typeof fetch !== 'function') return Promise.resolve(false);
	return postJson({action: 'remove', folder: ref, ids: list}).then(function (payload) {
		applyDoc(payload);
		return true;
	}, function () {
		return false;
	});
}

function createFolder(name) {
	var clean = String(name == null ? '' : name).trim();
	if (clean === '' || typeof fetch !== 'function') return Promise.resolve(null);
	return postJson({action: 'createFolder', name: clean}).then(function (payload) {
		applyDoc(payload);
		if (payload && payload.folder && typeof payload.folder === 'object') {
			return {id: String(payload.folder.id || ''), name: String(payload.folder.name || clean)};
		}
		var list = getFolders();
		for (var i = 0; i < list.length; i++) {
			if (list[i].name === clean || list[i].name.indexOf(clean + ' (') === 0) {
				return {id: list[i].id, name: list[i].name};
			}
		}
		return null;
	}, function () {
		return null;
	});
}

function renameFolder(folder, name) {
	var clean = String(name == null ? '' : name).trim();
	if (clean === '' || typeof fetch !== 'function') return Promise.resolve(false);
	return postJson({action: 'renameFolder', folder: String(folder == null ? '' : folder), name: clean}).then(function (payload) {
		applyDoc(payload);
		return true;
	}, function () {
		return false;
	});
}

function deleteFolder(folder) {
	if (typeof fetch !== 'function') return Promise.resolve(false);
	return postJson({action: 'deleteFolder', folder: String(folder == null ? '' : folder)}).then(function (payload) {
		applyDoc(payload);
		return true;
	}, function () {
		return false;
	});
}

/* Toggle one item in the given folder (default when omitted); server write
 * resolves true, rolled back/refused write resolves false. */
function toggleFavorite(item, folder) {
	if (!item) return Promise.resolve(false);
	var ref = String(folder == null || folder === '' ? DEFAULT_FOLDER_ID : folder);
	var fav = normalizeFavorite(item);
	if (isFavorite(fav, ref)) return removeFavorites(ref, [fav.id]);
	return addFavorites([fav], ref);
}

function removeFavorite(id, folder) {
	return removeFavorites(folder == null ? DEFAULT_FOLDER_ID : folder, [id]);
}

module.exports = {
	DEFAULT_FOLDER_ID: DEFAULT_FOLDER_ID,
	DEFAULT_FOLDER_NAME: DEFAULT_FOLDER_NAME,
	defaultFolderName: defaultFolderName,
	favoriteId: favoriteId,
	normalizeFavorite: normalizeFavorite,
	getFavorites: getFavorites,
	getFolders: getFolders,
	getFolderItems: getFolderItems,
	useFavorites: useFavorites,
	subscribeFavorites: subscribeFavorites,
	subscribeFolders: subscribeFolders,
	isFavorite: isFavorite,
	loadFavorites: loadFavorites,
	saveFavorites: saveFavorites,
	addFavorites: addFavorites,
	removeFavorites: removeFavorites,
	createFolder: createFolder,
	renameFolder: renameFolder,
	deleteFolder: deleteFolder,
	toggleFavorite: toggleFavorite,
	removeFavorite: removeFavorite
};
