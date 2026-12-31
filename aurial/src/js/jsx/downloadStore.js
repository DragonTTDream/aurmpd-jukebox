/*
 * Download directory + download task API client.
 * All fetch() calls for download settings and tasks live in this module so the
 * fetch call-site count inside sources.js stays pinned by its unit test.
 *
 * Endpoints:
 *   GET/POST /api/download/dirs   {"dirs":[{id,path}],"default":path}
 *   POST     /api/download        {"url","dir","filename"} -> {"ok":true,"task":id}
 *   GET      /api/download/status {"tasks":[{id,state,path,bytes,error,ts}]}
 */

import {API} from '../api.js';

export function fetchDownloadDirs() {
	if (typeof fetch !== 'function') return Promise.resolve({dirs: [], default: ''});
	return fetch(API.DOWNLOAD_DIRS).then(function (r) {
		if (!r || !r.ok) throw new Error('http ' + (r ? r.status : '?'));
		return r.json();
	}).then(function (payload) {
		var list = (payload && payload.dirs instanceof Array) ? payload.dirs : [];
		var dirs = [];
		for (var i = 0; i < list.length; i++) {
			var d = list[i];
			if (!d || typeof d !== 'object') continue;
			if (typeof d.path !== 'string' || d.path === '') continue;
			dirs.push({id: String(d.id || ('d' + (i + 1))), path: d.path});
		}
		return {
			dirs: dirs,
			default: (payload && typeof payload.default === 'string') ? payload.default : ''
		};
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

export function saveDownloadDirs(payload) {
	if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
	return fetch(API.DOWNLOAD_DIRS, {
		method: 'POST',
		headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
		body: JSON.stringify(payload || {dirs: [], default: ''})
	}).then(function (r) {
		if (!r || !r.ok) return errorText(r);
		return r.json();
	});
}

export function startDownload(payload) {
	if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
	return fetch(API.DOWNLOAD, {
		method: 'POST',
		headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
		body: JSON.stringify(payload || {})
	}).then(function (r) {
		if (!r || !r.ok) return errorText(r);
		return r.json();
	});
}

export function fetchDownloadStatus() {
	if (typeof fetch !== 'function') return Promise.resolve([]);
	return fetch(API.DOWNLOAD_STATUS).then(function (r) {
		if (!r || !r.ok) throw new Error('http ' + (r ? r.status : '?'));
		return r.json();
	}).then(function (payload) {
		return (payload && payload.tasks instanceof Array) ? payload.tasks : [];
	});
}

export function waitDownloadTask(taskId, timeoutMs) {
	var limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : 180000;
	var started = Date.now();
	return new Promise(function (resolve) {
		function tick() {
			fetchDownloadStatus().then(function (tasks) {
				var found = null;
				for (var i = 0; i < tasks.length; i++) {
					if (tasks[i] && tasks[i].id === taskId) { found = tasks[i]; break; }
				}
				if (found && found.state !== 'running') { resolve(found); return; }
				if (Date.now() - started > limit) {
					resolve(found || {id: taskId, state: 'failed', error: 'timeout'});
					return;
				}
				setTimeout(tick, 1000);
			}, function () {
				if (Date.now() - started > limit) {
					resolve({id: taskId, state: 'failed', error: 'timeout'});
					return;
				}
				setTimeout(tick, 1500);
			});
		}
		tick();
	});
}

/* Filename helpers: "<title> - <artist>.<ext>", illegal chars removed, 80 chars max. */
export function sanitizeFilePart(text) {
	var s = String(text == null ? '' : text);
	s = s.replace(/[\\/:*?"<>|]/g, '');
	s = s.replace(/[\x00-\x1f]/g, '');
	s = s.replace(/\.\.+/g, '');
	s = s.trim();
	if (s.length > 80) s = s.substring(0, 80);
	s = s.trim();
	return s;
}

export function extFromUrl(url) {
	var u = String(url || '');
	var m = /[?&]u=([^&]+)/.exec(u);
	if (m) {
		try { u = decodeURIComponent(m[1]); } catch (e) {}
	}
	u = u.split('#')[0].split('?')[0];
	var mm = /\.([A-Za-z0-9]{2,5})$/.exec(u);
	if (mm && /^(mp3|flac|m4a|aac|wav|ogg|opus|ape|wma)$/i.test(mm[1])) {
		return mm[1].toLowerCase();
	}
	return 'mp3';
}

export function buildFilename(item, url) {
	var name = sanitizeFilePart(item && (item.name != null ? item.name : (item.title || '')));
	var artist = sanitizeFilePart(item && item.artist);
	var base = name || 'download';
	if (artist !== '') base = base + ' - ' + artist;
	base = sanitizeFilePart(base) || 'download';
	if (base.length > 80) base = base.substring(0, 80);
	return base + '.' + extFromUrl(url);
}
