/*
 * LRC / lx 逐字（KTV）歌词解析与行定位（UI-4）—— clean-room 自写，GPL-2.0。
 *
 * 形状：CommonJS（module.exports 导出），既能被 node 直接 require 跑单测
 * （`node src/js/jsx/lrc.test.js`），也能被 webpack 里的 preact 组件 import
 * （babel 把 import 编译成 require），与 lxhost.js 同一套写法。
 *
 * 红线（spec/ui4.md §一.5 与 §二）：
 *   - 全部是纯函数：输入字符串/数组，输出数组/对象，不持有任何全局状态；
 *   - 不碰浏览器本地存储、不写文件、不发网络 —— 歌词正文只存在于调用方内存里；
 *     lrc.test.js 逐字断言本文件源码不含这三类标识（本地存储 API、XHR、写文件 API），
 *     也不含任何 require 调用。
 *   - 零依赖：不引任何包（连 node 核心模块都不引）。
 *
 * 依据：LRC 逐行语法与 lx 自定义源 `lyric` 返回约定（{lyric, tlyric, rlyric, lxlyric}，
 * 见 spec/g2a.md §一 与 aurial/src/js/jsx/lxhost.js:107-112 的现成校验）。
 * 逐字（KTV）语法取 lx 的增强写法：行级 `[mm:ss.xx]` + 字级 `<mm:ss.xxx>字`。
 *
 * 时间平移约定（本批自定，写进 work/ui1/RESULT-ui4.md）：
 *   偏移值单位是「秒」，**加到每行时间戳上** ⇒ 正偏移让歌词**延后**出现，
 *   负偏移让歌词**提前**出现。文件级 `[offset:±毫秒]` 换算成秒后与校准偏移同向叠加。
 */

/* 行首标签：[ 内容 ]，允许一行连续多个（`[00:01.20][00:30.00]文本`） */
var TAG_RX = /^[ \t]*\[([^\[\]]*)\]/;
/* 时间标签内容：mm:ss 与 mm:ss.xx / mm:ss.xxx（1~4 位小数都按位数换算） */
var TIME_RX = /^([0-9]{1,3}):([0-9]{1,2})(?:[.:]([0-9]{1,4}))?$/;
/* 元数据标签内容：字母键 + 冒号（ti/ar/ai/al/by/re/ve/offset/created-by 之类） */
var META_RX = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/;
/* 逐字时间标签：<mm:ss.xx>（lx 的 KTV 增强语法） */
var LX_TAG_RX = /<([0-9]{1,3}):([0-9]{1,2})(?:[.:]([0-9]{1,4}))?>/g;
/* 行级时间标签（逐字行的开头必须有一个） */
var LX_LINE_RX = /^\[([0-9]{1,3}):([0-9]{1,2})(?:[.:]([0-9]{1,4}))?\]/;

/* ---------------- 小工具 ---------------- */

/** "mm:ss[.xx]" 的三段 → 秒（小数位数决定精度：2 位=百分之秒，3 位=毫秒） */
function secondsOf(min, sec, frac) {
	var m = Number(min);
	var s = Number(sec);
	if (!(m >= 0) || !(s >= 0) || s >= 60 || m >= 100) return null; // 秒数越界判非法
	var base = m * 60 + s;
	if (frac == null || frac === '') return base;
	return base + Number(frac) / Math.pow(10, String(frac).length);
}

function timeFromMatch(match) {
	return secondsOf(match[1], match[2], match[3]);
}

function byTime(a, b) {
	return a.time - b.time;
}

/* ---------------- LRC 逐行解析 ---------------- */

/**
 * 解析一行 LRC：把连续时间标签拆成多条 `{time, text}`（spec §一.2「一行多个时间戳」）。
 * 元数据标签（`[ti:]` 等）只写进 meta，不进歌词序列；`[offset:]` 累加进 state.offset。
 * 非法标签 ⇒ 整行忽略（返回 0，不抛异常）。
 */
function parseLine(raw, out, state) {
	var rest = String(raw == null ? '' : raw);
	var times = [];
	var guard = 0;

	while (guard++ < 64) {
		var m = TAG_RX.exec(rest);
		if (m == null) break;
		var body = String(m[1]).trim();
		rest = rest.substring(m[0].length);

		if (TIME_RX.test(body)) {
			var time = timeFromMatch(TIME_RX.exec(body));
			if (time == null) return 0;          // 时间越界 ⇒ 整行判非法，忽略
			times.push(time);
			continue;
		}
		var mm = META_RX.exec(body);
		if (mm != null) {
			var key = String(mm[1]).toLowerCase();
			var value = String(mm[2] == null ? '' : mm[2]).trim();
			if (key === 'offset') {
				var num = Number(value);
				if (isFinite(num)) state.offset += num; // 文件级 offset 单位是毫秒
			} else {
				state.meta[key] = value;
			}
			continue;
		}
		return 0;                                  // 认不出的标签 ⇒ 整行忽略
	}

	if (times.length === 0) return 0;              // 无时间戳的行不进歌词序列（纯文本/纯元数据行）
	var text = rest.trim();
	for (var i = 0; i < times.length; i++) out.push({ time: times[i], text: text });
	return times.length;
}

/**
 * 解析整段 LRC 文本。
 * 返回 `{valid, lines, offset, meta}`：
 *   valid=false ⇒ 解析不出任何时间戳 ⇒ 调用方判「无歌词」，走降级形态；
 *   lines = [{time, text}] 按时间升序（同一行多个时间戳拆成多条，重复的 (time,text) 去重）；
 *   offset = 文件级 [offset:] 的秒数（毫秒 /1000），未参与 lines，由调用方 shiftLines 平移。
 */
function parseLrc(text) {
	var src = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/\r/g, '\n');
	var rows = src.split('\n');
	var lines = [];
	var state = { offset: 0, meta: {} };

	for (var i = 0; i < rows.length; i++) parseLine(rows[i], lines, state);

	lines.sort(byTime);

	var dedup = [];
	for (var j = 0; j < lines.length; j++) {
		var cur = lines[j];
		if (j > 0 && dedup.length > 0) {
			var last = dedup[dedup.length - 1];
			if (last.time === cur.time && last.text === cur.text) continue; // 同时间同文本 ⇒ 重复标签，去重
		}
		dedup.push(cur);
	}

	return {
		valid: dedup.length > 0,
		lines: dedup,
		offset: state.offset / 1000, // 毫秒 → 秒
		meta: state.meta
	};
}

/* ---------------- 行定位 ---------------- */

/** 升序数组里「最后一个 time <= 给定时间」的下标；给定时间早于首行返回 -1 */
function findIndex(lines, time) {
	if (!(lines instanceof Array) || lines.length === 0) return -1;
	var t = Number(time);
	if (!isFinite(t)) return -1;
	var lo = 0, hi = lines.length - 1, mid;
	if (t < Number(lines[0].time)) return -1;
	while (lo < hi) {
		mid = Math.ceil((lo + hi) / 2);
		if (Number(lines[mid].time) <= t) lo = mid; else hi = mid - 1;
	}
	return lo;
}

/** 把每行时间戳平移 seconds（正=延后，负=提前）；返回新数组，不改入参数组 */
function shiftLines(lines, seconds) {
	var out = [];
	if (!(lines instanceof Array)) return out;
	var delta = Number(seconds);
	if (!isFinite(delta)) delta = 0;
	for (var i = 0; i < lines.length; i++) {
		out.push({ time: Number(lines[i].time) + delta, text: String(lines[i].text == null ? '' : lines[i].text) });
	}
	return out;
}

/** 逐字（KTV）行的平移：行时间与每个字的时间一起平移 */
function shiftKtv(lines, seconds) {
	var out = [];
	if (!(lines instanceof Array)) return out;
	var delta = Number(seconds);
	if (!isFinite(delta)) delta = 0;
	for (var i = 0; i < lines.length; i++) {
		var line = lines[i];
		var words = [];
		var src = (line && line.words instanceof Array) ? line.words : [];
		for (var j = 0; j < src.length; j++) {
			words.push({ time: Number(src[j].time) + delta, text: String(src[j].text == null ? '' : src[j].text) });
		}
		out.push({ time: Number(line ? line.time : 0) + delta, words: words });
	}
	return out;
}

/**
 * 取「以当前行为中心、上下各 side 行」的窗口（竖屏 5 行 = side 2；桌面 CSS 隐藏最外两行 = 3 行）。
 * 每行带 role（prev/current/next）与 blank/highlight：**空文本行不产生高亮**（blank=true, highlight=false）。
 * index<0（前奏）⇒ 窗口里的行全是 next，全部不高亮。
 */
function currentLines(lines, index, side) {
	var rows = [];
	if (!(lines instanceof Array) || lines.length === 0) return rows;
	var s = Number(side);
	if (!isFinite(s) || s < 0) s = 2;
	for (var i = index - s; i <= index + s; i++) {
		if (i < 0 || i >= lines.length) continue;
		var line = lines[i];
		var role = (i === index) ? 'current' : (i < index ? 'prev' : 'next');
		var text = String(line.text == null ? '' : line.text);
		var blank = text.length === 0;
		rows.push({
			index: i,
			time: Number(line.time),
			text: text,
			role: role,
			blank: blank,
			highlight: (role === 'current' && !blank)
		});
	}
	return rows;
}

/* ---------------- 翻译行（tlyric）按时间就近合并 ---------------- */

/** 取与给定时间最近的翻译行；并列时取不晚于该时间的那一条；无翻译行返回 null */
function pickTranslation(tlines, time) {
	if (!(tlines instanceof Array) || tlines.length === 0) return null;
	var t = Number(time);
	if (!isFinite(t)) return null;
	var best = -1, bestDelta = null;
	for (var i = 0; i < tlines.length; i++) {
		var delta = Math.abs(Number(tlines[i].time) - t);
		if (bestDelta === null || delta < bestDelta - 1e-9) { bestDelta = delta; best = i; }
	}
	if (best < 0) return null;
	return {
		index: best,
		time: Number(tlines[best].time),
		text: String(tlines[best].text == null ? '' : tlines[best].text),
		delta: bestDelta
	};
}

/* ---------------- 逐字（KTV）lxlyric 解析 ---------------- */

/**
 * 解析 lx 的逐字增强语法：`[00:01.00]<00:01.200>可<00:01.500>能`。
 * 返回 `{ktv, lines}`：
 *   ktv=true ⇒ 至少一行有可用的逐字时间戳（且行内递增），调用方按字推进；
 *   ktv=false ⇒ **整行模式标志**（上游给的 lxlyric 形状不可解析，调用方必须写明、不许静默）。
 * 判定细节：行首没有 `[mm:ss.xx]` 的行跳过；没有 `<...>` 字级标签的行跳过；
 * 字级时间戳出现非递增 ⇒ 该行判不可解析（跳过，不抛异常）。
 */
function parseLxLyric(text) {
	var src = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/\r/g, '\n');
	var rows = src.split('\n');
	var lines = [];

	for (var i = 0; i < rows.length; i++) {
		var raw = String(rows[i]).trim();
		var head = LX_LINE_RX.exec(raw);
		if (head == null) continue;
		var lineTime = timeFromMatch(head);
		if (lineTime == null) continue;
		var body = raw.substring(head[0].length);

		var marks = [];
		var guard = 0;
		LX_TAG_RX.lastIndex = 0;
		var m;
		while (guard++ < 4096 && (m = LX_TAG_RX.exec(body)) != null) {
			var wt = timeFromMatch(m);
			if (wt == null) break; // 字级时间越界 ⇒ 该行判不可解析
			marks.push({ time: wt, at: m.index, end: m.index + m[0].length });
		}
		if (marks.length === 0) continue;

		var words = [];
		var ok = true;
		for (var j = 0; j < marks.length; j++) {
			if (j > 0 && marks[j].time < marks[j - 1].time) { ok = false; break; } // 非递增 ⇒ 不可解析
			var sliceTo = (j + 1 < marks.length) ? marks[j + 1].at : body.length;
			var word = body.substring(marks[j].end, sliceTo);
			words.push({ time: marks[j].time, text: word });
		}
		if (!ok || words.length === 0) continue;
		lines.push({ time: lineTime, words: words });
	}
	LX_TAG_RX.lastIndex = 0;

	lines.sort(byTime);
	return { ktv: lines.length > 0, lines: lines };
}

/**
 * 当前行按字推进的取词结果：`{whole, words}`。
 * whole=true ⇒ 整行模式（该行没有逐字时间戳，整行一起高亮）；
 * 否则 words = [{text, on}]：已过字 on=true（实色），未到字 on=false（淡色）。
 */
function splitWords(ktvLine, time) {
	if (!ktvLine || !(ktvLine.words instanceof Array) || ktvLine.words.length === 0) {
		return { whole: true, words: [] };
	}
	var t = Number(time);
	if (!isFinite(t)) t = 0;
	var words = [];
	for (var i = 0; i < ktvLine.words.length; i++) {
		words.push({ text: String(ktvLine.words[i].text == null ? '' : ktvLine.words[i].text), on: Number(ktvLine.words[i].time) <= t });
	}
	return { whole: false, words: words };
}

/* ---------------- 显示辅助 ---------------- */

function pad2(n) { return (n < 10 ? '0' : '') + String(n); }

/** 秒 → "mm:ss"（显示时间戳开关用；负数按 0 处理，超过 99 分取模） */
function formatTime(seconds) {
	var v = Number(seconds);
	if (!isFinite(v) || v < 0) v = 0;
	var total = Math.floor(v);
	var m = Math.floor(total / 60) % 100;
	var s = total % 60;
	return pad2(m) + ':' + pad2(s);
}

module.exports = {
	parseLrc: parseLrc,
	parseLine: parseLine,
	findIndex: findIndex,
	shiftLines: shiftLines,
	shiftKtv: shiftKtv,
	currentLines: currentLines,
	pickTranslation: pickTranslation,
	parseLxLyric: parseLxLyric,
	splitWords: splitWords,
	formatTime: formatTime
};
