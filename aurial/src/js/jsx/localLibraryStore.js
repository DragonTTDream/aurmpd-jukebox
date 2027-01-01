/*
 * Local library directory settings client (2.0.0).
 *
 * Endpoints this client talks against:
 *   GET  /api/settings/local-library -> {"ok":true,"dir":"...","effective":"...","default":"...","exists":bool,"linked":bool,"link":"local"}
 *   POST /api/settings/local-library <- {"dir":"..."} -> same shape
 *
 * The server keeps the saved directory in .mpd/aurmpd-local-library.json and
 * exposes it to MPD through a "local" junction inside the cache dir (the MPD
 * music_directory). An empty dir means "use the default Music folder".
 * A missing endpoint (404/405) resolves with supported:false and the settings
 * block hides itself, same convention as cacheStore.js.
 */

import {API} from '../api.js';

function normalize(p) {
	if (!p || typeof p !== 'object') return null;
	var saved = (typeof p.dir === 'string') ? p.dir : '';
	var eff = (typeof p.effective === 'string') ? p.effective : saved;
	var def = (typeof p['default'] === 'string') ? p['default'] : '';
	if (!eff && !def) return null;
	return {
		supported: true,
		dir: saved,
		effective: eff || def,
		defaultDir: def,
		exists: !!p.exists,
		linked: !!p.linked
	};
}

export function fetchLocalLibrary() {
	if (typeof fetch !== 'function') {
		return Promise.resolve({supported: false, dir: '', effective: '', defaultDir: '', exists: false, linked: false});
	}
	return fetch(API.SETTINGS_LOCAL_LIBRARY, {headers: {'Accept': 'application/json'}}).then(function (r) {
		if (!r) return {supported: false};
		if (r.status === 404 || r.status === 405) return {supported: false};
		if (!r.ok) return {supported: false};
		return r.json().then(function (payload) {
			var n = normalize(payload);
			return n || {supported: false};
		}, function () {
			return {supported: false};
		});
	}, function () {
		return {supported: false};
	});
}

function errorText(r) {
	if (r && typeof r.json === 'function') {
		return r.json().then(function (j) {
			throw new Error((j && j.error) ? j.error : ('http ' + (r ? r.status : '?')));
		}, function () {
			throw new Error('http ' + (r ? r.status : '?'));
		});
	}
	return Promise.reject(new Error('http ' + (r ? r.status : '?')));
}

/* Directory picker listing: GET /api/fs/dirs?path=<abs>
 * -> {ok, path, parent, roots:[...], dirs:[{name,path}]} (one level, absolute only).
 * Missing endpoint resolves with {supported:false} and the picker stays closed. */
export function fetchDirs(path) {
	if (typeof fetch !== 'function') return Promise.resolve({supported: false});
	var url = API.FS_DIRS;
	if (path) url += '?path=' + encodeURIComponent(String(path));
	return fetch(url, {headers: {'Accept': 'application/json'}}).then(function (r) {
		if (!r) return {supported: false};
		if (r.status === 404 || r.status === 405) return {supported: false};
		if (!r.ok) return errorText(r);
		return r.json().then(function (p) {
			if (!p || typeof p !== 'object' || typeof p.path !== 'string') return {supported: false};
			return {
				supported: true,
				path: p.path,
				parent: (typeof p.parent === 'string') ? p.parent : '',
				roots: Array.isArray(p.roots) ? p.roots : [],
				dirs: Array.isArray(p.dirs) ? p.dirs.filter(function (d) { return d && typeof d.path === 'string'; }) : []
			};
		}, function () {
			return {supported: false};
		});
	}, function () {
		return {supported: false};
	});
}

export function saveLocalLibrary(dir) {
	if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
	return fetch(API.SETTINGS_LOCAL_LIBRARY, {
		method: 'POST',
		headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
		body: JSON.stringify({dir: String(dir == null ? '' : dir)})
	}).then(function (r) {
		if (!r || !r.ok) return errorText(r);
		return r.json();
	});
}
