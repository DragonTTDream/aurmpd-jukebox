#!/usr/bin/env node
/*
 * Local verification for playlist/entity batch enqueue (2026-12-31).
 *   node src/js/jsx/entityQueueCheck.js
 * Last line: ENTITY-QUEUE-CHECK passed=<N> failed=0
 * Covers: all 50 songs kept in order, resolver failure skip, one batch request
 * descriptor (POST /api/queue/cache action=add) with exactly one fetch call,
 * playlist paging decision (total=100 -> two pages).
 */
var path = require('path');
var assert = require('assert');
var E = require(path.join(__dirname, 'entityQueue.js'));
var QCS = require(path.join(__dirname, 'queueCacheStore.js'));

var passed = 0;
var failed = 0;
function step(name, cond, detail) {
	if (cond) { passed++; console.log('ok ' + name); }
	else { failed++; console.log('FAIL ' + name + (detail ? ': ' + detail : '')); }
}

function makeSongs(n) {
	var list = [];
	for (var i = 0; i < n; i++) {
		list.push({
			rid: 1000 + i, name: 'song-' + i, rawName: 'song-' + i,
			artist: 'singer-' + i, album: 'album-' + i, duration: 180 + i,
			source: 'kuwo'
		});
	}
	return list;
}

function tracksOf(songs) {
	return songs.map(function (s, i) {
		return E.entityTrack(s, 'https://kw.example/t/' + i + '.mp3', 'kuwo');
	});
}

function run() {
	var songs50 = makeSongs(50);
	var tracks50 = tracksOf(songs50);
	step('entity-track-shape', tracks50[0].title === 'song-0' && tracks50[0].source === 'kuwo' &&
		tracks50[0].url === 'https://kw.example/t/0.mp3' && tracks50[0].duration === 180);

	var req = QCS.queueCacheRequest('add', tracks50);
	var body = null;
	try { body = JSON.parse(req.options.body); } catch (e) { body = null; }
	step('batch-add-descriptor-one-request', req.url === '/api/queue/cache' &&
		req.options.method === 'POST' && body && body.action === 'add' &&
		body.tracks.length === 50 && body.tracks[0].title === 'song-0' &&
		body.tracks[49].title === 'song-49',
		'url=' + req.url + ' n=' + (body && body.tracks ? body.tracks.length : 'null'));

	step('playlist-50-keeps-order', body && body.tracks.every(function (t, i) {
		return t.title === 'song-' + i;
	}));

	var calls = [];
	global.fetch = function (url, options) {
		calls.push({url: url, options: options});
		return Promise.resolve({ok: true, status: 200, json: function () { return Promise.resolve([]); }});
	};
	return QCS.postQueueCache('add', tracks50).then(function () {
		step('post-queue-cache-single-fetch', calls.length === 1 && calls[0].url === '/api/queue/cache' &&
			JSON.parse(calls[0].options.body).tracks.length === 50,
			'calls=' + calls.length);
		global.fetch = function () {
			return Promise.resolve({ok: false, status: 500, json: function () { return Promise.resolve(null); }});
		};
		return QCS.postQueueCache('add', tracks50).then(function () {
			step('post-queue-cache-http-error', false, 'expected rejection');
		}, function (err) {
			step('post-queue-cache-http-error', err && err.status === 500, String(err));
		});
	}).then(function () {
		var failIdx = {3: 1, 7: 1, 12: 1, 30: 1, 49: 1};
		return E.resolveEntityTracks(songs50, function (s, i) {
			var idx = Number(String(s.name).replace('song-', ''));
			if (failIdx[idx]) return Promise.reject(new Error('resolve failed'));
			return E.entityTrack(s, 'https://kw.example/t/' + idx + '.mp3', 'kuwo');
		});
	}).then(function (res) {
		step('resolve-skips-failed-keeps-rest', res.tracks.length === 45 && res.failed === 5,
			'n=' + res.tracks.length + ' failed=' + res.failed);
		var okTracks = res.tracks.map(function (t) { return t.title; });
		step('resolve-order-preserved', okTracks[0] === 'song-0' && okTracks[2] === 'song-2' &&
			okTracks[3] === 'song-4' && okTracks[43] === 'song-47' &&
			okTracks[44] === 'song-48');
	}).then(function () {
		var f = E.entityShouldFetchNextPage;
		step('pages-50-of-50-stop', f(50, 50, 50, 50, 47, 500) === false);
		step('pages-100-need-page2', f(50, 50, 100, 50, 47, 500) === true);
		step('pages-100-after-page2-stop', f(50, 50, 100, 100, 94, 500) === false);
		step('pages-unknown-total-short-page-stop', f(20, 50, null, 20, 20, 500) === false);
		step('pages-unknown-total-full-page-continue', f(50, 50, null, 50, 47, 500) === true);
		step('pages-empty-stop', f(0, 50, 100, 50, 47, 500) === false);
		step('pages-cap-stop', f(50, 50, 200, 170, 160, 150) === false);
		var e = E.MAX_ENTITY_SONGS;
		step('entity-constants', e === 500 && E.MAX_ENTITY_PAGES === 20);
	}).then(function () {
		console.log('ENTITY-QUEUE-CHECK passed=' + passed + ' failed=' + failed);
		if (failed > 0) process.exit(1);
	}, function (err) {
		console.log('FAIL unexpected ' + (err && err.stack ? err.stack : err));
		console.log('ENTITY-QUEUE-CHECK passed=' + passed + ' failed=' + (failed + 1));
		process.exit(1);
	});
}

run();
