/*
 * Local lyric sidecar client (B5, 2027-01-01).
 *
 * Endpoint (src/http_server.cpp, replyLocalLyric; constant API_LYRICS_LOCAL):
 *   GET /api/lyrics/local?path=<path relative to mpd music_directory>
 *     200 -> text/plain; charset=utf-8   (the ".lrc" sidecar of the same-named song)
 *     400 {"ok":false,"error":"...","path":"..."}   bad/absolute/escaping path
 *     404 {"ok":false,"error":"local lyric file not found","path":"..."}
 *     413/415/503 JSON errors for too-large / not-text / root-unknown
 *
 * Why the client sends the track uri as-is: a local entry's uri IS the path
 * relative to mpd's music_directory (the server resolves the root itself by
 * asking mpd, so the UI never handles a filesystem path). Online entries
 * (http/https uri, see nowplaying.js isOnline) have no local file ⇒ this module
 * returns an empty path and the UI does not send a request.
 *
 * Shape follows settingsStore.js: fetch call-site lives here only, failures go
 * through errorText(). ESM exports; node >= 22 can require() this module.
 * ES5-only runtime syntax (bundle is built in a node:12 container).
 */

import {API} from '../api.js';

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

/* Path to ask for, '' when the entry has no local file (online uri / no uri).
 * The client-side rules mirror the server's (server stays authoritative):
 * only a path relative to the music directory makes sense here, so anything
 * with a scheme, a drive letter, a backslash or a leading '/' is dropped. */
export function localLyricPath(track) {
	var t = (track && typeof track === 'object') ? track : {};
	var uri = (typeof t.url === 'string') ? t.url : '';
	if (uri === '') return '';
	if (uri.indexOf('http://') === 0 || uri.indexOf('https://') === 0) return '';
	if (uri.indexOf(':') >= 0) return '';
	if (uri.indexOf('\\') >= 0) return '';
	if (uri.charAt(0) === '/') return '';
	return uri;
}

/* '' => nothing to ask (caller must say so in the UI, not stay silent). */
export function localLyricUrl(path) {
	var p = (typeof path === 'string') ? path : '';
	if (p === '') return '';
	return API.LYRICS_LOCAL + '?path=' + encodeURIComponent(p);
}

export function fetchLocalLyric(path) {
	var url = localLyricUrl(path);
	if (url === '') return Promise.reject(new Error('no local file for this entry'));
	if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
	return fetch(url, {headers: {'Accept': 'text/plain'}}).then(function (r) {
		if (!r || !r.ok) return errorText(r);
		if (typeof r.text === 'function') return r.text();
		return '';
	});
}
