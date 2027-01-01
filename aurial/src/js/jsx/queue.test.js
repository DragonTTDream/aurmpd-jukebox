#!/usr/bin/env node
/*
 * S3b unit tests (2027-01-02): queue chain expiry -> mint book -> auto re-fetch.
 *     node src/js/jsx/queue.test.js
 * Last line must be `QUEUE-TEST passed=<N> failed=0`; exit 1 when failed > 0.
 *
 * What is covered (spec S3b, three deliverables):
 *   1  mint book write + fingerprint match (title + artist + duration)
 *   2  fixed localStorage key 'aurmpd.mintBook' + cap 200 + LRU eviction
 *   3  least-recently-used entry is the one evicted (lookup touches the stamp)
 *   4  local files / mid-less / record-without-recordId entries are refused
 *   5  throttle: one attempt per queue_sid per 60 s (59 s refused, 60 s allowed)
 *   6  three consecutive failures retire the sid ('manual'), success resets
 *   7  MPD_API_UPDATE_URL command string is verbatim, commas inside the url survive
 *   8  bad inputs produce no command (no sid / empty url / line break)
 *   9  queue.js wires mintBook + sendCommand + the ack type
 *  10  wsProtocol.js carries the command name and the ack type verbatim
 *  11  three row markers (A stale / B refetching / C failed+manual) are rendered
 *      with their attributes, and every marker class exists in the CSS
 *  12  every stale.* i18n key exists in BOTH dictionaries and is used by queue.js
 *  13  no new fetch() call site anywhere (sources.js 4 / queue.js 1 / mintBook.js 0)
 *      and sources.js localStorage sites stay 7
 *  14  sources.js writes the book at the online add-to-queue points and its
 *      refetch handler uses only the existing request functions
 *
 * Zero dependencies: node core fs/path only. localStorage is a memory stub
 * (mintBook.js reaches it through a typeof guard, so plain node works).
 */

var fs = require('fs');
var path = require('path');

var JSX_DIR = __dirname;
var SRC_JS = path.resolve(JSX_DIR, '..');

var MINT = require(path.join(JSX_DIR, 'mintBook.js'));
var QUEUE_SRC = fs.readFileSync(path.join(JSX_DIR, 'queue.js'), 'utf8');
var SOURCES_SRC = fs.readFileSync(path.join(JSX_DIR, 'sources.js'), 'utf8');
var WS_SRC = fs.readFileSync(path.join(SRC_JS, 'wsProtocol.js'), 'utf8');
var CSS_SRC = fs.readFileSync(path.resolve(SRC_JS, '..', 'css', 'default.css'), 'utf8');
var I18N_SRC = fs.readFileSync(path.join(SRC_JS, 'i18n.js'), 'utf8');

var passed = 0;
var failed = 0;

function step(name, cond, detail) {
	if (cond) {
		passed++;
		console.log('ok ' + name);
		return true;
	}
	failed++;
	console.log('FAIL ' + name + (detail ? ': ' + detail : ''));
	return false;
}

function makeStorage() {
	var mem = {};
	return {
		getItem: function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null; },
		setItem: function (k, v) { mem[k] = String(v); },
		removeItem: function (k) { delete mem[k]; },
		clear: function () { mem = {}; }
	};
}
global.localStorage = makeStorage();

var T0 = 1767225600000;   /* fixed clock: every timestamp is injected, nothing depends on Date.now() */

/* ---------- 1) write + fingerprint match ---------- */
var fpA = MINT.fingerprintOf('  Cold Day  ', 'Jay', 245.9);
step('fingerprint-is-title-artist-seconds',
	fpA === 'Cold Day\tJay\t245', 'fp=' + JSON.stringify(fpA));

var wroteA = MINT.mintWrite({
	title: 'Cold Day', artist: 'Jay', duration: 245,
	provider: 'kuwo', mid: '19534406', key: 'kuwo'
}, T0);
var hit = MINT.mintLookup('Cold Day', 'Jay', '245.4', T0 + 1000);
step('mint-write-then-lookup-by-title-artist-duration',
	wroteA === fpA && !!hit && hit.provider === 'kuwo' && hit.mid === '19534406' && hit.key === 'kuwo',
	'wrote=' + JSON.stringify(wroteA) + ' hit=' + JSON.stringify(hit));

var wroteB = MINT.mintWrite({
	title: 'Cold Day', artist: 'Jay', duration: 245,
	provider: 'record', mid: 'abc123', key: 'kg', recordId: 'rec-1', quality: '128k'
}, T0 + 10);
var hitB = MINT.mintLookupFp(wroteB, T0 + 20);
step('mint-write-record-provider-keeps-record-key-quality',
	wroteB === fpA && !!hitB && hitB.provider === 'record' && hitB.recordId === 'rec-1' &&
	hitB.key === 'kg' && hitB.quality === '128k' && hitB.headers === 'record',
	'hit=' + JSON.stringify(hitB));

/* ---------- 2) key + cap + eviction ---------- */
step('storage-key-and-cap-are-fixed-200',
	MINT.MINT_KEY === 'aurmpd.mintBook' && MINT.MINT_MAX === 200 &&
	MINT.THROTTLE_MS === 60000 && MINT.MAX_FAILS === 3,
	'key=' + MINT.MINT_KEY + ' max=' + MINT.MINT_MAX + ' throttle=' + MINT.THROTTLE_MS + ' fails=' + MINT.MAX_FAILS);

var storedRaw = global.localStorage.getItem('aurmpd.mintBook');
step('book-persisted-under-fixed-key',
	typeof storedRaw === 'string' && storedRaw.indexOf('"fp"') >= 0,
	'raw=' + String(storedRaw).substring(0, 40));

global.localStorage.clear();
var oldestFp = '';
for (var i = 0; i < 205; i++) {
	var w = MINT.mintWrite({
		title: 'T' + i, artist: 'A' + i, duration: 100 + i,
		provider: 'kuwo', mid: String(1000 + i), key: 'kuwo'
	}, T0 + i);
	if (i === 0) oldestFp = w;
}
var lastFp = MINT.fingerprintOf('T204', 'A204', 304);
var afterCap = MINT.mintCount();
step('cap-200-oldest-by-use-evicted',
	afterCap === 200 && MINT.mintLookupFp(oldestFp, T0) === null && MINT.mintLookupFp(lastFp, T0) !== null,
	'count=' + afterCap + ' oldestGone=' + (MINT.mintLookupFp(oldestFp, T0) === null));

/* ---------- 3) LRU: a lookup touches the stamp, so it outlives a never-used row ---------- */
global.localStorage.clear();
var fpKeep = MINT.mintWrite({title: 'Keep', artist: 'K', duration: 10, provider: 'kuwo', mid: '1', key: 'kuwo'}, T0 + 1);
var fpEvict = MINT.mintWrite({title: 'Evict', artist: 'E', duration: 11, provider: 'kuwo', mid: '2', key: 'kuwo'}, T0 + 2);
for (var j = 3; j <= 200; j++) {
	MINT.mintWrite({title: 'F' + j, artist: 'A', duration: 100 + j, provider: 'kuwo', mid: String(j), key: 'kuwo'}, T0 + j);
}
MINT.mintLookup('Keep', 'K', 10, T0 + 5000);
MINT.mintWrite({title: 'Newcomer', artist: 'N', duration: 999, provider: 'kuwo', mid: '999', key: 'kuwo'}, T0 + 5001);
step('lru-evicts-least-recently-used-row',
	MINT.mintCount() === 200 && MINT.mintLookupFp(fpKeep, T0) !== null && MINT.mintLookupFp(fpEvict, T0) === null,
	'count=' + MINT.mintCount() + ' keep=' + (MINT.mintLookupFp(fpKeep, T0) !== null) +
	' evict=' + (MINT.mintLookupFp(fpEvict, T0) !== null));

/* ---------- 4) refusals: local / no mid / record without recordId ---------- */
global.localStorage.clear();
var n0 = MINT.mintCount();
var refLocal = MINT.mintWrite({title: 'x', artist: 'y', duration: 10, provider: 'local', mid: '5', key: 'local'}, T0);
var refNoMid = MINT.mintWrite({title: 'x', artist: 'y', duration: 10, provider: 'kuwo', mid: '', key: 'kuwo'}, T0);
var refNoRec = MINT.mintWrite({title: 'x', artist: 'y', duration: 10, provider: 'record', mid: 'm', key: 'kg', recordId: ''}, T0);
var refNoNames = MINT.mintWrite({title: '', artist: '', duration: 10, provider: 'kuwo', mid: '5', key: 'kuwo'}, T0);
step('local-files-and-midless-entries-are-not-recorded',
	refLocal === '' && refNoMid === '' && refNoRec === '' && refNoNames === '' && MINT.mintCount() === n0,
	'ret=' + [refLocal, refNoMid, refNoRec, refNoNames].join('|') + ' count=' + MINT.mintCount());

/* ---------- 5) 60 s throttle per queue_sid ---------- */
MINT.resetLedger();
var g0 = MINT.refetchAllowed(11, T0);
MINT.markAttempt(11, T0);
var g1 = MINT.refetchAllowed(11, T0 + 59000);
var g2 = MINT.refetchAllowed(11, T0 + 60000);
var gOther = MINT.refetchAllowed(12, T0 + 1000);
step('throttle-one-attempt-per-sid-per-60s',
	g0.allowed === true && g1.allowed === false && g1.why === 'throttle' &&
	g2.allowed === true && gOther.allowed === true,
	'g0=' + JSON.stringify(g0) + ' g1=' + JSON.stringify(g1) + ' g2=' + JSON.stringify(g2) + ' other=' + JSON.stringify(gOther));

/* ---------- 6) three consecutive failures retire the sid ---------- */
MINT.resetLedger();
var fails = [MINT.markFailure(21), MINT.markFailure(21), MINT.markFailure(21)];
var gRetired = MINT.refetchAllowed(21, T0 + 10 * 60000);
var retiredFlag = MINT.manualNeeded(21);
MINT.markSuccess(21);
var gAfterOk = MINT.refetchAllowed(21, T0 + 11 * 60000);
step('three-consecutive-failures-stop-automation',
	fails.join(',') === '1,2,3' && retiredFlag === true &&
	gRetired.allowed === false && gRetired.why === 'manual' && gAfterOk.allowed === true,
	'fails=' + fails.join(',') + ' manual=' + retiredFlag + ' g=' + JSON.stringify(gRetired) + ' after=' + JSON.stringify(gAfterOk));

var gNoSid = MINT.refetchAllowed(-1, T0);
step('refetch-refuses-a-missing-sid',
	gNoSid.allowed === false && gNoSid.why === 'nosid', 'g=' + JSON.stringify(gNoSid));

/* ---------- 7) command string, verbatim, commas inside the url ---------- */
var plain = MINT.updateUrlCommand(7, '/api/proxy?u=https%3A%2F%2Fx.test%2Fa.mp3&h=UmVmZXJlcg==');
var withComma = MINT.updateUrlCommand(7, '/api/proxy?u=https%3A%2F%2Fkw.test%2Fsong.mp3,quality=128&h=abc,def');
var afterSecondComma = withComma.split(',').slice(2).join(',');
step('update-url-command-shape-verbatim',
	plain === 'MPD_API_UPDATE_URL,7,/api/proxy?u=https%3A%2F%2Fx.test%2Fa.mp3&h=UmVmZXJlcg==',
	'got=' + plain);
step('update-url-command-keeps-commas-in-url-after-second-comma',
	withComma === 'MPD_API_UPDATE_URL,7,/api/proxy?u=https%3A%2F%2Fkw.test%2Fsong.mp3,quality=128&h=abc,def' &&
	afterSecondComma === '/api/proxy?u=https%3A%2F%2Fkw.test%2Fsong.mp3,quality=128&h=abc,def' &&
	(withComma.match(/,/g) || []).length === 4,
	'got=' + withComma + ' tail=' + afterSecondComma);

/* ---------- 8) bad inputs produce no command ---------- */
var bad = [
	MINT.updateUrlCommand(null, '/a'),
	MINT.updateUrlCommand(-1, '/a'),
	MINT.updateUrlCommand('x', '/a'),
	MINT.updateUrlCommand(7, ''),
	MINT.updateUrlCommand(7, '/a\nMPD_API_SET_STOP'),
	MINT.updateUrlCommand(7, '/a\r\n')
].join('|');
step('update-url-command-refuses-bad-inputs', bad === '|||||', 'rets=' + bad);

/* ---------- 9) queue.js wiring ---------- */
step('queue-imports-mintbook-sendcommand-and-acks',
	/import \{[^}]*updateUrlCommand[^}]*\} from '\.\/mintBook'/.test(QUEUE_SRC) &&
	/import \{sendCommand\} from '\.\.\/mpdws'/.test(QUEUE_SRC) &&
	/import \{EVENTS\} from '\.\.\/wsProtocol\.js'/.test(QUEUE_SRC) &&
	/sendCommand\(cmd\)/.test(QUEUE_SRC) &&
	/mintRefetch/.test(QUEUE_SRC) &&
	/EVENTS\.UPDATE_URL/.test(QUEUE_SRC),
	'wiring missing');

step('queue-detects-stale-at-the-queue-data-entry-point',
	/this\.scanStale\(list\)/.test(QUEUE_SRC) &&
	/Number\(track\.stale\) === 1/.test(QUEUE_SRC) &&
	/track\.queue_sid == null/.test(QUEUE_SRC) &&
	/mintLookup\(track\.title, track\.artist, track\.duration\)/.test(QUEUE_SRC),
	'stale detection missing');

/* ---------- 10) wsProtocol vocabulary ---------- */
step('ws-protocol-carries-command-and-ack-names',
	/MPD_API_UPDATE_URL: 'MPD_API_UPDATE_URL'/.test(WS_SRC) &&
	/UPDATE_URL: 'update_url'/.test(WS_SRC),
	'names missing');

/* ---------- 11) three row markers + CSS ---------- */
var markerClassRx = /className=\{'ui6-q-stale ui6-q-stale-' \+ staleMark\}/;
var markerStates = ['stale', 'refetching', 'failed', 'manual'];
var markerCssMissing = markerStates.filter(function (s) {
	return CSS_SRC.indexOf('.ui6-q-stale-' + s) < 0;
});
step('stale-markers-render-with-state-attribute',
	/data-stale-state=\{staleMark\}/.test(QUEUE_SRC) &&
	/data-stale=\{Number\(track\.stale\) \|\| 0\}/.test(QUEUE_SRC) &&
	markerClassRx.test(QUEUE_SRC) &&
	/staleBadgeLabel/.test(QUEUE_SRC),
	'badge markup missing');
step('marker-badge-keys-cover-a-b-c-states',
	markerStates.every(function (s) { return QUEUE_SRC.indexOf(s + ": 'stale.badge") >= 0; }) &&
	/var STALE_BADGE_KEY = \{/.test(QUEUE_SRC),
	'states=' + markerStates.join(','));step('marker-css-classes-exist-no-images',
	markerCssMissing.length === 0 && /\.ui6-q-stale \{/.test(CSS_SRC) &&
	CSS_SRC.indexOf('ui6-q-stale') >= 0 && !/\.ui6-q-stale[^{]*\{[^}]*url\(/.test(CSS_SRC),
	'missing=' + markerCssMissing.join(',') + ' base=' + /\.ui6-q-stale \{/.test(CSS_SRC));
step('stale-note-line-rendered-in-queue-card',
	/className="ui6-q-stale-note" data-stale-note="1"/.test(QUEUE_SRC) &&
	/\.ui6-q-stale-note \{/.test(CSS_SRC),
	'note line missing');

/* ---------- 12) i18n keys: both dictionaries, and used ---------- */
function blockOf(name) {
	var a = I18N_SRC.indexOf('const ' + name + ' = {');
	if (a < 0) return null;
	var b = I18N_SRC.indexOf('\n};', a);
	return b < 0 ? null : I18N_SRC.slice(a, b);
}
function keysOf(text) {
	var out = {};
	if (!text) return out;
	var re = /^\s*'([^']+)'\s*:/gm;
	var mm;
	while ((mm = re.exec(text))) out[mm[1]] = 1;
	return out;
}
var enKeys = keysOf(blockOf('en'));
var zhKeys = keysOf(blockOf('zhCN'));
var staleKeysEn = Object.keys(enKeys).filter(function (k) { return k.indexOf('stale.') === 0; });
var staleKeysZh = Object.keys(zhKeys).filter(function (k) { return k.indexOf('stale.') === 0; });
var enOnly = staleKeysEn.filter(function (k) { return staleKeysZh.indexOf(k) < 0; });
var zhOnly = staleKeysZh.filter(function (k) { return staleKeysEn.indexOf(k) < 0; });
var required = ['stale.badgeStale', 'stale.badgeRefreshing', 'stale.badgeFailed', 'stale.badgeManual',
	'stale.refetchOk', 'stale.refetchFailed', 'stale.noMint', 'stale.refetchNote'];
var missingRequired = required.filter(function (k) { return !enKeys[k] || !zhKeys[k]; });
var unused = required.filter(function (k) {
	/* badge keys are used through the STALE_BADGE_KEY map, the rest must be quoted literals */
	if (k.indexOf('stale.badge') === 0) return false;
	return QUEUE_SRC.indexOf("'" + k + "'") < 0;
});
step('stale-i18n-keys-paired-en-zh',
	staleKeysEn.length === staleKeysZh.length && staleKeysEn.length >= required.length &&
	enOnly.length === 0 && zhOnly.length === 0 && missingRequired.length === 0,
	'en=' + staleKeysEn.length + ' zh=' + staleKeysZh.length + ' enOnly=' + enOnly.join(',') +
	' zhOnly=' + zhOnly.join(',') + ' missing=' + missingRequired.join(','));
step('stale-i18n-keys-are-used-by-queue-js',
	unused.length === 0 && /t\('stale\.refetchOk'/.test(QUEUE_SRC) && /t\('stale\.refetchFailed'/.test(QUEUE_SRC) &&
	/t\('stale\.noMint'/.test(QUEUE_SRC) && /STALE_BADGE_KEY/.test(QUEUE_SRC),
	'unused=' + unused.join(','));

/* ---------- 13) fetch call-site census (no new fetch) ---------- */
var fetchIn = {
	sources: (SOURCES_SRC.match(/fetch\(/g) || []).length,
	queue: (QUEUE_SRC.match(/fetch\(/g) || []).length,
	mint: (fs.readFileSync(path.join(JSX_DIR, 'mintBook.js'), 'utf8').match(/fetch\(/g) || []).length
};
var storageInSources = (SOURCES_SRC.match(/(localStorage|sessionStorage)\.(getItem|setItem|removeItem|clear)/g) || []).length;
var storageInMint = (fs.readFileSync(path.join(JSX_DIR, 'mintBook.js'), 'utf8').match(/(localStorage|sessionStorage)\.(getItem|setItem|removeItem|clear)/g) || []).length;
/* 2.0.0 server-side mint book: +1 fetch in queue.js (GET /api/mint-book?fp=)
   and +1 in mintBook.js (POST /api/mint-book after enqueue); sources stays 4. */
step('fetch-call-sites-sources4-queue2-mint1',
	fetchIn.sources === 4 && fetchIn.queue === 2 && fetchIn.mint === 1,
	'sources=' + fetchIn.sources + ' queue=' + fetchIn.queue + ' mint=' + fetchIn.mint);
step('sources-localstorage-sites-stay-7-and-mint-owns-its-storage',
	storageInSources === 7 && storageInMint === 1,
	'sources=' + storageInSources + ' mint=' + storageInMint);

/* ---------- 14) bookkeeping points + refetch uses existing request functions ---------- */
var mintWrites = (SOURCES_SRC.match(/mintWrite\(\{/g) || []).length;
step('sources-writes-the-book-at-the-online-add-points',
	mintWrites >= 4 &&
	/PROVIDER_KUWO, mid: String\(item\.rid\)/.test(SOURCES_SRC) &&
	/PROVIDER_RECORD, mid: String\(item\.uid \|\| item\.musicrid \|\| ''\)/.test(SOURCES_SRC),
	'writes=' + mintWrites);

var refetchStart = SOURCES_SRC.indexOf('\trefetchMintedUrl(payload) {');
var refetchEnd = SOURCES_SRC.indexOf('postAddPlay(tracks) {');
var refetchBody = (refetchStart >= 0 && refetchEnd > refetchStart) ? SOURCES_SRC.slice(refetchStart, refetchEnd) : '';
step('refetch-uses-only-existing-request-functions',
	refetchBody.length > 200 &&
	/this\.kuwoFetchJson\(playUrlTargetUrl\(mid\)\)/.test(refetchBody) &&
	/parsePlayUrlResponse\(json\)/.test(refetchBody) &&
	/relayTargetUrl\(link\.url, KUWO_HOMEPAGE, kuwoHeadersJson\(\)\)/.test(refetchBody) &&
	/this\.hostRequest\(record, 'musicUrl', key/.test(refetchBody) &&
	/relayTargetUrl\(target, record\.homepage, record\.headersJson\)/.test(refetchBody) &&
	(fetchIn.sources === 4),
	'bodyLen=' + refetchBody.length);

step('refetch-runs-only-in-the-always-mounted-results-instance',
	/section === 'results'[\s\S]{0,400}event\.event === 'mintRefetch'/.test(SOURCES_SRC) &&
	/this\.refetchMintedUrl\(event\.data\)/.test(SOURCES_SRC) &&
	/this\.refetchMintedUrl = this\.refetchMintedUrl\.bind\(this\);/.test(SOURCES_SRC),
	'handler wiring missing');

step('refetch-replies-through-mintRefetchResult-only',
	(SOURCES_SRC.match(/event: 'mintRefetchResult'/g) || []).length === 1 &&
	(fetchIn.sources === 4) &&
	(refetchBody.indexOf('fetch(') < 0) &&
	/event: 'mintRefetch'/.test(QUEUE_SRC),
	'replySites=' + (SOURCES_SRC.match(/event: 'mintRefetchResult'/g) || []).length + ' bodyFetch=' + refetchBody.indexOf('fetch('));

/* ---------- 15) 2.0.0 server-side mint book ---------- */
var MINT_SRC = fs.readFileSync(path.join(JSX_DIR, 'mintBook.js'), 'utf8');
step('mint-write-mirrors-record-to-server-book',
	/pushMintToServer\(rec\)/.test(MINT_SRC) &&
	/\/api\/mint-book/.test(MINT_SRC) &&
	/MINT_BOOK: '\/api\/mint-book'/.test(fs.readFileSync(path.join(SRC_JS, 'api.js'), 'utf8')),
	'push or path missing');
step('queue-looks-up-server-book-before-giving-up',
	/mintImport\(\[entry\]\)/.test(QUEUE_SRC) &&
	/API\.MINT_BOOK \+ '\?fp=' \+ encodeURIComponent\(fp\)/.test(QUEUE_SRC) &&
	/lookupServerMint\(track, sid, name\)/.test(QUEUE_SRC),
	'server lookup wiring missing');
var serverFp = 'Server Song\tServer Artist\t123';
var imported = MINT.mintImport([{
	fp: serverFp, title: 'Server Song', artist: 'Server Artist', duration: 123,
	provider: 'kuwo', mid: '999999', key: 'kuwo', recordId: '', quality: '', headers: 'kw', use: T0 + 50
}]);
var importedHit = MINT.mintLookup('Server Song', 'Server Artist', 123, T0 + 60);
step('mint-import-merges-server-entry-and-lookup-finds-it',
	imported === 1 && !!importedHit && importedHit.mid === '999999' && importedHit.provider === 'kuwo',
	'imported=' + imported + ' hit=' + JSON.stringify(importedHit));
var refused = MINT.mintImport([
	{fp: 'bad\t1', provider: 'local', mid: '1'},
	{fp: 'bad\t2', provider: 'record', mid: 'x', recordId: ''}
]);
step('mint-import-refuses-local-and-record-without-id', refused === 0, 'imported=' + refused);

/* ---------- summary ---------- */
console.log('QUEUE-TEST passed=' + passed + ' failed=' + failed);
if (failed > 0) process.exit(1);
