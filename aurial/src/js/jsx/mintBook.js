/*
 * Mint book (S3b, 2027-01-02): where a queue row came from.
 *
 * The server has no way to fetch a fresh chain by itself: a Song carries no
 * provider and no headers (src/song.hpp:47-58) and the library snapshot emits
 * the same Song shape (src/library.hpp:30, src/library.cpp:43-96), so a new
 * chain must be produced by the frontend. The queue row the server hands back
 * only has title/artist/duration/url, so the frontend has to remember, at the
 * moment it adds an ONLINE track to the queue, which source produced it and
 * with which parameters the chain was fetched. That memory is this book.
 *
 * Key: "title + artist + duration" fingerprint (the three fields a queue row
 * really carries). Value: provider + everything the chain builder needs
 * (mid / platform key / where the injected headers come from).
 *
 * Persisted in localStorage under the fixed key 'aurmpd.mintBook'
 * (MINT_KEY below). Cap MINT_MAX entries; over the cap the least recently
 * used entry is evicted (LRU by the `use` stamp, touched on write and on read).
 *
 * Throttle ledger (per queue_sid) lives in memory only: one attempt per
 * THROTTLE_MS, and after MAX_FAILS consecutive failures the sid is retired
 * (reason 'manual' = re-add it by hand, never auto-retried again).
 *
 * Shape follows kw.js: CommonJS module.exports, zero dependencies, no network,
 * pure functions with an injectable clock (`now`) so the throttle is testable.
 * localStorage is reached through a typeof guard, so plain `node` can require
 * this file (the unit tests do exactly that).
 */

var MINT_KEY = 'aurmpd.mintBook';
var MINT_MAX = 200;
var THROTTLE_MS = 60000;
var MAX_FAILS = 3;

/* Provider vocabulary (S3b, ASCII, two values only):
 *   'kuwo'   - built-in Kuwo playurl endpoint (kw.js playUrlTargetUrl)
 *   'record' - an imported source script (sources.js hostRequest)
 * Local files are never written into the book. */
var PROVIDER_KUWO = 'kuwo';
var PROVIDER_RECORD = 'record';

function text(v) { return (typeof v === 'string') ? v : (v == null ? '' : String(v)); }

function secOf(v) {
	var n = Math.floor(Number(v));
	return (isFinite(n) && n > 0) ? n : 0;
}

function nowOf(now) {
	var n = Math.floor(Number(now));
	if (isFinite(n) && n > 0) return n;
	return Math.floor(new Date().getTime());
}

/* Fingerprint = the three fields a queue row really carries.
 * Tab separated: title/artist can contain commas and spaces, a tab cannot
 * survive the queue JSON round trip in practice, and the join never needs
 * escaping because the parts are taken verbatim. */
function fingerprintOf(title, artist, duration) {
	return [text(title).trim(), text(artist).trim(), secOf(duration)].join('\t');
}

function store() {
	try {
		if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
			return localStorage;
		}
	} catch (e) { /* storage blocked (private mode) => book degrades to empty */ }
	return null;
}

function readBook() {
	var ls = store();
	if (!ls) return [];
	var raw = null;
	try { raw = ls.getItem(MINT_KEY); } catch (e) { return []; }
	if (!raw) return [];
	var arr = null;
	try { arr = JSON.parse(raw); } catch (e) { return []; }
	if (!(arr instanceof Array)) return [];
	return arr.filter(function (e) {
		return e && typeof e === 'object' && typeof e.fp === 'string' && e.fp !== '' &&
			(e.provider === PROVIDER_KUWO || e.provider === PROVIDER_RECORD);
	});
}

/* LRU eviction: newest `use` first, keep at most MINT_MAX entries. */
function trimBook(list) {
	var arr = (list instanceof Array) ? list : [];
	arr.sort(function (a, b) { return (Number(b.use) || 0) - (Number(a.use) || 0); });
	if (arr.length > MINT_MAX) arr = arr.slice(0, MINT_MAX);
	return arr;
}

function writeBook(list) {
	var ls = store();
	if (!ls) return false;
	try { ls.setItem(MINT_KEY, JSON.stringify(trimBook(list))); } catch (e) { return false; }
	return true;
}

/* 2.0.0: mirror every record to the server book (POST /api/mint-book, same
 * path as api.js API.MINT_BOOK). The server is the cross-browser source of
 * truth; localStorage stays as the fast local cache. Node tests have no
 * `window`, so they never touch the network here. */
function pushMintToServer(rec) {
	try {
		if (typeof window === 'undefined' || typeof fetch !== 'function') return;
		fetch('/api/mint-book', {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify(rec)
		}).catch(function () {});
	} catch (e) { /* network/storage errors must never break enqueueing */ }
}

/** Remember one freshly enqueued ONLINE track. Returns the fingerprint, '' when nothing was written. */
function mintWrite(entry, now) {
	var e = (entry && typeof entry === 'object') ? entry : null;
	if (!e) return '';
	var title = text(e.title).trim();
	var artist = text(e.artist).trim();
	var dur = secOf(e.duration);
	if (title === '' && artist === '') return '';
	var provider = text(e.provider);
	if (provider !== PROVIDER_KUWO && provider !== PROVIDER_RECORD) return '';   // local files: not recorded
	var mid = text(e.mid).trim();
	if (mid === '') return '';                                                   // no chain parameter => nothing to re-fetch
	if (provider === PROVIDER_RECORD && text(e.recordId).trim() === '') return '';
	var fp = fingerprintOf(title, artist, dur);
	var rec = {
		fp: fp, title: title, artist: artist, duration: dur,
		provider: provider, mid: mid,
		key: text(e.key), recordId: text(e.recordId),
		quality: text(e.quality),
		/* headers source: built-in kuwo pair, or the record's own header text (read live at re-fetch) */
		headers: provider === PROVIDER_RECORD ? 'record' : 'kw',
		use: nowOf(now)
	};
	var list = readBook();
	var out = [];
	for (var i = 0; i < list.length; i++) {
		if (list[i].fp !== fp) out.push(list[i]);
	}
	out.push(rec);
	var wrote = writeBook(out);
	pushMintToServer(rec);
	return wrote ? fp : '';
}

/** Look a row up by the fingerprint the queue row gives us; touches the LRU stamp. */
function mintLookup(title, artist, duration, now) {
	var fp = fingerprintOf(title, artist, duration);
	return mintLookupFp(fp, now);
}

function mintLookupFp(fp, now) {
	var want = text(fp);
	if (want === '') return null;
	var list = readBook();
	var found = null;
	var touched = [];
	for (var i = 0; i < list.length; i++) {
		if (list[i].fp === want) {
			found = list[i];
			found.use = nowOf(now);
		}
		touched.push(list[i]);
	}
	if (found) writeBook(touched);
	return found;
}

function mintCount() { return readBook().length; }

function mintEntries() { return readBook(); }

function mintForget(fp) {
	var want = text(fp);
	var list = readBook();
	var out = [];
	for (var i = 0; i < list.length; i++) {
		if (list[i].fp !== want) out.push(list[i]);
	}
	writeBook(out);
}

/** Merge entries returned by the server book into the local cache (2.0.0). */
function mintImport(entries) {
	var arr = (entries instanceof Array) ? entries : (entries ? [entries] : []);
	if (arr.length === 0) return 0;
	var list = readBook();
	var changed = 0;
	for (var i = 0; i < arr.length; i++) {
		var e = (arr[i] && typeof arr[i] === 'object') ? arr[i] : null;
		if (!e) continue;
		var fp = text(e.fp);
		if (fp === '') continue;
		var provider = text(e.provider);
		if (provider !== PROVIDER_KUWO && provider !== PROVIDER_RECORD) continue;
		var mid = text(e.mid).trim();
		if (mid === '') continue;
		if (provider === PROVIDER_RECORD && text(e.recordId).trim() === '') continue;
		var rec = {
			fp: fp,
			title: text(e.title),
			artist: text(e.artist),
			duration: secOf(e.duration),
			provider: provider,
			mid: mid,
			key: text(e.key),
			recordId: text(e.recordId),
			quality: text(e.quality),
			headers: provider === PROVIDER_RECORD ? 'record' : 'kw',
			use: nowOf(e.use)
		};
		var out = [];
		for (var j = 0; j < list.length; j++) {
			if (list[j].fp !== fp) out.push(list[j]);
		}
		out.push(rec);
		list = out;
		changed++;
	}
	if (changed > 0) writeBook(list);
	return changed;
}

/* ---------------- per-queue_sid attempt ledger (memory only) ---------------- */

var ledger = {};

/* queue_sid must be a plain non-negative integer written as digits.
 * null / '' / 'x' / -1 / 1.5 are all refused: the server parses the token with
 * atoi and answers "no queue entry with this queue_sid" for garbage, so the
 * frontend must not send garbage in the first place. */
function sidKey(sid) {
	if (sid === null || sid === undefined) return '';
	var s = String(sid).trim();
	if (!/^\d+$/.test(s)) return '';
	return String(Math.floor(Number(s)));
}

function ledgerOf(sid) {
	var k = sidKey(sid);
	if (k === '') return null;
	if (!ledger[k]) ledger[k] = { last: 0, fails: 0 };
	return ledger[k];
}

/**
 * May this sid be re-fetched now? Reasons:
 *   ''        - allowed
 *   'throttle' - the last attempt is younger than THROTTLE_MS
 *   'manual'  - MAX_FAILS consecutive failures => re-add by hand, never auto again
 */
function refetchAllowed(sid, now) {
	var rec = ledgerOf(sid);
	if (!rec) return { allowed: false, why: 'nosid' };
	if (rec.fails >= MAX_FAILS) return { allowed: false, why: 'manual' };
	var t = nowOf(now);
	if (rec.last > 0 && t - rec.last < THROTTLE_MS) return { allowed: false, why: 'throttle' };
	return { allowed: true, why: '' };
}

function markAttempt(sid, now) {
	var rec = ledgerOf(sid);
	if (!rec) return false;
	rec.last = nowOf(now);
	return true;
}

/** One more consecutive failure; returns the new consecutive failure count. */
function markFailure(sid) {
	var rec = ledgerOf(sid);
	if (!rec) return 0;
	rec.fails = rec.fails + 1;
	return rec.fails;
}

function markSuccess(sid) {
	var k = sidKey(sid);
	if (k !== '') delete ledger[k];
	return true;
}

function failCountOf(sid) {
	var rec = ledgerOf(sid);
	return rec ? rec.fails : 0;
}

function manualNeeded(sid) {
	var rec = ledgerOf(sid);
	return !!rec && rec.fails >= MAX_FAILS;
}

/** Test hook: forget every attempt ledger entry. */
function resetLedger() { ledger = {}; }

/**
 * Command string for the WS channel, verbatim shape (src/mpd_client.h:68,
 * parser src/mpd_client.c:715-752): MPD_API_UPDATE_URL,<queue_sid>,<url>
 * The server takes everything after the SECOND comma as the url, so a url
 * containing commas is passed through untouched - no escaping, no quoting.
 * Refuses an empty/sid-less request and anything with a line break (the WS
 * framing is line based, a newline would split the command).
 */
function updateUrlCommand(queueSid, url) {
	var k = sidKey(queueSid);
	var u = text(url);
	if (k === '' || u === '') return '';
	if (u.indexOf('\n') >= 0 || u.indexOf('\r') >= 0) return '';
	return 'MPD_API_UPDATE_URL,' + k + ',' + u;
}

module.exports = {
	MINT_KEY: MINT_KEY,
	MINT_MAX: MINT_MAX,
	THROTTLE_MS: THROTTLE_MS,
	MAX_FAILS: MAX_FAILS,
	PROVIDER_KUWO: PROVIDER_KUWO,
	PROVIDER_RECORD: PROVIDER_RECORD,
	fingerprintOf: fingerprintOf,
	mintWrite: mintWrite,
	mintLookup: mintLookup,
	mintLookupFp: mintLookupFp,
	mintCount: mintCount,
	mintEntries: mintEntries,
	mintForget: mintForget,
	mintImport: mintImport,
	refetchAllowed: refetchAllowed,
	markAttempt: markAttempt,
	markFailure: markFailure,
	markSuccess: markSuccess,
	failCountOf: failCountOf,
	manualNeeded: manualNeeded,
	resetLedger: resetLedger,
	updateUrlCommand: updateUrlCommand
};
