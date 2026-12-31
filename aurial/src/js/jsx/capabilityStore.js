/*
 * Capability self-report client (B8, 2027-01-01).
 *
 * Endpoint (src/http_server.cpp, replyCapabilities; path constant in src/api_paths.h):
 *   GET /api/capabilities ->
 *     {"ok":true,"version":"1.1.0","version_source":"...",
 *      "endpoints":[{"method":"GET","path":"/api/queue","pattern":false}, ...],
 *      "ws_commands":["MPD_API_SET_PLAY", ...]}
 *
 * The payload is the server's own list of what it can do (built from code facts:
 * YMPD_VERSION_* in config.h, the API_* constants of src/api_paths.h, and the
 * MPD_CMDS command table intersected with the frontend vocabulary). The UI only
 * displays it - it never builds a capability list locally.
 *
 * Shape follows settingsStore.js: the fetch call-site lives here only, failures
 * go through errorText() so the server's own "error" text reaches the UI.
 * ESM exports; node >= 22 can require() this module for settings.test.js.
 * Runtime syntax is ES5 only (the bundle is built in a node:12 container).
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

/* Normalized view: {version, endpoints:[{method,path,pattern}], wsCommands:[]} */
export function normalizeCapabilities(payload) {
	var p = (payload && typeof payload === 'object') ? payload : {};
	var list = (p.endpoints instanceof Array) ? p.endpoints : [];
	var out = [];
	for (var i = 0; i < list.length; i++) {
		var e = list[i];
		if (!e || typeof e !== 'object') continue;
		out.push({
			method: (typeof e.method === 'string') ? e.method : '',
			path: (typeof e.path === 'string') ? e.path : '',
			pattern: (e.pattern === true)
		});
	}
	var cmds = (p.ws_commands instanceof Array) ? p.ws_commands : [];
	var ws = [];
	for (var j = 0; j < cmds.length; j++) {
		if (typeof cmds[j] === 'string') ws.push(cmds[j]);
	}
	return {
		version: (typeof p.version === 'string') ? p.version : '',
		endpoints: out,
		wsCommands: ws
	};
}

export function fetchCapabilities() {
	if (typeof fetch !== 'function') {
		return Promise.resolve(normalizeCapabilities(null));
	}
	return fetch(API.CAPABILITIES, {headers: {'Accept': 'application/json'}}).then(function (r) {
		if (!r || !r.ok) return errorText(r);
		return r.json();
	}).then(normalizeCapabilities);
}

/* Grouping for the settings page: "GET /api/x" rows, patterns marked with '*'. */
export function capabilityRows(capabilities) {
	var rows = [];
	var list = (capabilities && capabilities.endpoints instanceof Array) ? capabilities.endpoints : [];
	for (var i = 0; i < list.length; i++) {
		var e = list[i];
		rows.push({
			key: e.method + ' ' + e.path,
			label: e.method + ' ' + e.path + (e.pattern ? ' *' : '')
		});
	}
	return rows;
}
