/*
 * 2026-12-31：音源跨设备存储。
 * 服务端接口 GET/POST /api/sources（aurmpd 存在 12 上的 .mpd/aurmpd-sources.json），
 * 前端每台设备启动时从 12 拉、导入/删除/启停/选点歌来源后写回 12；localStorage 只当缓存。
 * 单独放一个模块是为了不动 sources.js 里被单测固定数目的 fetch( 调用点（4 处）。
 */

import {API} from '../api.js';

export function loadServerSources() {
	if (typeof fetch !== 'function') return Promise.resolve(null);
	return fetch(API.SOURCES).then(function (r) {
		if (!r || !r.ok) throw new Error('http ' + (r ? r.status : '?'));
		return r.json();
	}).then(function (payload) {
		return (payload && typeof payload === 'object') ? payload : null;
	}, function () {
		return null;
	});
}

export function saveServerSources(payload) {
	if (typeof fetch !== 'function') return Promise.resolve(null);
	return fetch(API.SOURCES, {
		method: 'POST',
		headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
		body: JSON.stringify(payload || {})
	}).then(function (r) {
		if (!r || !r.ok) throw new Error('http ' + (r ? r.status : '?'));
		return r.json();
	}, function () {
		return null;
	});
}
