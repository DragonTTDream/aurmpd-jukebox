#!/usr/bin/env node
/*
 * LRC / lxlyric 解析单测（UI-4）—— 零依赖：只 require('./lrc') 与 node 自带的 fs，
 * 用 node 直接跑：
 *     node src/js/jsx/lrc.test.js
 * 末行必须 `LRC-TEST passed=<N> failed=0`（闸门 bin/gate-ui4.sh 逐字判这一行）。
 *
 * 覆盖（spec/ui4.md §四第 3 段列的 12 项 + 本批补充）：
 *   1 多时间戳行拆成两条 / 2 [mm:ss] 与 [mm:ss.xx] 都解析 / 3 非法行忽略且不崩 /
 *   4 元数据行不进歌词序列 / 5 文件级 offset: 参与平移 / 6 findIndex 命中正确行 /
 *   7 偏移 ±0.6 生效 / 8 空文本行不产生高亮 / 9 无时间戳判「无歌词」/
 *   10 tlyric 按时间就近合并 / 11 lxlyric 不可解析 ⇒ 整行模式标志 /
 *   12 解析函数源码不含 localStorage（歌词正文不落盘、不入 localStorage 的源码级断言）/
 *   13~19 逐字可解析的按字推进、无字级戳整行模式、前奏返回 -1、窗口行角色、
 *         时间戳格式化、源码不含网络/文件写入标识。
 */

var fs = require('fs');
var lrc = require('./lrc');

var passed = 0;
var failed = 0;

function step(name, cond, detail) {
	if (cond) {
		passed++;
		console.log('ok ' + name);
	} else {
		failed++;
		console.log('FAIL ' + name + (detail ? ': ' + detail : ''));
	}
}

function near(a, b, eps) { return Math.abs(Number(a) - Number(b)) <= (eps == null ? 1e-6 : eps); }

/* 1. 一行多个时间戳 ⇒ 拆成两条（[00:01.20][00:30.00]文本） */
var multi = lrc.parseLrc('[00:01.20][00:30.00]同一行两个时间戳\n');
step('multi-timestamp-line-splits-two',
	multi.valid === true && multi.lines.length === 2 &&
	near(multi.lines[0].time, 1.2) && near(multi.lines[1].time, 30) &&
	multi.lines[0].text === '同一行两个时间戳' && multi.lines[1].text === '同一行两个时间戳',
	JSON.stringify(multi));

/* 2. [mm:ss] 与 [mm:ss.xx]（也认 mm:ss.xxx 毫秒写法）都能解析 */
var fmt = lrc.parseLrc('[00:05]整秒\n[01:05.25]百分秒\n[02:05.250]毫秒\n[03:05:25]冒号小数\n');
step('time-formats-mmss-and-mmssxx',
	fmt.valid === true && fmt.lines.length === 4 &&
	near(fmt.lines[0].time, 5) && near(fmt.lines[1].time, 65.25) &&
	near(fmt.lines[2].time, 125.25) && near(fmt.lines[3].time, 185.25),
	JSON.stringify(fmt));

/* 3. 非法行被忽略且不崩（空标签/未闭合/秒数越界/纯文本/乱标签） */
var bad = lrc.parseLrc('[00:00.00]好行\n[]空标签\n[00:70.00]秒越界\n[99:00.00好行\n没有任何标签的一行\n[ab:cd]认不出\n[00:01.00]尾行\n');
step('invalid-lines-ignored-no-crash',
	bad.valid === true && bad.lines.length === 2 &&
	near(bad.lines[0].time, 0) && near(bad.lines[1].time, 1),
	JSON.stringify(bad));

/* 4. 元数据行（ti/ar/by/al/re/ve 等）不进歌词序列，只进 meta */
var meta = lrc.parseLrc('[ti:歌名]\n[ar:歌手]\n[by:制作者]\n[al:专辑]\n[re:x]\n[ve:1.0]\n[00:10.00]第一句\n');
step('metadata-lines-not-in-lyric-lines',
	meta.valid === true && meta.lines.length === 1 &&
	meta.meta.ti === '歌名' && meta.meta.ar === '歌手' && meta.meta.by === '制作者' && meta.meta.al === '专辑',
	JSON.stringify(meta));

/* 5. 文件级 [offset:] 参与时间平移（毫秒 → 秒；正偏移=延后，负偏移=提前） */
var off = lrc.parseLrc('[offset:-1500]\n[00:10.00]句一\n[00:20.00]句二\n');
var moved = lrc.shiftLines(off.lines, off.offset);
var off2 = lrc.parseLrc('[offset:+600]\n[00:10.00]句一\n');
step('file-offset-shifts-times',
	near(off.offset, -1.5) && moved.length === 2 &&
	near(moved[0].time, 8.5) && near(moved[1].time, 18.5) &&
	near(off2.offset, 0.6) && near(lrc.shiftLines(off2.lines, off2.offset)[0].time, 10.6),
	JSON.stringify({ offset: off.offset, moved: moved, off2: off2.offset }));

/* 6. findIndex(时间点) 命中正确行（行内任意时刻都归当前行；早于首行 -1） */
var idxLines = lrc.parseLrc('[00:10.00]A\n[00:20.00]B\n[00:30.50]C\n').lines;
step('find-index-hits-correct-line',
	lrc.findIndex(idxLines, 9.99) === -1 &&
	lrc.findIndex(idxLines, 10) === 0 &&
	lrc.findIndex(idxLines, 19.999) === 0 &&
	lrc.findIndex(idxLines, 20) === 1 &&
	lrc.findIndex(idxLines, 29.9) === 1 &&
	lrc.findIndex(idxLines, 31) === 2 &&
	lrc.findIndex(idxLines, 9999) === 2,
	JSON.stringify(idxLines));

/* 7. 校准偏移 ±0.6 生效（正偏移让歌词延后、负偏移让歌词提前） */
var cal = lrc.parseLrc('[01:00.00]句\n').lines; // 60s
var late = lrc.shiftLines(cal, 0.6);
var early = lrc.shiftLines(cal, -0.6);
step('calibration-offset-plus-minus-0.6',
	near(late[0].time, 60.6) && near(early[0].time, 59.4) &&
	lrc.findIndex(late, 60.0) === -1 && lrc.findIndex(late, 60.6) === 0 &&
	lrc.findIndex(early, 59.4) === 0 && lrc.findIndex(early, 59.3) === -1,
	JSON.stringify({ late: late, early: early }));

/* 8. 空文本行不产生高亮（[00:15.00] 后为空文本 ⇒ blank，highlight=false） */
var blanks = lrc.parseLrc('[00:10.00]句一\n[00:15.00]\n[00:20.00]句三\n');
var brow = lrc.currentLines(blanks.lines, lrc.findIndex(blanks.lines, 16), 2);
var bcur = null;
for (var i = 0; i < brow.length; i++) if (brow[i].role === 'current') bcur = brow[i];
step('empty-text-line-no-highlight',
	blanks.valid === true && blanks.lines.length === 3 &&
	bcur != null && bcur.blank === true && bcur.highlight === false && bcur.text === '' &&
	lrc.currentLines(blanks.lines, lrc.findIndex(blanks.lines, 11), 2)[0].highlight === true,
	JSON.stringify(brow));

/* 9. 解析不出任何时间戳 ⇒ 判「无歌词」（降级形态的判据） */
var none = lrc.parseLrc('[ti:歌名]\n[ar:歌手]\n纯文本没有标签\n\n[abc]\n');
step('no-timestamp-judged-as-no-lyric',
	none.valid === false && none.lines.length === 0 && lrc.parseLrc('').valid === false &&
	lrc.parseLrc(null).valid === false && lrc.parseLrc(undefined).valid === false &&
	lrc.findIndex(none.lines, 5) === -1,
	JSON.stringify(none));

/* 10. tlyric 按时间就近合并（取与当前行时间最近的翻译行） */
var tl = lrc.parseLrc('[00:00.00]intro\n[00:09.40]译A\n[00:20.00]译B\n');
var main = lrc.parseLrc('[00:10.00]句一\n[00:19.00]句二\n');
var merged = lrc.pickTranslation(tl.lines, main.lines[0].time);
var merged2 = lrc.pickTranslation(tl.lines, main.lines[1].time);
step('tlyric-nearest-merge',
	merged != null && merged.text === '译A' && near(merged.time, 9.4) && near(merged.delta, 0.6) &&
	merged2 != null && merged2.text === '译B' && near(merged2.delta, 1.0) &&
	lrc.pickTranslation([], 5) === null && lrc.pickTranslation(null, 5) === null,
	JSON.stringify({ a: merged, b: merged2 }));

/* 11. lxlyric 不可解析 ⇒ 返回整行模式标志（ktv=false，调用方必须写明、不许静默） */
var kbad = lrc.parseLxLyric('[00:01.00]没有字级标签\n[00:02.00<00:02.10>坏\n00:03.00>没标签\n');
var kbad2 = lrc.parseLxLyric('');
var knonmono = lrc.parseLxLyric('[00:01.00]<00:02.00>早<00:01.00>晚\n');
step('lxlyric-unparseable-returns-whole-line-flag',
	kbad.ktv === false && kbad.lines.length === 0 &&
	kbad2.ktv === false && nonmonoCheck(knonmono),
	JSON.stringify(kbad));
function nonmonoCheck(k) { return k.ktv === false && k.lines.length === 0; }

/* 12. 解析函数源码不含 localStorage（歌词正文不入 localStorage 的源码级断言） */
var srcText = fs.readFileSync(require.resolve('./lrc'), 'utf8');
step('lrc-source-has-no-localstorage',
	srcText.indexOf('localStorage') < 0,
	'源码里出现了 localStorage');

/* 13. lxlyric 可解析 ⇒ ktv=true，行与字都出来 */
var kov = lrc.parseLxLyric('[00:01.00]<00:01.200>可<00:01.500>能\n[00:05.00]<00:05.100>不<00:05.400>能\n');
step('lxlyric-parseable-ktv-lines',
	kov.ktv === true && kov.lines.length === 2 &&
	kov.lines[0].words.length === 2 && near(kov.lines[0].time, 1) &&
	near(kov.lines[0].words[1].time, 1.5) && kov.lines[0].words[1].text === '能',
	JSON.stringify(kov));

/* 14. 按字推进：已过字实色（on=true）、未到字淡色（on=false） */
var sw = lrc.splitWords(kov.lines[0], 1.35);
var swAll = lrc.splitWords(kov.lines[0], 9);
var swNone = lrc.splitWords(kov.lines[0], 0.5);
step('ktv-word-progress-on-off',
	sw.whole === false && sw.words.length === 2 &&
	sw.words[0].on === true && sw.words[1].on === false &&
	swAll.words[0].on === true && swAll.words[1].on === true &&
	swNone.words[0].on === false && swNone.words[1].on === false,
	JSON.stringify(sw));

/* 15. 当前行没有逐字时间戳 ⇒ 整行模式（whole=true） */
var swWhole = lrc.splitWords(null, 3);
var swWhole2 = lrc.splitWords({ time: 1, words: [] }, 3);
step('ktv-line-without-words-is-whole-mode',
	swWhole.whole === true && swWhole.words.length === 0 && swWhole2.whole === true,
	JSON.stringify({ a: swWhole, b: swWhole2 }));

/* 16. 逐字行平移时字时间一起平移 */
var ksh = lrc.shiftKtv(kov.lines, -0.6);
step('ktv-shift-moves-words-too',
	near(ksh[0].time, 0.4) && near(ksh[0].words[0].time, 0.6) && near(ksh[0].words[1].time, 0.9),
	JSON.stringify(ksh));

/* 17. 窗口行角色：以当前行为中心、上下各 2 行（竖屏 5 行；桌面 CSS 隐藏最外两行） */
var wLines = lrc.parseLrc('[00:10.00]A\n[00:20.00]B\n[00:30.00]C\n[00:40.00]D\n[00:50.00]E\n[01:00.00]F\n');
var w = lrc.currentLines(wLines.lines, lrc.findIndex(wLines.lines, 31), 2);
var roles = w.map(function (r) { return r.role; }).join(',');
var wHead = lrc.currentLines(wLines.lines, 0, 2);
step('window-rows-roles-prev-current-next',
	w.length === 5 && roles === 'prev,prev,current,next,next' &&
	w[2].text === 'C' && w[2].highlight === true &&
	w[0].highlight === false && w[4].highlight === false &&
	wHead.length === 3 && wHead.map(function (r) { return r.role; }).join(',') === 'current,next,next',
	JSON.stringify({ roles: roles, head: wHead.length }));

/* 18. 前奏（时间早于首行）⇒ 窗口里没有高亮行 */
var intro = lrc.currentLines(wLines.lines, -1, 2);
var introHi = intro.filter(function (r) { return r.highlight; }).length;
step('intro-before-first-line-no-highlight',
	introHi === 0 && intro.length === 2 &&
	intro.every(function (r) { return r.role === 'next'; }),
	JSON.stringify(intro));

/* 19. 时间戳格式化 + 解析函数源码不发网络/不写文件 */
step('format-time-and-source-has-no-io',
	lrc.formatTime(65.4) === '01:05' && lrc.formatTime(0) === '00:00' && lrc.formatTime(-3) === '00:00' &&
	srcText.indexOf('XMLHttpRequest') < 0 && srcText.indexOf('fetch(') < 0 &&
	srcText.indexOf('writeFile') < 0 && srcText.indexOf('require(') < 0 &&
	srcText.indexOf('navigator.sendBeacon') < 0,
	'formatTime=' + lrc.formatTime(65.4));

/* ---------- 汇总 ---------- */
console.log('LRC-TEST passed=' + passed + ' failed=' + failed);
if (failed > 0) process.exit(1);
