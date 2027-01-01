/*
 * Cache-limit settings client (缓存上限块, 2027-01-01, 前端半边).
 *
 * Endpoints this client talks against:
 *   GET  /api/settings/cache  -> {"ok":true,"max":N}
 *   POST /api/settings/cache  <- {"max":N}     -> {"ok":true,"max":N}
 *
 * The server route does not exist yet: src/http_server.cpp keeps the limit as the
 * compile-time constant CACHE_MAX_FILES (src/http_server.cpp:1937) and has no
 * kApiRoutes entry for this path. So GET answers 404 and fetchCache() resolves
 * with {supported:false} - the UI hides the whole block (no toast, no error line,
 * no retry loop). "supported" is decided from the HTTP status only, never from a
 * guess: 200 => true, 404/405 => false, anything else => false (a broken endpoint
 * must not render an input the user cannot save to).
 *
 * Range rule mirrors the server constant: 10..200 integers. validateCache() is the
 * *single* rule both the UI and the test use; it returns an i18n key ('' = ok).
 *
 * Shape follows settingsStore.js (fetch call-site lives here only, !r.ok goes
 * through errorText()). ESM exports; node require()s this module in settings.test.js.
 */

import {API} from '../api.js';

export const CACHE_MIN = 10;
export const CACHE_MAX = 200;

/* '' = 合法；否则返回该显示的 i18n 键。 */
export function validateCache(text) {
	var s = String(text == null ? '' : text).trim();
	if (!/^\d{1,3}$/.test(s)) return 'settings.cacheBadRange';
	var n = parseInt(s, 10);
	if (!isFinite(n) || n < CACHE_MIN || n > CACHE_MAX) return 'settings.cacheBadRange';
	return '';
}

export function fetchCache() {
	if (typeof fetch !== 'function') {
		return Promise.resolve({supported: false, max: 0});
	}
	return fetch(API.SETTINGS_CACHE, {headers: {'Accept': 'application/json'}}).then(function (r) {
		if (!r) return {supported: false, max: 0};
		if (r.status === 404 || r.status === 405) return {supported: false, max: 0};
		if (!r.ok) return {supported: false, max: 0};
		return r.json().then(function (payload) {
			var p = (payload && typeof payload === 'object') ? payload : {};
			var n = Number(p.max);
			if (!isFinite(n) || n <= 0) {
				var alt = Number(p.cacheMaxFiles);
				n = (isFinite(alt) && alt > 0) ? alt : 0;
			}
			return {supported: true, max: Math.floor(n)};
		}, function () {
			/* 200 但正文不是 JSON：端点在、形状不认识 - 当作不可改，整块隐藏 */
			return {supported: false, max: 0};
		});
	}, function () {
		/* 网络层拒绝（服务没起 / 连接被拒）：不渲染、不刷错 */
		return {supported: false, max: 0};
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

export function saveCache(max) {
	if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
	var n = Math.floor(Number(max));
	if (!isFinite(n) || n < CACHE_MIN || n > CACHE_MAX) return Promise.reject(new Error('range'));
	return fetch(API.SETTINGS_CACHE, {
		method: 'POST',
		headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
		body: JSON.stringify({max: n})
	}).then(function (r) {
		if (!r || !r.ok) return errorText(r);
		return r.json();
	});
}
