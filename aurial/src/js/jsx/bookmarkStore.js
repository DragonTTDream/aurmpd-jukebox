/*
 * Bookmarks client (B6, 2027-01-01).
 *
 * Endpoints (src/http_server.cpp, replyBookmarks / saveBookmark; path constant
 * API_BOOKMARK in src/api_paths.h). Storage is the favorites storage style:
 * .mpd/aurmpd-bookmarks.json written by writeTextFileAtomic().
 *
 *   GET  /api/bookmark -> {"ok":true,"version":1,"items":[{id,title,artist,album,url,source,duration,createdAt}]}
 *   POST /api/bookmark <- {"action":"add","item":{title,artist,album,url,source,duration}}
 *   POST /api/bookmark <- {"action":"delete","id":"b3"}
 *   errors: 400 {"ok":false,"error":"..."} / 404 {"ok":false,"error":"bookmark id not found"}
 *
 * Both writes return the stored document, so the list in the UI is always the
 * server's copy. Enqueue/play on click is NOT done here: the component publishes
 * the existing "playerEnqueue" event (player.js -> POST /api/queue/add/play), so
 * this module keeps one job - talk to /api/bookmark.
 *
 * Shape follows settingsStore.js / downloadStore.js: fetch call-sites live here
 * only, !r.ok goes through errorText(). ESM exports; node >= 22 can require()
 * this module (bookmarkStore.test via settings.test.js). ES5-only runtime syntax.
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

function text(v) { return (typeof v === 'string') ? v : ''; }
function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }

/* Item as the backend stores it (title falls back to url, exactly like the server). */
export function makeBookmarkItem(track) {
	var t = (track && typeof track === 'object') ? track : {};
	var url = text(t.url);
	var title = text(t.title);
	return {
		title: title === '' ? url : title,
		artist: text(t.artist),
		album: text(t.album),
		url: url,
		source: text(t.source),
		duration: num(t.duration)
	};
}

/* Server document -> UI rows; keeps the server order and only reads known fields. */
export function normalizeBookmarks(payload) {
	var p = (payload && typeof payload === 'object') ? payload : {};
	var list = (p.items instanceof Array) ? p.items : [];
	var rows = [];
	for (var i = 0; i < list.length; i++) {
		var it = list[i];
		if (!it || typeof it !== 'object') continue;
		rows.push({
			id: text(it.id),
			title: text(it.title),
			artist: text(it.artist),
			album: text(it.album),
			url: text(it.url),
			source: text(it.source),
			duration: num(it.duration),
			createdAt: num(it.createdAt)
		});
	}
	return rows;
}

export function fetchBookmarks() {
	if (typeof fetch !== 'function') return Promise.resolve([]);
	return fetch(API.BOOKMARK, {headers: {'Accept': 'application/json'}}).then(function (r) {
		if (!r || !r.ok) return errorText(r);
		return r.json();
	}).then(normalizeBookmarks);
}

function postBookmarks(body) {
	if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
	return fetch(API.BOOKMARK, {
		method: 'POST',
		headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
		body: JSON.stringify(body)
	}).then(function (r) {
		if (!r || !r.ok) return errorText(r);
		return r.json();
	}).then(normalizeBookmarks);
}

export function addBookmark(track) {
	return postBookmarks({action: 'add', item: makeBookmarkItem(track)});
}

export function deleteBookmark(id) {
	return postBookmarks({action: 'delete', id: text(id)});
}
