/*
 * Listening-port settings API client (端口设置卡, 2026-12-31).
 *
 * Endpoints (see src/http_server.cpp, replySettingsPort / saveSettingsPort):
 *   GET  /api/settings/port  -> {"ok":true,"saved":N,"effective":N,"restart_needed":bool,"source":"config|cmdline|default"}
 *   POST /api/settings/port  <- {"port":N}  -> {"ok":true,"saved":true,"effective":N,"restart_needed":bool,"source":...}
 *
 * Semantics = 写入 + 重启生效: the server has exactly one mg_http_listen() call
 * site (src/main.cpp), so a saved port only shows up on the next aurmpd start.
 * "effective" is the port this running process is actually listening on;
 * "restart_needed" is true when the saved value differs from it.
 *
 * Rule (backend is authoritative, mirrored here): 1024..65535 and != 6600
 * (mpd's own port). validatePort() below is the ONE rule the UI and the test use.
 *
 * Shape follows downloadStore.js:12-54 (fetch call-site lives here only,
 * `!r.ok` goes through errorText()). ESM exports; node can require() this
 * module for settings.test.js (node >= 22 require(esm)).
 */

import {API} from '../api.js';

export const PORT_MIN = 1024;
export const PORT_MAX = 65535;
export const PORT_MPD = 6600;
export const PORT_DEFAULT = 8600;

/* '' = 合法；否则返回该用的 i18n 键（settings.js 直接 t(key) 显示红字）。 */
export function validatePort(text) {
	var s = String(text == null ? '' : text).trim();
	if (!/^\d{4,5}$/.test(s)) return 'settings.portBadRange';
	var n = parseInt(s, 10);
	if (!isFinite(n) || n < PORT_MIN || n > PORT_MAX) return 'settings.portBadRange';
	if (n === PORT_MPD) return 'settings.portBadMpd';
	return '';
}

export function fetchPort() {
	if (typeof fetch !== 'function') {
		return Promise.resolve({saved: 0, effective: PORT_DEFAULT, restart_needed: false, source: 'default'});
	}
	return fetch(API.SETTINGS_PORT).then(function (r) {
		if (!r || !r.ok) throw new Error('http ' + (r ? r.status : '?'));
		return r.json();
	}).then(function (payload) {
		var p = (payload && typeof payload === 'object') ? payload : {};
		var saved = (typeof p.saved === 'number' && isFinite(p.saved)) ? p.saved : 0;
		var effective = (typeof p.effective === 'number' && isFinite(p.effective)) ? p.effective : PORT_DEFAULT;
		return {
			saved: saved,
			effective: effective,
			restart_needed: (saved > 0 && saved !== effective),
			source: (typeof p.source === 'string') ? p.source : 'default'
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

export function savePort(port) {
	if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
	return fetch(API.SETTINGS_PORT, {
		method: 'POST',
		headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
		body: JSON.stringify({port: port})
	}).then(function (r) {
		if (!r || !r.ok) return errorText(r);
		return r.json();
	});
}
