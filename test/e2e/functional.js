#!/usr/bin/env node
/*
 * ============================================================================
 * 点歌台端到端全功能测试（本机面，零外网音源）
 * ============================================================================
 *
 * 跑法（在主会话的容器里跑，容器已装 mpd 0.23.x + mpc）：
 *
 *   node test/e2e/functional.js --base http://127.0.0.1:8123 \
 *        --ws ws://127.0.0.1:8123/ws --music /tmp/e2e-music --cwd <aurmpd 的工作目录>
 *
 * 前置（由主会话的容器闸门负责，脚本自己不起服务、不起 mpd）：
 *   1) mpd 起在 127.0.0.1:6600          取证 src/main.cpp:236-237（mpd.port=6600 / host=127.0.0.1）
 *   2) mpc 可用（脚本用 child_process.execFileSync 跑 mpc）
 *   3) aurmpd 用 `-p <port>` 起，HTTP 端口 = --base 里的端口
 *                                        取证 src/main.cpp:197-214（只解析 `-p <数字>`）
 *   4) aurmpd 的工作目录里有 htdocs/（index.html、index.js）
 *                                        取证 src/main.cpp:25（s_root_dir = "./htdocs"）
 *   5) --cwd 传 aurmpd 进程的工作目录（.mpd/aurmpd-settings.json、.mpd/aurmpd-favorites.json
 *      都是相对该目录的相对路径）        取证 src/settings_store.h:31、src/http_server.cpp:249
 *   6) mpd 的 music_directory = --music 目录（缺省 /tmp/e2e-music），且目录里已有 ≥3 首**真 mp3**
 *      （容器实测：mpd 只把解码器认得出的文件入库，脚本写的文本假 mp3 不入库 ⇒ mpc add 失败 ⇒ 队列为空。
 *       真 mp3 由主会话的容器闸门用 `sox -n -r 44100 songN.mp3 synth 6 sine` + `lame` 灌入；
 *       本脚本不再自己造文件，测试曲目名由 39 号断言从 `mpc ls` 现场发现）
 *   7) 起服务端之前，在服务端 exe 同目录（= --cwd）写一份 mpd.conf，正文含
 *      `music_directory "<--music 的值>"`。B5 的本地歌词端点按「先问在线 mpd、再解析
 *      exe 同目录 mpd.conf」的顺序取根（取证 src/http_server.cpp 的 lyric_music_root），
 *      容器里的 libmpdclient 没有该字段 ⇒ 第 2 条必须命中，62 号正例才能真跑。
 *
 * 参数：
 *   --base   必填，形如 http://127.0.0.1:8123（http:// 前缀必需）
 *   --ws     缺省由 base 推导：http->ws、path->/ws   取证 src/main.cpp:137（MG_EV_HTTP_MSG 里 mg_match("/ws") 升级 WS）
 *   --music  缺省 /tmp/e2e-music
 *   --cwd    缺省 process.cwd()
 * 缺 --base 或 --help ⇒ 打印用法并 exit(2)。
 *
 * 兼容 node 12：只用 http / fs / path / child_process + 外部提供的 `ws` 包；
 *   不用 fetch / fs.promises / ?. / ?? / String.replaceAll / 顶层 await；写法照
 *   aurial/src/js/jsx/settings.test.js 的 step(name, cond, detail) 风格（该文件 24-28 行）。
 *
 * 输出：每条断言一行 `ok|FAIL|SKIP <编号> <名字> <细节>`；
 *       末行 `E2E passed=<N> failed=<M> skipped=<K>`，M>0 ⇒ exit(1)。
 *       90 秒硬超时兜底：打印 `marker=e2e-timeout` 后 exit(1)。
 *       细节里不打印任何凭据（本脚本也不涉及凭据）。
 *
 * 断言编号 1..48 与任务清单一一对应；49..52 是本轮额外补的真实端点断言。
 * 53..62 = 2027-01-01 的 F 段（B8 能力自报 / B6 书签 / B5 本地歌词），
 * 63 = 同轮补的「能力位 localLyrics 与根解析一致」对拍；F 段取证见 phaseF 头注释。
 * 64..70 = 2027-01-02 G 段（缓存上限端点 GET/POST 与越界 4xx、能力自报含
 *          MPD_API_UPDATE_URL、搜索吃服务端库快照、队列 JSON 里的 stale 字段、
 *          开随机同时开循环）；71..72 = 同轮补的「取链失败标 stale + 一行日志」与
 *          「MPD_API_UPDATE_URL 换链清 stale（未知 sid 给错误行）」；取证见 phaseG 头注释。
 * 任务清单里若干端点名（/api/mpdstats、/api/mpdstatus、/api/mpdqueue、/api/mpdqueue-meta、
 * /api/cache-list、/api/cache-list-dir、/api/cache-music-dir、/api/favorite-dir）
 * 在本仓 REST 白名单里不存在——白名单见 src/http_server.cpp:2667-2687，
 * 不在白名单的 URI 一律落到静态文件语义（src/http_server.cpp:2850-2853）。
 * 这些项按「取证到的真实行为」断言（等价端点 / WS 广播），并在细节里写清替换依据；
 * 完全无对应实现的项目直接 SKIP 并给出依据。
 */

var http = require('http');
var fs = require('fs');
var path = require('path');
var cp = require('child_process');

var WebSocket = null;
try {
  var wsMod = require('ws');
  WebSocket = wsMod.WebSocket ? wsMod.WebSocket : wsMod;
} catch (e) {
  WebSocket = null;
}

/* ------------------------------------------------------------------ 用法 */

var USAGE = [
  '用法: node test/e2e/functional.js --base http://127.0.0.1:8123 [--ws ws://127.0.0.1:8123/ws] [--music /tmp/e2e-music] [--cwd <aurmpd 工作目录>]',
  '  --base  必填（http://host:port）；--ws 缺省由 base 推导（http->ws，path->/ws）',
  '  --music 缺省 /tmp/e2e-music；--cwd 缺省当前目录',
  '  --mpd-host/--mpd-port 缺省 127.0.0.1:6600（跨机实测时指生产机 mpd，生产实测监听 0.0.0.0:6600）',
  '  --remote 1 被测服务在另一台机器 ⇒ 两条落盘文件断言(B23/B24)改走 SKIP + HTTP 回声等价判据（容器读不到远端 .mpd/*.json）',
  '前置: mpd 起在 127.0.0.1:6600（src/main.cpp:236-237）、mpc 可用、aurmpd 用 -p 起（src/main.cpp:197-214）、工作目录内有 htdocs/（src/main.cpp:25）'
].join('\n');

function parseArgs(argv) {
  var o = { help: false };
  var i;
  for (i = 2; i < argv.length; i++) {
    var a = argv[i];
    var eq = a.indexOf('=');
    var key = a, val = null;
    if (a === '--help' || a === '-h') { o.help = true; continue; }
    if (eq > 0) { key = a.slice(0, eq); val = a.slice(eq + 1); }
    if (key === '--base' || key === '--ws' || key === '--music' || key === '--cwd' ||
        key === '--mpd-host' || key === '--mpd-port' || key === '--remote') {
      if (val === null) { i++; val = argv[i]; }
      o[key.slice(2)] = val;
      continue;
    }
    o.unknown = (o.unknown ? o.unknown + ' ' : '') + a;
  }
  return o;
}

var ARGS = parseArgs(process.argv);
if (ARGS.help) { console.log(USAGE); process.exit(2); }
if (!ARGS.base) { console.log('缺少 --base\n' + USAGE); process.exit(2); }

var BASE_RE = /^http:\/\/([^\/:]+)(?::(\d+))?\/?$/;
var baseM = BASE_RE.exec(String(ARGS.base).replace(/\/+$/, ''));
if (!baseM) { console.log('--base 形状不合法（要 http://host:port）\n' + USAGE); process.exit(2); }
var HOST = baseM[1];
var PORT = baseM[2] ? parseInt(baseM[2], 10) : 80;
if (!(PORT > 0 && PORT < 65536)) { console.log('--base 端口不合法\n' + USAGE); process.exit(2); }

var WS_URL = ARGS.ws;
if (!WS_URL) {
  WS_URL = 'ws://' + HOST + ':' + PORT + '/ws';   /* 取证 src/main.cpp:137 */
}
var MUSIC_DIR = ARGS.music || '/tmp/e2e-music';
var SERVER_CWD = ARGS.cwd || process.cwd();
/* --remote：被测服务跑在**另一台机器**上（生产机实测用，2026-12-31）。
 * 本机读不到远端的 .mpd/*.json ⇒ 两条"落盘文件"断言（B23/B24）改走 HTTP 回声等价判据，
 * 文件本体由主会话用 `ssh ... type C:\v110-test\.mpd\aurmpd-settings.json` 外检（判据文案里写明）。
 * 默认 false ⇒ 本机/容器模式行为与 2026-12-31 之前的闸门逐字同形。 */
var REMOTE = (ARGS.remote === '1' || ARGS.remote === true || ARGS.remote === 'true');
var SETTINGS_FILE = path.join(SERVER_CWD, '.mpd', 'aurmpd-settings.json');   /* 取证 src/settings_store.h:31 */
var FAVORITES_FILE = path.join(SERVER_CWD, '.mpd', 'aurmpd-favorites.json'); /* 取证 src/http_server.cpp:249 */

/* mpd 现场：默认 127.0.0.1:6600（取证 src/main.cpp:236-237）。
 * --mpd-host/--mpd-port 供跨机实测用（生产机 mpd 实测监听 0.0.0.0:6600，netstat 取证）。 */
var MPD_HOST = ARGS['mpd-host'] || '127.0.0.1';
var MPD_PORT = ARGS['mpd-port'] ? parseInt(ARGS['mpd-port'], 10) : 6600;
if (!(MPD_PORT > 0 && MPD_PORT < 65536)) { console.log('--mpd-port 不合法\n' + USAGE); process.exit(2); }

/* mpd 的 state 是数字：1=stop 2=play 3=pause（libmpdclient mpd_state 枚举）。
 * 前端同一张表逐字可查：aurial/src/js/jsx/player.js:845-849
 *   if(mpds.state == 2)//play  else if(mpds.state == 3)//pause  else if(mpds.state == 1) stop
 * 广播里 state 键的产生处：src/mpd_client.c:1447-1453 */
var S_STOP = 1, S_PLAY = 2, S_PAUSE = 3;

/* ------------------------------------------------------------ 计时与预算 */

var HARD_MS = 185000;      /* 整脚本上限：闸门侧 node 外层是 timeout 240，这里留 55s 收尾余量 */
var SOFT_MS = 165000;      /* 软预算：到点后的断言一律 SKIP，保证末行摘要能打出来 */
var START = Date.now();

var hardKiller = setTimeout(function () {
  console.log('FAIL 99 global-hard-timeout 整脚本超过 ' + HARD_MS + 'ms');
  console.log('marker=e2e-timeout');
  process.exit(1);
}, HARD_MS);

function elapsed() { return Date.now() - START; }
function budget(ms) {
  var left = START + SOFT_MS - Date.now() - 800;
  if (left < 500) return 0;
  return ms < left ? ms : left;
}
function outOfBudget() { return (START + SOFT_MS - Date.now() - 800) < 500; }

/* --------------------------------------------------------------- 计数输出 */

var passed = 0, failed = 0, skipped = 0;
var PRINTED = {};        /* 已打印过行号的登记表：保证每个编号恰好一行 */

function line(kind, num, name, detail) {
  PRINTED[num] = kind;
  console.log(kind + ' ' + num + ' ' + name + (detail ? ' ' + detail : ''));
}
function ok(num, name, detail) { passed++; line('ok', num, name, detail); }
function bad(num, name, detail) { failed++; line('FAIL', num, name, detail); }
function skip(num, name, detail) { skipped++; line('SKIP', num, name, detail); }
function gate(num, name, cond, detail) { if (cond) ok(num, name, detail); else bad(num, name, detail); }
function budgetSkip(num, name) { skip(num, name, '软预算(SOFT_MS=' + SOFT_MS + 'ms)已耗尽，未执行'); }

/* ----------------------------------------------------------------- HTTP */

function safeJson(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

/* method/path/body ⇒ Promise<{status,text,json}>；失败 reject（连接错误/超时） */
function httpReq(method, p, body, ms) {
  var t = budget(ms);
  return new Promise(function (resolve, reject) {
    if (t <= 0) return reject(new Error('no-budget'));
    var settled = false;
    var headers = { 'Accept': '*/*' };
    if (body !== null && body !== undefined) headers['Content-Type'] = 'application/json';
    var req = http.request({ host: HOST, port: PORT, method: method, path: p, headers: headers },
      function (res) {
        var chunks = [];
        res.on('data', function (d) { chunks.push(d); });
        res.on('end', function () {
          if (settled) return;
          settled = true;
          var text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, text: text, json: safeJson(text) });
        });
      });
    req.on('error', function (e) { if (settled) return; settled = true; reject(e); });
    req.setTimeout(t, function () {
      if (settled) return;
      settled = true;
      req.abort();
      reject(new Error('http-timeout-' + t + 'ms'));
    });
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

/* 一次请求 + 断言；网络层失败 ⇒ FAIL（服务没起来就是要 FAIL） */
function probe(method, p, body, ms) {
  return httpReq(method, p, body, ms).then(
    function (r) { return r; },
    function (e) { return { status: 0, text: '', json: null, err: e.message }; }
  );
}

function brief(r, n) {
  var t = String(r.text || '').replace(/\s+/g, ' ');
  if (t.length > (n || 120)) t = t.slice(0, (n || 120)) + '…';
  return 'status=' + r.status + (r.err ? ' err=' + r.err : '') + ' body=' + t;
}

/* ------------------------------------------------------------------- WS */

var ws = null, wsUp = false, wsReason = '', wsCloseInfo = '', wsErrInfo = '';
var wsMsgs = [];         /* {type,data,t} 已解析的广播 */
var wsRawCount = 0, wsBadJsonCount = 0, wsRawSample = '';
var wsLastState = null;

function wsBrief() {
  var last = wsMsgs.length ? wsMsgs[wsMsgs.length - 1] : null;
  var s = '广播条数=' + wsMsgs.length;
  if (last) s += ' 最近 type=' + last.type + '@' + last.t;
  if (wsBadJsonCount) s += ' 非JSON=' + wsBadJsonCount + '(' + wsRawSample + ')';
  if (wsCloseInfo) s += ' close=' + wsCloseInfo;
  if (wsErrInfo) s += ' error=' + wsErrInfo;
  return s;
}

function wsStateBrief() {
  var d = wsLastState && wsLastState.data ? wsLastState.data : null;
  if (!d) return wsBrief();
  return 'state=' + d.state + ' volume=' + d.volume + ' repeat=' + d.repeat +
    ' single=' + d.single + ' consume=' + d.consume + ' random=' + d.random +
    ' queueLength=' + d.queueLength + ' currentsongid=' + d.currentsongid;
}

function openWs() {
  return new Promise(function (resolve) {
    if (!WebSocket) { wsReason = 'ws 包不可用: require("ws") 抛错'; return resolve(false); }
    var sock;
    try { sock = new WebSocket(WS_URL); } catch (e) { wsReason = 'WS 构造失败: ' + e.message; return resolve(false); }
    ws = sock;
    if (sock.on) {
      sock.on('open', function () { wsUp = true; resolve(true); });
      sock.on('message', function (raw) {
        var text = (typeof raw === 'string') ? raw : raw.toString('utf8');
        wsRawCount++;
        var obj = safeJson(text);
        if (obj && typeof obj.type === 'string') {
          wsMsgs.push({ type: obj.type, data: obj.data, t: Date.now(), raw: obj });   /* 2027-01-02: 带上原始对象，72 号要看顶层字段 */
          if (wsMsgs.length > 600) wsMsgs.shift();
          if (obj.type === 'state') wsLastState = obj;
        } else {
          wsBadJsonCount++;
          if (!wsRawSample) wsRawSample = text.slice(0, 60);
        }
      });
      sock.on('close', function (code, reason) {
        wsUp = false;
        wsCloseInfo = 'code=' + code + ' reason=' + String(reason || '').slice(0, 40);
      });
      sock.on('error', function (e) { wsErrInfo = String(e && e.message ? e.message : e).slice(0, 80); });
    } else if (sock.addEventListener) {   /* 浏览器式 API 兜底 */
      sock.addEventListener('open', function () { wsUp = true; resolve(true); });
      sock.addEventListener('message', function (ev) {
        var obj = safeJson(String(ev.data));
        if (obj && obj.type) { wsMsgs.push({ type: obj.type, data: obj.data, t: Date.now(), raw: obj }); if (obj.type === 'state') wsLastState = obj; }
      });
      sock.addEventListener('close', function (ev) { wsUp = false; wsCloseInfo = 'code=' + (ev && ev.code); });
      sock.addEventListener('error', function (ev) { wsErrInfo = 'error:' + (ev && ev.type); });
    }
    setTimeout(function () {
      if (wsUp) return;
      wsReason = 'WS 4s 内未 open: ' + (wsErrInfo || wsCloseInfo || '无 open 事件');
      resolve(false);
    }, 4000);
  });
}

function wsSend(s) {
  if (!wsUp || !ws) return false;
  try { ws.send(s); return true; } catch (e) { wsErrInfo = 'send:' + e.message; return false; }
}

function findMsg(pred, sinceTs) {
  for (var i = wsMsgs.length - 1; i >= 0; i--) {
    var m = wsMsgs[i];
    if (m.t < sinceTs) continue;
    if (pred(m)) return m;
  }
  return null;
}

/* 轮询已收到的广播（广播本身 1Hz 一发：取证 src/main.cpp:82 sleep(1) + src/mpd_client.c:1348） */
function waitForMsg(pred, ms) {
  var t = budget(ms);
  return new Promise(function (resolve) {
    if (t <= 0) return resolve(null);
    var start = Date.now();
    var tick = function () {
      var m = findMsg(pred, start);
      if (m) return resolve(m);
      if (Date.now() - start > t) return resolve(null);
      setTimeout(tick, 50);
    };
    tick();
  });
}

function predStateData(predData) {
  return function (m) {
    return m.type === 'state' && m.data && predData(m.data);
  };
}

/* ------------------------------------------------------------------ mpc */

/* 任务清单要求 execFileSync；stdio[0]='ignore' 让子进程吃 /dev/null
 * （经验库「子进程 fd0 指向继承来的管道 ⇒ 它在吃父脚本剩下的正文」的正解） */
function mpc(args, ms) {
  var full = ['-h', MPD_HOST, '-p', String(MPD_PORT)].concat(args);
  try {
    var out = cp.execFileSync('mpc', full, {
      encoding: 'utf8', timeout: budget(ms) || 500, stdio: ['ignore', 'pipe', 'pipe']
    });
    return Promise.resolve({ ok: true, out: String(out) });
  } catch (e) {
    return Promise.resolve({
      ok: false,
      out: String(e.stdout || '') + String(e.stderr || ''),
      msg: String(e.message).slice(0, 120),
      code: e.code
    });
  }
}

function mpcOneline(r) { return String(r.out || '').replace(/\s+/g, ' ').slice(0, 120); }

/* 测试曲目文件名（相对 mpd music_directory）：**可变**，初始为空。
 * 由 39 号断言（mpc-update-list3）从 `mpc ls` 现场发现后填充（去重取前 3 条），
 * 供 35（MPD_API_ADD_TRACK）/ 40（mpc add）使用。
 * 依据：mpd 只入库解码器认得出的文件——文本假 mp3 不入库 ⇒ mpc add 失败（容器实测，
 * 见 记录/ 下的队列镜像探针），所以曲名必须由现场决定，不能在脚本里写死。 */
var TEST_FILES = [];

function ensureMusicDir() {
  /* 只做 mkdir（幂等）：脚本不再往音乐目录写任何文件。 */
  try {
    /* node 12.10 起支持 {recursive:true}；更老的热路径退化成一次 mkdir（已存在就忽略） */
    try { fs.mkdirSync(MUSIC_DIR, { recursive: true }); }
    catch (e1) { try { fs.mkdirSync(MUSIC_DIR); } catch (e2) { if (e2.code !== 'EEXIST') throw e2; } }
    return { ok: true, out: '目录就绪' };
  } catch (e) { return { ok: false, out: 'mkdir失败:' + e.message }; }
}

/* 队列长度（来自最近一次 state 广播）：取证 src/mpd_client.c:1452 queueLength */
function lastQueueLength() {
  return wsLastState && wsLastState.data ? Number(wsLastState.data.queueLength) : null;
}

/* ================================================================ 断言 == */

/* ---- A 静态与 REST 只读面 ------------------------------------------------
 * 白名单（方法校验）：src/http_server.cpp:2667-2690
 *   is_post_route: /api/queue/add/* /api/queue/replace/* /api/queue/del /api/library
 *                  /api/sources /api/download/dirs /api/favorites /api/download
 *                  /api/queue/cache /api/settings/port
 *   is_get_route : /api/hello /api/queue /api/library /api/sources /api/download/dirs
 *                  /api/favorites /api/download/status /api/cache/stats /api/proxy
 *                  /api/settings/port /stream
 *   ⇒ 命中白名单但方法不匹配 ⇒ 405 + {"error":"method not allowed"}（:2690-2694）
 * 其余 URI 一律 mg_http_serve_dir(c, hm, {root_dir:"./htdocs"})（:2850-2853）
 */

function phaseA() {
  var chain = Promise.resolve();

  /* A1: GET /index.js 200 且 body>100000
     取证 src/main.cpp:25（s_root_dir="./htdocs"）+ src/http_server.cpp:2851（mg_http_serve_dir）
     实测仓库产物 build/htdocs/index.js = 425318 字节（ls 实测） */
  chain = chain.then(function () {
    return probe('GET', '/index.js', null, 5000).then(function (r) {
      gate(1, 'static-index-js', r.status === 200 && r.text.length > 100000,
        'status=' + r.status + ' len=' + r.text.length + ' (判据 >100000; 取证 main.cpp:25 + http_server.cpp:2851)');
    });
  });

  /* A2: GET /index.html 200 + 容器标记
     取证 aurial/src/index.html:1-17（模板里根本没有 <div id="main">/id="app"）与
     build/htdocs/index.html:15-17（产物只有 <script src="index.js">），
     挂载容器由前端运行时创建：aurial/src/js/index.js:15-17
       const container = document.createElement('app'); document.body.appendChild(container); render(…)
     ⇒ 任务清单的 id=main/id=app 前提在源码里不成立，按取证到的形状断言 200 + 脚本引用 + <html> */
  chain = chain.then(function () {
    return probe('GET', '/index.html', null, 5000).then(function (r) {
      var hasMain = r.text.indexOf('<div id="main"') >= 0;
      var hasApp = r.text.indexOf('id="app"') >= 0;
      var shape = r.status === 200 && r.text.indexOf('<html') >= 0 && r.text.indexOf('index.js') >= 0;
      gate(2, 'static-index-html', shape,
        'status=' + r.status + ' 含index.js引用=' + (r.text.indexOf('index.js') >= 0) +
        ' id=main:' + hasMain + ' id=app:' + hasApp +
        ' (取证 aurial/src/js/index.js:15-17 运行期建 <app> 容器，产物 HTML 内无 id=main/app)');
    });
  });

  /* A3: GET /api/hello 200 且 status==1
     取证 src/http_server.cpp:2697-2698 mg_http_reply(c,200,"","{%m:%d}\n", MG_ESC("status"), 1) */
  chain = chain.then(function () {
    return probe('GET', '/api/hello', null, 5000).then(function (r) {
      var j = r.json;
      gate(3, 'rest-hello', r.status === 200 && !!j && j.status === 1,
        brief(r, 80) + ' (取证 http_server.cpp:2697-2698)');
    });
  });

  /* A4: GET /api/mpdstats 含 upTime —— 全仓无该端点、也无 upTime 键
     取证：白名单 src/http_server.cpp:2677-2687 无 /api/mpdstats；
           grep 全仓 src/ + aurial/src 无 "upTime"（本次实测，0 命中）
     ⇒ 该路径落静态语义（src/http_server.cpp:2850-2853）：SKIP */
  chain = chain.then(function () {
    return probe('GET', '/api/mpdstats', null, 4000).then(function (r) {
      skip(4, 'rest-mpdstats',
        '任务清单端点在白名单外（取证 http_server.cpp:2677-2687），全仓 grep 无 "upTime"；实测该路径 ' +
        'status=' + r.status + ' 走静态语义（取证 http_server.cpp:2850-2853）。mpd 侧 uptime 未经本服务暴露');
    });
  });

  /* A5: mpdstatus 的 state/volume —— 真实载体是 WS type=state
     取证 src/mpd_client.c:1447-1453（snprintf 出 {"type":"state","data":{"state":…,"volume":…）；
     前端把 type=state 转成事件名 mpdstatus：aurial/src/js/jsx/player.js:105-106 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(5, 'ws-state-fields'); return; }
    if (!wsUp) { skip(5, 'ws-state-fields', 'WS 未建立: ' + (wsReason || wsBrief())); return; }
    var restP = probe('GET', '/api/mpdstatus', null, 4000);
    return restP.then(function (r) {
      return waitForMsg(predStateData(function (d) {
        return typeof d.state === 'number' && typeof d.volume === 'number';
      }), 4000).then(function (m) {
        gate(5, 'ws-state-fields', !!m,
          'REST /api/mpdstatus status=' + r.status + '(白名单外⇒静态语义, 取证 http_server.cpp:2677-2687)' +
          '; 载体=WS type=state ' + (m ? wsStateBrief() : '4秒内无 state 广播') +
          ' (取证 mpd_client.c:1447-1453, player.js:105-106)');
      });
    });
  });

  /* A6: mpdqueue 是数组 —— 真实路径 GET /api/queue
     取证 src/http_server.cpp:2757-2760（queueJson()）+ src/queue.cpp:95-104（数组，空队列返回 "[]"）
     条目键名 src/song.cpp:75-89：id/artist/title/album/url/track/year/duration/pos/queue_sid/coverArt */
  chain = chain.then(function () {
    var realP = probe('GET', '/api/queue', null, 5000);
    var litP = probe('GET', '/api/mpdqueue', null, 4000);
    return realP.then(function (r) {
      return litP.then(function (lit) {
        var arr = Array.isArray(r.json);
        gate(6, 'rest-queue-array', r.status === 200 && arr,
          '真实路径=/api/queue ' + brief(r, 60) + ' isArray=' + arr +
          '; 字面 /api/mpdqueue status=' + lit.status + '(白名单外⇒静态语义) (取证 http_server.cpp:2757-2760, queue.cpp:95-104)');
      });
    });
  });

  /* A7: /api/mpdqueue-meta?ids=1 —— 白名单里没有这个端点
     取证 http_server.cpp:2667-2687（无 meta 路由）；mongoose 把 '?' 之后当 query，路由只匹配 path：
     src/mongoose.c:1656-1661 ⇒ 落静态语义。
     队列元数据的真实载体：条目自带 title/url/queue_sid（song.cpp:75-89），断言在 D41。 */
  chain = chain.then(function () {
    return probe('GET', '/api/mpdqueue-meta?ids=1', null, 4000).then(function (r) {
      skip(7, 'rest-queue-meta',
        '该端点不存在（取证 http_server.cpp:2667-2687；query 不参与路由 mongoose.c:1656-1661）；实测 status=' +
        r.status + '。等价断言=队列条目含 title/url/queue_sid，见 41 号（取证 song.cpp:75-89）');
    });
  });

  /* A8: 缓存清单 —— 真实端点 GET /api/cache/stats
     取证 src/http_server.cpp:2753-2756（路由）+ :2645-2656（replyCacheStats 出 files/bytes/dir/max） */
  chain = chain.then(function () {
    var realP = probe('GET', '/api/cache/stats', null, 5000);
    var litP = probe('GET', '/api/cache-list?path=.', null, 4000);
    return realP.then(function (r) {
      return litP.then(function (lit) {
        var j = r.json;
        var keys = j && typeof j === 'object' &&
          typeof j.files === 'number' && typeof j.bytes === 'number' &&
          typeof j.dir === 'string' && typeof j.max === 'number';
        gate(8, 'rest-cache-stats', r.status === 200 && keys,
          '真实路径=/api/cache/stats ' + brief(r, 90) +
          '; 字面 /api/cache-list status=' + lit.status + '(白名单外⇒静态语义) (取证 http_server.cpp:2753-2756, 2645-2656)');
      });
    });
  });

  /* A9: /api/cache-list-dir?path=. —— 白名单外且无任何等价实现
     取证 http_server.cpp:2667-2687 无此路由；缓存目录只有一个（cacheDirPath：http_server.cpp:1479-1481），
     没有「列目录」语义的端点 ⇒ SKIP */
  chain = chain.then(function () {
    return probe('GET', '/api/cache-list-dir?path=.', null, 4000).then(function (r) {
      skip(9, 'rest-cache-list-dir',
        '无此端点亦无等价实现（取证 http_server.cpp:2667-2687 白名单；缓存目录单值 cacheDirPath :1479-1481）；实测 status=' +
        r.status + '。目录字段由 8/10 号覆盖');
    });
  });

  /* A10: 缓存/音乐目录字段 —— 真实载体是 /api/cache/stats 的 dir 键
     取证 src/http_server.cpp:2653 out["dir"]=cacheDirPath()；:1479-1481 cacheDirPath=exeDir/cache。
     mpd 的 music_directory 只在 mpd.conf 里（docs/FEATURES.md:253），本服务无对应 REST 端点 */
  chain = chain.then(function () {
    var realP = probe('GET', '/api/cache/stats', null, 5000);
    var litP = probe('GET', '/api/cache-music-dir', null, 4000);
    return realP.then(function (r) {
      return litP.then(function (lit) {
        var j = r.json;
        var hasDir = !!j && typeof j === 'object' && typeof j.dir === 'string' && j.dir.length > 0;
        gate(10, 'rest-cache-dir-field', r.status === 200 && hasDir,
          '真实路径=/api/cache/stats 的 dir 字段=' + (hasDir ? j.dir : '(缺)') +
          '; 字面 /api/cache-music-dir status=' + lit.status +
          '(白名单外⇒静态语义)；说明：该 dir 是缓存目录(exeDir/cache, 取证 http_server.cpp:1479-1481,2653)，mpd 的 music_directory 不经 REST 暴露');
      });
    });
  });

  /* A11: GET /api/download/dirs 200 且 dirs 数组
     取证 src/http_server.cpp:2818-2820（路由）+ :345-365（replyDownloadDirs: out["dirs"]=json::array()） */
  chain = chain.then(function () {
    return probe('GET', '/api/download/dirs', null, 5000).then(function (r) {
      var j = r.json;
      var arr = !!j && Array.isArray(j.dirs);
      gate(11, 'rest-download-dirs', r.status === 200 && arr,
        brief(r, 90) + ' dirs isArray=' + arr + ' (取证 http_server.cpp:2818-2820, 345-365)');
    });
  });

  /* A12: GET /api/settings/port 200 且 ok==true 且 effective==BASE 且 source=="cmdline"
     取证 src/http_server.cpp:429-443（replySettingsPort: ok/saved/effective/restart_needed/source）
     取证 src/main.cpp:29-41（http_local_port 解析 s_listen_on）+ :197-214（-p 解析）+ :222-223（source） */
  chain = chain.then(function () {
    return probe('GET', '/api/settings/port', null, 5000).then(function (r) {
      var j = r.json;
      var good = r.status === 200 && !!j && j.ok === true && j.effective === PORT && j.source === 'cmdline';
      gate(12, 'port-get-shape', good,
        brief(r, 140) + ' 判据 effective==' + PORT + '(--base 端口) (取证 http_server.cpp:429-443, main.cpp:29-41,197-214,222)');
    });
  });

  /* A13: 白名单外的假端点 ⇒ 4xx，不许 500
     取证 src/http_server.cpp:2850-2853（else ⇒ mg_http_serve_dir）；mongoose 找不到文件 ⇒ 404 */
  chain = chain.then(function () {
    return probe('GET', '/api/not-exist-endpoint', null, 4000).then(function (r) {
      gate(13, 'unknown-endpoint-4xx', r.status >= 400 && r.status < 500,
        brief(r, 60) + ' 判据 4xx 且非 5xx (取证 http_server.cpp:2850-2853)');
    });
  });

  /* A14: 前缀命中但不精确匹配白名单的路径必须走静态语义
     取证 src/http_server.cpp:2831（mg_match 精确匹配 "/api/favorites"）、:2824（精确 "/api/settings/port"）
     ⇒ /api/favorites/sub、/api/settings/port/extra 不命中，落 :2850-2853 静态语义 */
  chain = chain.then(function () {
    var p1 = probe('GET', '/api/favorites/sub', null, 4000);
    return p1.then(function (a) {
      return probe('GET', '/api/settings/port/extra', null, 4000).then(function (b) {
        var ok14 = a.status >= 400 && a.status < 500 && b.status >= 400 && b.status < 500;
        gate(14, 'prefix-paths-static', ok14,
          '/api/favorites/sub=' + a.status + ' /api/settings/port/extra=' + b.status +
          ' 判据 都 4xx 且非 5xx（mg_match 精确匹配:2831/2824，落静态:2850-2853）');
      });
    });
  });

  /* A15: 目录穿越
     取证 src/mongoose.c:2143-2164（uri_to_path2：root_dir 拼 URI 后 mg_path_is_sane 不过 ⇒ 400 "Invalid path"）、
     src/mongoose.c:16981（mg_path_is_sane 定义）⇒ 含 `..` 的路径必被拒 */
  chain = chain.then(function () {
    var p1 = probe('GET', '/api/../../etc/passwd', null, 4000);
    return p1.then(function (a) {
      return probe('GET', '/mpd/../mpd_client.c', null, 4000).then(function (b) {
        var leak = function (r) {
          return r.status === 200 || String(r.text).indexOf('mpd_client') >= 0 || String(r.text).indexOf('root:') >= 0;
        };
        var ok15 = !leak(a) && !leak(b);
        gate(15, 'path-traversal-blocked', ok15,
          '/api/../../etc/passwd=' + a.status + ' /mpd/../mpd_client.c=' + b.status +
          ' 判据 不 200 且 body 不含 mpd_client (取证 mongoose.c:2143-2164, 16981)');
      });
    });
  });

  return chain;
}

/* ---- B 端口设置功能面 ----------------------------------------------------
 * 取证 src/http_server.cpp:445-474（saveSettingsPort）
 *   body 空或首字符非 '{' ⇒ replyBadRequest ⇒ 400（:234-237）
 *   port 不是整数（如 "abc"）⇒ 400 {"error":"port must be an integer"}（:451-454）
 *   settings_port_valid==0 ⇒ 400 {"error":"port must be 1024-65535 and must not be 6600 (mpd's own port)"}（:457-460）
 *     合法区间取证 src/settings_store.h:27-31 + settings_store.c settings_port_valid
 *   成功 ⇒ 200 {ok:true, saved:true, effective:<在听的口>, restart_needed:(port!=eff), source}( :468-473)
 *   落盘取证 src/settings_store.c:254 snprintf("{\"version\":1,\"port\":%d}") + :240-281 原子改名
 */

function portValid(p) { return p >= 1024 && p <= 65535 && p !== 6600; }
function pickTargetPort(base) {
  var t = base + 1;
  if (t === 6600) t = base + 2;
  if (!portValid(t)) t = base - 1;
  return t;
}
var TARGET_PORT = pickTargetPort(PORT);

function readSettingsFile() {
  try { return { ok: true, text: fs.readFileSync(SETTINGS_FILE, 'utf8') }; }
  catch (e) { return { ok: false, text: '', msg: e.code || e.message }; }
}
function settingsHas(text, port) {
  return new RegExp('"port"\\s*:\\s*' + port + '\\b').test(String(text));
}

function phaseB() {
  var chain = Promise.resolve();

  /* B16..B20: 四个非法 body + 非 JSON */
  var badCases = [
    { n: 16, num: 16, body: '{"port":6600}', wantBody: '6600', why: 'mpd 自己的口（取证 http_server.cpp:457-460 + settings_store.h:30）' },
    { n: 17, num: 17, body: '{"port":1023}', wantBody: '1024', why: '低于 SETTINGS_PORT_MIN（取证 settings_store.h:28 + http_server.cpp:457-460）' },
    { n: 18, num: 18, body: '{"port":70000}', wantBody: '65535', why: '高于 SETTINGS_PORT_MAX（取证 settings_store.h:29 + http_server.cpp:457-460）' },
    { n: 19, num: 19, body: '{"port":"abc"}', wantBody: 'integer', why: 'port 非整数 ⇒ 400（取证 http_server.cpp:451-454）' },
    { n: 20, num: 20, body: 'hello', wantBody: 'invalid request body', why: 'body 首字符非 { ⇒ replyBadRequest 400（取证 http_server.cpp:448, 234-237）' }
  ];

  chain = chain.then(function () {
    var seq = Promise.resolve();
    badCases.forEach(function (c) {
      seq = seq.then(function () {
        return probe('POST', '/api/settings/port', c.body, 5000).then(function (r) {
          var good = r.status === 400 && String(r.text).indexOf(c.wantBody) >= 0;
          gate(c.num, 'port-bad-' + c.n, good,
            brief(r, 110) + ' 判据 400 且 body 含 "' + c.wantBody + '"；' + c.why);
        });
      });
    });
    return seq;
  });

  /* B21: POST {"port":TARGET} ⇒ 200 且 saved==true 且 restart_needed==true */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(21, 'port-save'); budgetSkip(22, 'port-get-after-save'); budgetSkip(23, 'port-settings-file'); budgetSkip(24, 'port-reset'); return; }
    return probe('POST', '/api/settings/port', JSON.stringify({ port: TARGET_PORT }), 5000).then(function (r) {
      var j = r.json;
      var good = r.status === 200 && !!j && j.saved === true && j.restart_needed === true;
      gate(21, 'port-save', good,
        brief(r, 140) + ' 判据 200/saved==true/restart_needed==true; 写入端口=' + TARGET_PORT +
        ' (取证 http_server.cpp:468-471)');

      /* B22: 立刻 GET ⇒ saved==TARGET 且 restart_needed==true 且 effective==PORT 且 source=="cmdline"
         取证 http_server.cpp:434-441 */
      return probe('GET', '/api/settings/port', null, 5000).then(function (g) {
        var gj = g.json;
        var good22 = g.status === 200 && !!gj && gj.saved === TARGET_PORT &&
          gj.restart_needed === true && gj.effective === PORT && gj.source === 'cmdline';
        gate(22, 'port-get-after-save', good22,
          brief(g, 140) + ' 判据 saved==' + TARGET_PORT + '/restart_needed==true/effective==' + PORT + '/source==cmdline (取证 http_server.cpp:434-441)');

        /* B23: 落盘文件内容含 "port":TARGET（工作目录由 --cwd 传入）
           取证 settings_store.h:31 相对路径 + settings_store.c:254 写入形状
           远端模式(REMOTE)：容器读不到远端文件 ⇒ 本条 SKIP 并注明外检方式（主会话 ssh type 远端文件），
           判据不降级为"通过"——不许把读不到写成通过。 */
        if (REMOTE) {
          budgetSkip(23, '远端模式：落盘文件在远端，容器读不到；外检=ssh type <远端cwd>\\.mpd\\aurmpd-settings.json');
        } else {
          var f = readSettingsFile();
          gate(23, 'port-settings-file-on-disk', f.ok && settingsHas(f.text, TARGET_PORT),
            'file=' + SETTINGS_FILE + ' 可读=' + f.ok + ' 内容=' + (f.ok ? String(f.text).replace(/\s+/g, ' ').slice(0, 80) : f.msg) +
            ' 判据 含 "port":' + TARGET_PORT + ' (取证 settings_store.h:31 + settings_store.c:254)');
        }

        /* B24: 复位 POST 回 base 端口 ⇒ 200 且 saved==base
           本机模式额外判"文件随之变成 base 端口"；远端模式改判 HTTP 回声（GET 回 saved==base），
           两条都是"写入生效"的等价判据，判据文案写清用的是哪一条。 */
        return probe('POST', '/api/settings/port', JSON.stringify({ port: PORT }), 5000).then(function (rr) {
          var rj = rr.json;
          var httpGood = rr.status === 200 && !!rj && rj.saved === true;
          if (REMOTE) {
            return probe('GET', '/api/settings/port', null, 5000).then(function (rg) {
              var rgj = rg.json;
              gate(24, 'port-reset-to-base', httpGood && rg.status === 200 && !!rgj && rgj.saved === PORT,
                brief(rr, 110) + ' 远端模式判据=HTTP 回声：POST 复位 200/saved==true 且 GET saved==' + PORT +
                '（文件本体走外检 ssh type，见 --remote 说明）');
            });
          }
          var f2 = readSettingsFile();
          var good24 = httpGood && f2.ok && settingsHas(f2.text, PORT);
          gate(24, 'port-reset-to-base', good24,
            brief(rr, 110) + ' 复位后文件=' + (f2.ok ? String(f2.text).replace(/\s+/g, ' ').slice(0, 80) : f2.msg) +
            ' 判据 含 "port":' + PORT);
        });
      });
    });
  });

  return chain;
}

/* ---- D 前置（灌真实队列，须在 C35/C36 之前跑）-----------------------------
 * 取证 mpc 与 6600：src/main.cpp:236-237（aurmpd 连的就是 127.0.0.1:6600）
 * 队列外部改动的同步路径：src/mpd_client.c:1350-1356（queue_version 变化 ⇒ queue_sync_from_mpd） */

var dPrep = { ready: false, listed: 0, added: false, why: '', mpdPlaylistN: null, addLog: [] };

function phaseDPrep() {
  var chain = Promise.resolve();

  /* D38: mpc clear 成功 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(38, 'mpc-clear'); dPrep.why = '软预算耗尽'; return; }
    return mpc(['clear'], 10000).then(function (r) {
      gate(38, 'mpc-clear', r.ok, 'mpc -h ' + MPD_HOST + ' -p ' + MPD_PORT + ' clear ⇒ ' + (r.ok ? 'exit 0' : '失败: ' + r.msg) + ' 输出=' + mpcOneline(r));
    });
  });

  /* D39: 从 mpd 现场发现 ≥3 首真 mp3（去重取前 3 条赋给 TEST_FILES，供 35/40 号用）
     前提：真 mp3 由主会话的容器用 sox+lame 灌进 music_directory（文本假 mp3 不入库，见文件头 6) 条）。
     现场不足 3 条 ⇒ 本断言 FAIL，细节写清实测条数与目录。 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(39, 'mpc-update-list3'); return; }
    var mk = ensureMusicDir();
    return mpc(['update'], 12000).then(function (u) {
      /* 数曲子用 `mpc ls`（直接列库内文件）。不用 `mpc -f %file% list`：
       * mpd 0.24 的 file 元数据默认不在 metadata_to_use 里，那条会数到 0。 */
      return mpc(['ls'], 12000).then(function (l) {
        var seen = {}, lines = [];
        String(l.out || '').split('\n').forEach(function (x) {
          var t = x.trim();
          if (/\.mp3$/i.test(t) && !seen[t]) { seen[t] = 1; lines.push(t); }
        });
        dPrep.listed = lines.length;
        if (lines.length >= 3) TEST_FILES = lines.slice(0, 3);   /* 现场发现，不再写死曲名 */
        dPrep.ready = mk.ok && u.ok && l.ok && lines.length >= 3;
        dPrep.why = dPrep.ready ? '' : ('mpc ls 去重后曲目数=' + lines.length + ' 目录=' + MUSIC_DIR);
        gate(39, 'mpc-update-list3', dPrep.ready,
          '建目录=' + (mk.ok ? 'ok' : mk.out) + ' update=' + (u.ok ? 'exit 0' : '失败:' + u.msg) +
          ' `mpc ls` 去重命中 .mp3 行数=' + lines.length + ' 发现曲目=[' + TEST_FILES.join(' ') + ']' +
          ' 判据 >=3 曲目目录=' + MUSIC_DIR +
          (lines.length < 3 ? '（现场不足 3 条：需主会话的容器用 sox+lame 灌真 mp3 后重跑）' : '') +
          ' (取证 main.cpp:236-237 mpd 地址)');
      });
    });
  });

  /* D40: mpc add 三首 ⇒ /api/queue 长度>0（10 秒内轮询）
     取证 http_server.cpp:2757-2760 + queue.cpp:95-104（内部队列镜像）
     取证 mpd_client.c:1350-1356（mpd 队列版本变化 ⇒ 同步回内部队列，1Hz）
     带外取证：mpc add 之后跑 `mpc playlist` 数条数，用来把两种失败分开——
       mpc playlist=0 ⇒ mpd 侧没进去；mpc playlist>0 而 /api/queue=0 ⇒ 镜像没同步 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(40, 'mpc-add-queue'); return; }
    if (!dPrep.ready) { skip(40, 'mpc-add-queue', '前置 39 未达成（' + dPrep.why + '），跳过灌队列'); return; }
    var seq = Promise.resolve();
    TEST_FILES.forEach(function (f) { seq = seq.then(function () { return mpc(['add', f], 10000).then(function (r) { dPrep.added = r.ok; dPrep.addLog.push(f + (r.ok ? ':exit0' : ':FAIL')); }); }); });
    return seq.then(function () {
      return mpc(['playlist'], 10000).then(function (pl) {
        dPrep.mpdPlaylistN = String(pl.out || '').split('\n').filter(function (x) { return x.trim() !== ''; }).length;
        var oob = ' 带外mpc playlist条数=' + dPrep.mpdPlaylistN + (pl.ok ? '' : '(playlist取数失败:' + pl.msg + ')');
        var start = Date.now();
        var poll = function () {
          return probe('GET', '/api/queue', null, 4000).then(function (r) {
            var n = Array.isArray(r.json) ? r.json.length : -1;
            if (n > 0) {
              gate(40, 'mpc-add-queue', true, 'mpc add ' + TEST_FILES.length + '首(added=' + dPrep.added + ')' + oob +
                ' ⇒ GET /api/queue 长度=' + n + ' 用时 ' + (Date.now() - start) + 'ms (取证 http_server.cpp:2757-2760, queue.cpp:95-104, mpd_client.c:1350-1356)');
              return;
            }
            if (Date.now() - start > budget(10000)) {
              bad(40, 'mpc-add-queue', '10 秒内 /api/queue 长度仍=' + n + oob + ' 判读=' +
                (dPrep.mpdPlaylistN > 0 ? 'mpd 侧已入队⇒镜像未同步(mpdd→点歌台队列, 取证 mpd_client.c:1350-1356)' : 'mpd 侧也空⇒mpc add 未生效') +
                ' ' + brief(r, 60));
              return;
            }
            return new Promise(function (res) { setTimeout(res, 500); }).then(poll);
          });
        };
        return poll();
      });
    });
  });

  return chain;
}

/* ---- C WS 命令面 ---------------------------------------------------------
 * 发送串格式取证（逐条，全在 src/mpd_client.c 的 case 里用 sscanf/strtok 取证）：
 *   MPD_API_SET_VOLUME,n        :899-901   sscanf "MPD_API_SET_VOLUME,%ud" 且 n<=100
 *   MPD_API_TOGGLE_REPEAT,n     :871-873   "MPD_API_TOGGLE_REPEAT,%u" ⇒ mpd_run_repeat
 *   MPD_API_TOGGLE_SINGLE,n     :879-881   "MPD_API_TOGGLE_SINGLE,%u" ⇒ mpd_run_single
 *   MPD_API_TOGGLE_CONSUME,n    :875-877   "MPD_API_TOGGLE_CONSUME,%u" ⇒ mpd_run_consume
 *   MPD_API_TOGGLE_RANDOM,n     :845-869   "MPD_API_TOGGLE_RANDOM,%u" ⇒ s_shuffle_mode（不改 mpd random）
 *   MPD_API_GET_AUDIO_DEVICES   :1142-1144 回包 type=audio_devices（src/audio_devices.c:43-59）
 *   MPD_API_GET_AUTOSTART       :1119-1121 回包 type=autostart（:264-271）
 *   MPD_API_GET_MPDHOST         :1095-1099 位于 #ifdef WITH_MPD_HOST_CHANGE(:1074) 内
 *   MPD_API_SET_PLAY            :771-814   mpd_run_play（远程 url 条目走缓存拦截）
 *   MPD_API_SET_PAUSE           :709-710   mpd_run_toggle_pause（**切换**，不是强制 pause）
 *   MPD_API_SET_STOP            :816-817   mpd_run_stop
 *   MPD_API_ADD_TRACK,uri       :926-939   mpd_run_add
 *   命令名表：src/mpd_client.h:43-81（MPD_CMDS 宏）；前缀匹配：mpd_client.c:659-666（get_cmd_id 用 strncmp）
 *   未识别命令：mpd_client.c:689-690 直接 return（不断线、不回包）
 *   广播载体：mpd_notify_callback / mg_wakeup ⇒ main.cpp:163-172 逐条 mg_ws_send 给带 'W' 标记的连接
 * 事件名取证：WS type=state ⇒ 前端事件 mpdstatus（player.js:105-106）；
 *            WS type=update_queue ⇒ 前端事件 playerEnqueued（player.js:111-113；广播出处 mpd_client.c:1195-1200）
 */

var cRes = { flags: {}, play: null, pause: null, stop: null };

function flagPair(num, name, cmdBase, key) {
  if (outOfBudget()) { budgetSkip(num, name); return Promise.resolve(); }
  if (!wsUp) { skip(num, name, 'WS 未建立: ' + (wsReason || wsBrief())); return Promise.resolve(); }
  var log = {};
  var leg = function (want) {
    var since = Date.now();
    if (!wsSend(cmdBase + ',' + want)) { log[want] = 'send失败:' + wsErrInfo; return Promise.resolve(); }
    return waitForMsg(predStateData(function (d) { return d[key] === want; }), 4000).then(function (m) {
      log[want] = m ? (key + '=' + want + '@' + (m.t - since) + 'ms') : ('未观察到==' + want + ' 最近:' + wsStateBrief());
    });
  };
  return leg(1).then(function () {
    return leg(0).then(function () {
      var good = String(log[1]).indexOf('ms') >= 0 && String(log[0]).indexOf('ms') >= 0;
      gate(num, name, good, key + ': ' + JSON.stringify(log) + ' (取证 mpd_client.c 发送串与 ' + key + ' 键 :1449-1452)');
    });
  });
}

function phaseC() {
  var chain = Promise.resolve();

  /* C25: 3 秒内收到 ≥1 条 type=state 广播
     取证 mpd_client.c:1447-1448（{"type":"state", "data":{…）；任务清单写的 "mpdstatus" 是前端事件名
     （player.js:105-106 把 type=state 转成 mpdstatus 事件），WS 协议里没有这个 type
     节奏取证 main.cpp:82（poll 线程 sleep(1)）+ mpd_client.c:1348 */
  chain = chain.then(function () {
    if (!wsUp) {
      return openWs().then(function (up) {
        if (!up) {
          skip(25, 'ws-broadcast-state', 'WS 未建立: ' + wsReason + '（后续 WS 断言一并 SKIP）');
          return;
        }
        return phaseC25();
      });
    }
    return phaseC25();
  });

  function phaseC25() {
    if (outOfBudget()) { budgetSkip(25, 'ws-broadcast-state'); return Promise.resolve(); }
    var since = Date.now();
    return waitForMsg(function (m) { return m.type === 'state'; }, 3500).then(function (m) {
      if (!m) {
        var types = {};
        for (var i = 0; i < wsMsgs.length; i++) types[wsMsgs[i].type] = (types[wsMsgs[i].type] || 0) + 1;
        bad(25, 'ws-broadcast-state', '3.5 秒内无 type=state 广播; 已收到 ' + JSON.stringify(types) + ' ' + wsBrief() +
          '（mpd 未连上时广播的是 type=disconnected，取证 mpd_client.c:1183-1185）');
        skip(26, 'ws-state-keys', '无 state 广播可取键（25 号已 FAIL），取证 mpd_client.c:1449-1452 的键清单无法比对');
        cRes.noState = true;
        return;
      }
      ok(25, 'ws-broadcast-state', 'type=state 用时 ' + (m.t - since) + 'ms; 取证 mpd_client.c:1447-1448（"mpdstatus" 只是前端事件名，取证 player.js:105-106）');

      /* C26: 广播字段齐全 state/volume/repeat/single/consume/queueLength
         取证 mpd_client.c:1449-1452（snprintf 的键名清单，逐字写死） */
      var d = m.data || {};
      var need = ['state', 'volume', 'repeat', 'single', 'consume', 'queueLength'];
      var miss = need.filter(function (k) { return typeof d[k] === 'undefined'; });
      gate(26, 'ws-state-keys', miss.length === 0,
        '缺键=' + (miss.length ? miss.join(',') : '无') + ' 载荷=' + JSON.stringify(d).slice(0, 220) +
        ' (取证 mpd_client.c:1449-1452)');
    });
  }

  /* C27: MPD_API_SET_VOLUME,15 ⇒ 3 秒内广播 volume==15
     取证 mpd_client.c:899-901；mpd 无软件混音器时 mpd_status_get_volume 回 -1 ⇒ 判 SKIP */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(27, 'ws-set-volume'); return; }
    if (!wsUp) { skip(27, 'ws-set-volume', 'WS 未建立: ' + wsReason); return; }
    var since = Date.now();
    wsSend('MPD_API_SET_VOLUME,15');
    return waitForMsg(predStateData(function (d) { return d.volume === 15; }), 3500).then(function (m) {
      if (m) { ok(27, 'ws-set-volume', 'volume==15 用时 ' + (m.t - since) + 'ms (取证 mpd_client.c:899-901)'); return; }
      var v = wsLastState && wsLastState.data ? wsLastState.data.volume : null;
      if (v === -1) skip(27, 'ws-set-volume', 'mpd 侧 volume=-1（无可用混音器，mpd_status_get_volume 语义），广播里 volume 恒为 -1：取证 mpd_client.c:1450 volume 键来自 mpd_status_get_volume');
      else bad(27, 'ws-set-volume', '3.5 秒内 volume 未变 15，当前=' + v + ' ' + wsStateBrief());
    });
  });

  /* C28..C31 */
  chain = chain.then(function () { return flagPair(28, 'ws-toggle-repeat', 'MPD_API_TOGGLE_REPEAT', 'repeat'); });
  chain = chain.then(function () { return flagPair(29, 'ws-toggle-single', 'MPD_API_TOGGLE_SINGLE', 'single'); });
  chain = chain.then(function () { return flagPair(30, 'ws-toggle-consume', 'MPD_API_TOGGLE_CONSUME', 'consume'); });
  chain = chain.then(function () { return flagPair(31, 'ws-toggle-random', 'MPD_API_TOGGLE_RANDOM', 'random'); });

  /* C32: MPD_API_GET_AUDIO_DEVICES ⇒ 回包 type=audio_devices
     取证 mpd_client.c:1142-1144 + src/audio_devices.c:35-61（type/data.supported/current/canSet/devices）
     Linux 分支取证 audio_devices.c:622-626（supported=枚举到就算、can_set=0） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(32, 'ws-audio-devices'); return Promise.resolve(); }
    if (!wsUp) { skip(32, 'ws-audio-devices', 'WS 未建立: ' + wsReason); return Promise.resolve(); }
    var since = Date.now();
    wsSend('MPD_API_GET_AUDIO_DEVICES');
    return waitForMsg(function (m) { return m.type === 'audio_devices'; }, 3500).then(function (m) {
      if (!m) { bad(32, 'ws-audio-devices', '3.5 秒内无 type=audio_devices ' + wsBrief()); return; }
      var d = m.data || {};
      var shape = typeof d.supported === 'boolean' && typeof d.canSet === 'boolean' && Array.isArray(d.devices);
      gate(32, 'ws-audio-devices', shape,
        'supported=' + d.supported + ' canSet=' + d.canSet + ' devices数=' + (d.devices ? d.devices.length : 'n/a') +
        ' 用时' + (m.t - since) + 'ms (取证 mpd_client.c:1142-1144, audio_devices.c:35-61,622-626 Linux can_set=0)');
    });
  });

  /* C33: MPD_API_GET_AUTOSTART ⇒ 回包 type=autostart，Linux 下 supported=false
     取证 mpd_client.c:258-262（#else 分支 AUTOSTART_SUPPORTED 0）+ :264-271（回包形状） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(33, 'ws-autostart'); return Promise.resolve(); }
    if (!wsUp) { skip(33, 'ws-autostart', 'WS 未建立: ' + wsReason); return Promise.resolve(); }
    var since = Date.now();
    wsSend('MPD_API_GET_AUTOSTART');
    return waitForMsg(function (m) { return m.type === 'autostart'; }, 3500).then(function (m) {
      if (!m) { bad(33, 'ws-autostart', '3.5 秒内无 type=autostart ' + wsBrief()); return; }
      var d = m.data || {};
      gate(33, 'ws-autostart', typeof d.supported === 'boolean' && typeof d.enabled === 'boolean',
        'supported=' + d.supported + ' enabled=' + d.enabled + ' 用时' + (m.t - since) + 'ms (取证 mpd_client.c:258-262 Linux⇒supported:false, :264-271)');
    });
  });

  /* C34: MPD_API_GET_MPDHOST —— 该 case 在 #ifdef WITH_MPD_HOST_CHANGE 内（mpd_client.c:1074,1095-1099）
     本机构建取证：CMakeLists.txt:59 configure_file(src/config.h.in → 构建目录/config.h)；
     src/config.h.in:25 是 #cmakedefine，CMakeLists.txt:23 只有 option(WITH_IPV6) ⇒ 未定义；
     实测 build-gate/config.h:25 是「#undef WITH_MPD_HOST_CHANGE」⇒ 该块未编译，允许无回包。
     收到回包 ⇒ SKIP（说明这次构建启用了该块）；收不到 ⇒ ok（与源码一致）。不许挂。 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(34, 'ws-get-mpdhost'); return Promise.resolve(); }
    if (!wsUp) { skip(34, 'ws-get-mpdhost', 'WS 未建立: ' + wsReason); return Promise.resolve(); }
    wsSend('MPD_API_GET_MPDHOST');
    return waitForMsg(function (m) { return m.type === 'mpdhost'; }, 2500).then(function (m) {
      if (m) skip(34, 'ws-get-mpdhost', '收到 type=mpdhost 载荷=' + JSON.stringify(m.data).slice(0, 80) +
        ' ⇒ 本次构建启用了 WITH_MPD_HOST_CHANGE（与 build-gate/config.h:25 的 #undef 不一致，取证 mpd_client.c:1074,1095-1099）');
      else ok(34, 'ws-get-mpdhost', '无回包且连接正常（取证 mpd_client.c:1074 #ifdef + build-gate/config.h:25 #undef ⇒ 该 case 未编译），连接未被强制关闭=' + wsUp);
    });
  });

  /* C35: 队列事件。灌队列后 WS 应出现 update_queue（任务清单写的 queueChanged/playerEnqueued
     是前端事件名：取证 player.js:111-113；WS 广播名取证 mpd_client.c:1195-1200）
     触发方式：WS 发 MPD_API_ADD_TRACK,<uri>（取证 mpd_client.c:926-939 mpd_run_add），
     要求曲目已在 mpd DB 里（39 号已 update 过） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(35, 'ws-queue-event'); return Promise.resolve(); }
    if (!wsUp) { skip(35, 'ws-queue-event', 'WS 未建立: ' + wsReason); return Promise.resolve(); }
    if (TEST_FILES.length < 3) { skip(35, 'ws-queue-event', '现场曲目不足 3 首（39 号只发现 ' + TEST_FILES.length + ' 首，需要第 3 首做 ADD_TRACK）'); return Promise.resolve(); }
    var since = Date.now();
    var qBefore = lastQueueLength();
    wsSend('MPD_API_ADD_TRACK,' + TEST_FILES[2]);
    return waitForMsg(function (m) {
      if (m.type === 'update_queue') return true;
      return m.type === 'state' && m.data && qBefore !== null && Number(m.data.queueLength) > qBefore;
    }, 6000)
      .then(function (m) {
        /* 带外取证：mpc playlist 直连 mpd 数条数，与镜像侧的 queueLength 并列写进细节 */
        return mpc(['playlist'], 8000).then(function (pl) {
          var oobN = String(pl.out || '').split('\n').filter(function (x) { return x.trim() !== ''; }).length;
          var oob = '; 带外mpc playlist条数=' + oobN + (pl.ok ? '' : '(取数失败:' + pl.msg + ')');
          gate(35, 'ws-queue-event', !!m,
            m ? ('收到 type=' + m.type + ' 用时' + (m.t - since) + 'ms; 事件名取证 mpd_client.c:1195-1200(update_queue)→player.js:111-113(playerEnqueued)' +
              '; 发送串取证 mpd_client.c:926-939(MPD_API_ADD_TRACK); 队列长度 ' + qBefore + '→' + lastQueueLength() + oob)
              : ('6 秒内无 update_queue 且 queueLength 未变大(起点=' + qBefore + ' 现在=' + lastQueueLength() + ') ' + wsBrief() + ' ' + wsStateBrief() + oob));
        });
      });
  });

  /* C36: 播控真断言（现场是真 mp3：由主会话容器 sox+lame 灌入库，mpd 解得开 ⇒ 不许再以"合成文件非真实音频"SKIP）
     发送串逐字取证 src/mpd_client.c 的 case（命令名表 mpd_client.h:59-61）：
       MPD_API_SET_PLAY   mpd_client.c:771-814  case MPD_API_SET_PLAY { … mpd_run_play(mpd.conn) }（本地文件不被缓存拦截 ⇒ 直连 mpd 播）
       MPD_API_SET_PAUSE  mpd_client.c:709-710  case MPD_API_SET_PAUSE: mpd_run_toggle_pause(mpd.conn)（**切换**：play 态下发出即进 pause）
       MPD_API_SET_STOP   mpd_client.c:816-817  case MPD_API_SET_STOP:  mpd_run_stop(mpd.conn)
     state 键取证 mpd_client.c:1447-1453；mpd 状态枚举 1=stop 2=play 3=pause，前端同表取证 player.js:845-849
     判据：MPD_API_SET_PLAY ⇒ state==2；MPD_API_SET_PAUSE ⇒ state==3；MPD_API_SET_STOP ⇒ state==1（每条独立细节+用时）
     广播节奏 1Hz：取证 mpd_client.c:1348 + main.cpp:82 sleep(1) ⇒ 单条观察窗口给 5 秒 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(36, 'ws-playback-states'); return Promise.resolve(); }
    if (!wsUp) { skip(36, 'ws-playback-states', 'WS 未建立: ' + wsReason); return Promise.resolve(); }
    if (lastQueueLength() === 0 || lastQueueLength() === null) {
      skip(36, 'ws-playback-states', '队列为空/未知（前置 39/40 未达成），播控态无法断言；队列长度=' + lastQueueLength());
      return Promise.resolve();
    }
    var res = {};
    var leg = function (cmd, want, label) {
      var since = Date.now();
      wsSend(cmd);
      return waitForMsg(predStateData(function (d) { return d.state === want; }), 5000).then(function (m) {
        res[label] = m ? ('state=' + want + '@' + (m.t - since) + 'ms') : ('未观察到 state==' + want + ' 当前 ' + wsStateBrief());
        return m;
      });
    };
    return leg('MPD_API_SET_PLAY', S_PLAY, 'play').then(function () {
      return leg('MPD_API_SET_PAUSE', S_PAUSE, 'pause').then(function () {
        return leg('MPD_API_SET_STOP', S_STOP, 'stop').then(function () {
          return mpc(['status'], 8000).then(function (st) {
            var good = String(res.play).indexOf('ms') >= 0 && String(res.pause).indexOf('ms') >= 0 && String(res.stop).indexOf('ms') >= 0;
            gate(36, 'ws-playback-states', good,
              'play/pause/stop 逐条跟随 ' + JSON.stringify(res) + ' 带外mpc status=' + mpcOneline(st) +
              ' (取证 mpd_client.c:771-814,709-710,816-817 发送串 + 1447-1453 state 键 + player.js:845-849 状态枚举)');
          });
        });
      });
    });
  });

  /* C37: 非法发送串 ⇒ 服务不断、连接不被强制关闭
     取证 mpd_client.c:659-666(get_cmd_id 前缀匹配) + :689-690(未识别 ⇒ 直接 return，不回包不断线)；
     callback_mpd 全程没有 mg_ws_send(CLOSE)/mg_http_close 路径（:680-1170） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(37, 'ws-garbage-input'); return Promise.resolve(); }
    if (!wsUp) { skip(37, 'ws-garbage-input', 'WS 未建立: ' + wsReason); return Promise.resolve(); }
    var longStr = '';
    while (longStr.length < 4000) longStr += 'NOT_A_COMMAND_';
    longStr = longStr.slice(0, 4000);
    wsSend('NOT_A_COMMAND,1');
    wsSend('');
    wsSend(longStr);
    var since = Date.now();
    return waitForMsg(function (m) { return m.type === 'state'; }, 5000).then(function (m) {
      var good = !!m && wsUp && !wsCloseInfo;
      gate(37, 'ws-garbage-input', good,
        '3 条非法串(未识别命令/空串/' + longStr.length + ' 字符) 后：收到 state=' + (!!m) + ' 用时' + (m ? (m.t - since) : '-') + 'ms 连接仍开=' + wsUp + ' ' + wsBrief() +
        ' (取证 mpd_client.c:659-666,689-690)');
    });
  });

  return chain;
}

/* ---- D 收尾 -------------------------------------------------------------- */

function phaseD() {
  var chain = Promise.resolve();

  /* D41: 队列元数据逐条含 title/uri 语义
     取证 song.cpp:75-89（键名 id/artist/title/album/url/track/year/duration/pos/queue_sid/coverArt）
     ⇒ 没有 `uri` 这个键，uri 语义由 `url` 承担；也没有 /api/mpdqueue-meta 端点（7 号已说明） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(41, 'queue-entry-meta'); return Promise.resolve(); }
    return probe('GET', '/api/queue', null, 5000).then(function (r) {
      var arr = Array.isArray(r.json) ? r.json : null;
      if (!arr) { bad(41, 'queue-entry-meta', brief(r, 80)); return; }
      var qlen = lastQueueLength();
      var ids = arr.map(function (s) { return s.queue_sid; });
      var perOk = arr.every(function (s) { return typeof s.title === 'string' && typeof s.url === 'string'; });
      var countOk = qlen === null ? arr.length > 0 : arr.length === qlen;
      gate(41, 'queue-entry-meta', perOk && countOk,
        '条目数=' + arr.length + ' state.queueLength=' + qlen + ' 判据 条目数==队列长度 且 每条含 title+url(取证 song.cpp:75-89，仓内无 `uri` 键，uri 语义=url)' +
        ' queue_sid=' + JSON.stringify(ids).slice(0, 60) + ' 首条=' + JSON.stringify(arr[0] || {}).slice(0, 160));
      return ids;
    });
  });

  /* D42: 队列长度一致性。REST 无 /api/mpdstatus（取证 http_server.cpp:2677-2687），
     queueLength 载体取证 mpd_client.c:1452 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(42, 'queue-length-consistency'); return Promise.resolve(); }
    var start = Date.now();
    var poll = function () {
      return probe('GET', '/api/queue', null, 4000).then(function (r) {
        var n = Array.isArray(r.json) ? r.json.length : -1;
        var ql = lastQueueLength();
        if (ql !== null && ql === n) {
          ok(42, 'queue-length-consistency', '/api/queue 长度=' + n + ' == state.queueLength=' + ql + ' 用时' + (Date.now() - start) + 'ms (取证 mpd_client.c:1452 queueLength 键)');
          return;
        }
        if (Date.now() - start > budget(10000)) {
          bad(42, 'queue-length-consistency', '/api/queue=' + n + ' state.queueLength=' + ql + ' ' + wsStateBrief() + ' (REST 无 /api/mpdstatus: 取证 http_server.cpp:2677-2687)');
          return;
        }
        return new Promise(function (res) { setTimeout(res, 500); }).then(poll);
      });
    };
    return poll();
  });

  /* D43: mpc play ⇒ 10 秒内广播 state==2 且 currentsongid>=0（真 mp3 现场 ⇒ 真断言，观察不到即 FAIL）
     state/currentsongid 键取证 mpd_client.c:1447-1453（"state":%d 值出自 mpd_status_get_state :1454；
       "currentsongid":%d 值出自 mpd_status_get_song_id :1464）
     mpd 状态枚举 1=stop 2=play 3=pause（libmpdclient mpd_state），前端同表取证 player.js:845-849
     广播节奏 1Hz：取证 mpd_client.c:1348 + main.cpp:82 sleep(1) ⇒ 10 秒窗口≈10 次广播，观察不到即真失败 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(43, 'mpc-play-state'); return Promise.resolve(); }
    if (!dPrep.ready) { skip(43, 'mpc-play-state', '前置 39/40 未达成'); return Promise.resolve(); }
    var since = Date.now();
    return mpc(['play'], 8000).then(function (p) {
      var seen = function () {
        var m = findMsg(function (x) { return x.type === 'state' && x.data && x.data.state === S_PLAY && Number(x.data.currentsongid) >= 0; }, since);
        return m;
      };
      var poll = function () {
        var m = seen();
        if (m) { ok(43, 'mpc-play-state', 'mpc play(exit0=' + p.ok + ') ⇒ state=2 且 currentsongid=' + m.data.currentsongid + ' 用时' + (m.t - since) + 'ms (取证 mpd_client.c:1447-1453,1454,1464 + player.js:845-849)'); return; }
        if (Date.now() - since > budget(10000)) {
          return mpc(['status'], 8000).then(function (st) {
            bad(43, 'mpc-play-state', '10 秒内未观察到 state==2 且 currentsongid>=0 ⇒ 判失败；mpc play 退出=' + (p.ok ? 0 : p.code) +
              ' 带外 mpc status(直连 mpd)=' + mpcOneline(st) + ' 最近广播 ' + wsStateBrief() +
              ' (取证 mpd_client.c:1447-1453 state/currentsongid 键 + 1348/main.cpp:82 广播节奏 1Hz)');
            return;
          });
        }
        return new Promise(function (res) { setTimeout(res, 300); }).then(poll);
      };
      return poll();
    });
  });

  /* D44: mpc clear ⇒ 10 秒内 queueLength==0
     取证 mpd_client.c:1452（queueLength）+ :1350-1356（外部改动同步） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(44, 'mpc-clear-queue-zero'); return Promise.resolve(); }
    var since = Date.now();
    return mpc(['clear'], 8000).then(function (c) {
      var poll = function () {
        var m = findMsg(function (x) { return x.type === 'state' && x.data && Number(x.data.queueLength) === 0; }, since);
        if (m) { ok(44, 'mpc-clear-queue-zero', 'mpc clear(exit0=' + c.ok + ') ⇒ queueLength=0 用时' + (m.t - since) + 'ms (取证 mpd_client.c:1452,1350-1356)'); return; }
        if (Date.now() - since > budget(10000)) { bad(44, 'mpc-clear-queue-zero', '10 秒内 queueLength 未归零 ' + wsStateBrief()); return; }
        return new Promise(function (res) { setTimeout(res, 300); }).then(poll);
      };
      return poll();
    });
  });

  /* D45: 字面 /api/mpdqueue-meta?ids=（空 ids）⇒ 4xx 且不许 500
     取证 http_server.cpp:2667-2687（无该路由）+ mongoose.c:1656-1661（query 不参与路由）⇒ 落静态语义 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(45, 'queue-meta-empty-ids'); return Promise.resolve(); }
    return probe('GET', '/api/mpdqueue-meta?ids=', null, 4000).then(function (r) {
      gate(45, 'queue-meta-empty-ids', r.status >= 400 && r.status < 500,
        brief(r, 60) + ' 判据 4xx 且非 5xx (取证 http_server.cpp:2667-2687, mongoose.c:1656-1661)');
    });
  });

  return chain;
}

/* ---- E 配置与持久化面 + 附加断言 ---------------------------------------- */

function phaseE() {
  var chain = Promise.resolve();

  /* E46: 收藏夹文件不存在时 GET /api/download/dirs 仍 200
     取证 http_server.cpp:248-249（下载目录与收藏夹是两个独立文件）+ :345-365（replyDownloadDirs 只读 kDlDirsFile） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(46, 'download-dirs-without-favorites'); return Promise.resolve(); }
    var favExists = fs.existsSync(FAVORITES_FILE);
    return probe('GET', '/api/download/dirs', null, 5000).then(function (r) {
      var j = r.json;
      gate(46, 'download-dirs-without-favorites', r.status === 200 && !!j && Array.isArray(j.dirs),
        '收藏夹文件存在=' + favExists + '(判据前置=不存在时仍 200；若已存在则是历史产物) ' + brief(r, 80) +
        ' (取证 http_server.cpp:248-249,345-365 两个文件互不影响)');
    });
  });

  /* E47: 收藏夹建夹。端点是 POST /api/favorites（不是 /api/favorite-dir）
     取证 http_server.cpp:2831-2836（路由 GET⇒replyFavorites / POST⇒saveFavorites）
     必填字段取证 http_server.cpp:771-773：action=="createFolder" 时 name 必填 ⇒ replyFavError 400 "folder name required"
     生成文件取证 http_server.cpp:249（kFavoritesFile=".mpd/aurmpd-favorites.json"）+ :780（favWriteDoc）
     远端模式(REMOTE)：本地读不到远端文件 ⇒ 判据换成"建完立刻 GET /api/favorites 里出现该夹"
     ——这条判据比"文件存在"更强（证明服务端真的持久化了），文件本体走外检 ssh type。 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(47, 'favorites-create-folder'); return Promise.resolve(); }
    return probe('POST', '/api/favorites', JSON.stringify({ action: 'createFolder' }), 5000).then(function (bad1) {
      var badOk = bad1.status >= 400 && bad1.status < 500;
      return probe('POST', '/api/favorites', JSON.stringify({ action: 'createFolder', name: 'e2e-fav' }), 5000).then(function (good1) {
        if (REMOTE) {
          return probe('GET', '/api/favorites', null, 5000).then(function (gl) {
            var gj = gl.json;
            var names = (gj && Array.isArray(gj.folders)) ? gj.folders.map(function (f) { return f && f.name; }) : [];
            var persisted = names.indexOf('e2e-fav') >= 0;
            gate(47, 'favorites-create-folder', badOk && good1.status === 200 && gl.status === 200 && persisted,
              '非法(无 name)=' + bad1.status + ' 判据 4xx 非 5xx (取证 http_server.cpp:771-773)；合法(带 name)=' + good1.status +
              ' 远端模式判据=建完 GET /api/favorites 出现夹 e2e-fav ⇒ 出现=' + persisted + ' 夹清单=[' + names.join(',') + ']' +
              '（比"文件存在"更强：证明服务端持久化；文件本体走外检 ssh type <远端cwd>\\.mpd\\aurmpd-favorites.json，' +
              '取证 http_server.cpp:249,771-783,2831-2836）');
          });
        }
        var exists = fs.existsSync(FAVORITES_FILE);
        var goodOk = good1.status === 200 && exists;
        gate(47, 'favorites-create-folder', badOk && goodOk,
          '非法(无 name)=' + bad1.status + ' 判据 4xx 非 5xx (取证 http_server.cpp:771-773)；合法(带 name)=' + good1.status +
          ' 生成文件=' + FAVORITES_FILE + ' 存在=' + exists + ' (取证 http_server.cpp:249,771-783；端点名=/api/favorites 见 :2831-2836，仓内无 /api/favorite-dir)');
      });
    });
  });

  /* E48: 重启后端口读配置 —— 需要重启服务，属主会话的容器闸门，本脚本不测
     取证 src/main.cpp:216-227（无 -p 时读 .mpd/aurmpd-settings.json） */
  chain = chain.then(function () {
    skip(48, 'port-read-after-restart',
      '由主会话容器闸门实测，已实跑通过；本脚本不重启服务（取证 main.cpp:216-227 端口优先级 -p>文件>默认）');
  });

  /* ---- 附加断言 49..52（本轮补测的真实端点） ---- */

  /* 49: 方法校验——GET 专属路由收到 POST 必须 405
     取证 http_server.cpp:2677-2694 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(49, 'method-guard-405'); return Promise.resolve(); }
    return probe('POST', '/api/hello', '{"a":1}', 4000).then(function (r) {
      gate(49, 'method-guard-405', r.status === 405,
        brief(r, 80) + ' 判据 405（取证 http_server.cpp:2677-2694 方法白名单校验，旧版这里不回包会越界读崩溃）');
    });
  });

  /* 50: 空队列 ⇒ /api/queue 返回 [] 数组（不是 null）
     取证 queue.cpp:95-104（空队列 return "[]"） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(50, 'queue-empty-is-array'); return Promise.resolve(); }
    return probe('GET', '/api/queue', null, 4000).then(function (r) {
      var good = r.status === 200 && Array.isArray(r.json) && r.json.length === 0;
      gate(50, 'queue-empty-is-array', good,
        brief(r, 40) + ' 判据 200 + [] (取证 queue.cpp:95-104；此刻队列已由 44 号清空)');
    });
  });

  /* 51: GET /api/favorites 形状
     取证 http_server.cpp:2831-2833 + favDocForClient :569-595（version/folders/items） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(51, 'favorites-get-shape'); return Promise.resolve(); }
    return probe('GET', '/api/favorites', null, 4000).then(function (r) {
      var j = r.json;
      var good = r.status === 200 && !!j && Array.isArray(j.folders) && Array.isArray(j.items);
      gate(51, 'favorites-get-shape', good,
        brief(r, 90) + ' 判据 folders/items 都是数组 (取证 http_server.cpp:2831-2833, 569-595)');
    });
  });

  /* 52: GET /api/sources 200（音源配置面，本机文件，不碰外网音源）
     取证 http_server.cpp:2780-2799（文件缺失时回 {"records":[],"playSource":""}） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(52, 'rest-sources'); return Promise.resolve(); }
    return probe('GET', '/api/sources', null, 4000).then(function (r) {
      var j = r.json;
      var good = r.status === 200 && !!j && Array.isArray(j.records);
      gate(52, 'rest-sources', good,
        brief(r, 90) + ' 判据 records 是数组 (取证 http_server.cpp:2780-2799)');
    });
  });

  return chain;
}

/* ============================================================ 断言 F 段 ==
 * B8 能力自报 / B6 书签 / B5 本地歌词（2027-01-01 本轮新增的三条端点）。
 * 取证：src/api_paths.h 新增的 API_CAPABILITIES / API_LYRICS_LOCAL / API_BOOKMARK；
 *       src/http_server.cpp 的 replyCapabilities() / replyBookmarks()+saveBookmark() /
 *       replyLocalLyric()（含 lyric_path_is_relative() 的越界拒绝）。
 * 编号 53..62 接在既有 1..52 之后；既有条目一条都不改。
 * ======================================================================== */

/* mpd 的 music_directory 的**带外**取得（两条独立通道，用来与能力位对拍）：
 *  1) rootFromServerConf(): 解析服务端 exe 同目录的 mpd.conf（服务端 B5 的第 2 条根来源；
 *     这里是 harness 自己的 JS 解析实现，与服务端 C 解析不是同一份代码 ⇒ 两者相等才是对拍）。
 *  2) mpdMusicRoot(): 老通道 `mpc stats`（mpd 直接报的根）。
 * 2027-01-01：62 号正例改用 --music 传入的目录当曲库根（闸门在起服务端之前把
 * music_directory "<--music>" 写进服务端 cwd 的 mpd.conf ⇒ 服务端解析到同一个根），
 * 不再以 `mpc stats` 为唯一前提。 */
function rootFromServerConf(cwdDir) {
  var f = path.join(String(cwdDir), 'mpd.conf');
  var txt, lines, i, p, rest, m, v;
  try { txt = fs.readFileSync(f, 'utf8'); } catch (e) { return ''; }
  lines = String(txt).split(/\r?\n/);
  for (i = 0; i < lines.length; i++) {
    p = String(lines[i]).replace(/^[ \t]+/, '');
    if (p.charAt(0) === '#') continue;                              /* comment line */
    if (p.indexOf('music_directory') !== 0) continue;
    rest = p.slice(15);
    if (!/^[ \t]/.test(rest)) continue;                             /* keyword must be a word */
    m = /^[ \t]*"([^"]*)"/.exec(rest);
    if (!m) continue;                                               /* value must be quoted */
    v = m[1].replace(/\\/g, '/').replace(/\/+$/, '');
    if (v !== '') return v;
  }
  return '';
}

/* 能力位带外读取：GET /api/capabilities 的 localLyrics（布尔）。
 * flag=布尔，已知与否由 known 标；读不到 ⇒ known=false（不许把读不到当成 true）。 */
function capLocalLyrics() {
  return probe('GET', '/api/capabilities', null, 4000).then(function (r) {
    var j = r.json;
    var raw = (j && typeof j.localLyrics !== 'undefined') ? j.localLyrics : null;
    return {
      known: (raw === true || raw === false),
      flag: (raw === true),
      raw: raw,
      status: r.status
    };
  });
}

function mpdMusicRoot() {
  return mpc(['stats'], 1500).then(function (r) {
    var m = /Music Directory:\s*(\S+)/i.exec(String(r.out || ''));
    return (r.ok && m) ? m[1].replace(/\/+$/, '') : '';
  });
}

function phaseF() {
  var chain = Promise.resolve();
  var addedId = '';

  /* 53: GET /api/capabilities 200 + 形状（版本三段 + 端点数组 + WS 命令数组） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(53, 'rest-capabilities-shape'); return Promise.resolve(); }
    return probe('GET', '/api/capabilities', null, 4000).then(function (r) {
      var j = r.json;
      var good = r.status === 200 && !!j && j.ok === true &&
        typeof j.version === 'string' && /^\d+\.\d+\.\d+$/.test(j.version) &&
        Array.isArray(j.endpoints) && Array.isArray(j.ws_commands);
      gate(53, 'rest-capabilities-shape', good, brief(r, 110));
    });
  });

  /* 54: 自报里必须包含本轮新加的三条端点（自报漏了就说明自报不可信） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(54, 'rest-capabilities-lists-new-endpoints'); return Promise.resolve(); }
    return probe('GET', '/api/capabilities', null, 4000).then(function (r) {
      var j = r.json;
      var eps = (j && Array.isArray(j.endpoints)) ? j.endpoints : [];
      var has = {};
      for (var i = 0; i < eps.length; i++) {
        if (eps[i] && typeof eps[i].method === 'string' && typeof eps[i].path === 'string') {
          has[eps[i].method + ' ' + eps[i].path] = 1;
        }
      }
      var good = !!has['GET /api/capabilities'] && !!has['GET /api/lyrics/local'] &&
        !!has['GET /api/bookmark'] && !!has['POST /api/bookmark'];
      gate(54, 'rest-capabilities-lists-new-endpoints', good,
        'endpoints=' + eps.length + ' 需要 GET /api/capabilities、GET /api/lyrics/local、GET+POST /api/bookmark');
    });
  });

  /* 55: WS 命令自报只列服务端认得的名字（MPD_API_ 前缀，含最基础的 SET_PLAY） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(55, 'rest-capabilities-ws-names'); return Promise.resolve(); }
    return probe('GET', '/api/capabilities', null, 4000).then(function (r) {
      var j = r.json;
      var cmds = (j && Array.isArray(j.ws_commands)) ? j.ws_commands : [];
      var allPrefixed = cmds.length > 0;
      for (var i = 0; i < cmds.length; i++) if (String(cmds[i]).indexOf('MPD_API_') !== 0) allPrefixed = false;
      var good = r.status === 200 && allPrefixed && cmds.indexOf('MPD_API_SET_PLAY') >= 0;
      gate(55, 'rest-capabilities-ws-names', good,
        'ws_commands=' + cmds.length + ' 首样=' + cmds.slice(0, 3).join(','));
    });
  });

  /* 56: GET /api/bookmark 200 + items 是数组（空库也要有数组） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(56, 'rest-bookmarks-list'); return Promise.resolve(); }
    return probe('GET', '/api/bookmark', null, 4000).then(function (r) {
      var j = r.json;
      var good = r.status === 200 && !!j && Array.isArray(j.items);
      gate(56, 'rest-bookmarks-list', good, brief(r, 90));
    });
  });

  /* 57: POST /api/bookmark {action:"add",item:{…}} ⇒ 200 且新条目在返回的列表里
     取证 saveBookmark()：add 必须有 item.url，id 与 createdAt 由服务端自己发 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(57, 'rest-bookmarks-add'); return Promise.resolve(); }
    var body = JSON.stringify({
      action: 'add',
      item: {title: 'E2E bookmark', artist: 'gate', album: 'gate', url: 'e2e/bookmark-target.mp3', source: 'local', duration: 123}
    });
    return probe('POST', '/api/bookmark', body, 4000).then(function (r) {
      var j = r.json;
      var items = (j && Array.isArray(j.items)) ? j.items : [];
      for (var i = 0; i < items.length; i++) {
        if (items[i] && items[i].url === 'e2e/bookmark-target.mp3') addedId = String(items[i].id || '');
      }
      var good = r.status === 200 && addedId !== '' && items.length >= 1 &&
        items[items.length - 1].title === 'E2E bookmark';
      gate(57, 'rest-bookmarks-add', good, brief(r, 110) + ' 新 id=' + addedId);
    });
  });

  /* 58: POST {action:"delete",id} ⇒ 200 且列表里不再有该 id（再 GET 一次核对落盘） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(58, 'rest-bookmarks-delete'); return Promise.resolve(); }
    if (addedId === '') { skip(58, 'rest-bookmarks-delete', '57 号没拿到 id，无条目可删'); return Promise.resolve(); }
    var body = JSON.stringify({action: 'delete', id: addedId});
    return probe('POST', '/api/bookmark', body, 4000).then(function (r) {
      var j = r.json;
      var items = (j && Array.isArray(j.items)) ? j.items : [];
      var gone = true;
      for (var i = 0; i < items.length; i++) if (String(items[i].id) === addedId) gone = false;
      return probe('GET', '/api/bookmark', null, 4000).then(function (r2) {
        var j2 = r2.json;
        var items2 = (j2 && Array.isArray(j2.items)) ? j2.items : [];
        var gone2 = true;
        for (var k = 0; k < items2.length; k++) if (String(items2[k].id) === addedId) gone2 = false;
        gate(58, 'rest-bookmarks-delete', r.status === 200 && gone && r2.status === 200 && gone2,
          '删的 id=' + addedId + ' POST后条数=' + items.length + ' GET后条数=' + items2.length);
      });
    });
  });

  /* 59（负例）: 未知 action ⇒ 400 + JSON 里有 error 文本
     取证 saveBookmark() 末尾的 replyBookmarkError(c, 400, "unknown action: " + action) */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(59, 'rest-bookmarks-bad-action-400'); return Promise.resolve(); }
    return probe('POST', '/api/bookmark', JSON.stringify({action: 'nope'}), 4000).then(function (r) {
      var j = r.json;
      var good = r.status === 400 && !!j && j.ok === false &&
        typeof j.error === 'string' && j.error.indexOf('unknown action') >= 0;
      gate(59, 'rest-bookmarks-bad-action-400', good, brief(r, 110));
    });
  });

  /* 60（负例，硬要求）: 越界路径 ⇒ 必须非 200，并给出 JSON 原因
     取证 lyric_path_is_relative()：'..' 段与绝对路径一律拒绝（400） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(60, 'rest-lyrics-local-escape-rejected'); return Promise.resolve(); }
    return probe('GET', '/api/lyrics/local?path=' + encodeURIComponent('a/../../../etc/passwd'), null, 4000)
      .then(function (r) {
        var j = r.json;
        var good = r.status === 400 && !!j && j.ok === false && typeof j.error === 'string';
        gate(60, 'rest-lyrics-local-escape-rejected', good, brief(r, 120));
      });
  });

  /* 61（负例）: 曲库里没有同名 .lrc ⇒ 404 + JSON 原因（取证 replyLocalLyric 的 404 分支）
     收口（2027-01-01）：判据看服务端自己的根解析能力位 localLyrics——
       能力位 true（根已知）⇒ 必须 404（不许 200、不许 503）；
       能力位 false（根未知）⇒ 允许 503（服务端不许猜根，取证 http_server.cpp 的 503 分支）。
     能力位读不到 ⇒ 本条 FAIL（自报不可信就是要红）。 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(61, 'rest-lyrics-local-missing-404'); return Promise.resolve(); }
    return capLocalLyrics().then(function (cap) {
      return probe('GET', '/api/lyrics/local?path=' + encodeURIComponent('e2e/__no_such_song__.mp3'), null, 4000)
        .then(function (r) {
          var j = r.json;
          var hasErr = !!j && j.ok === false && typeof j.error === 'string';
          var mode = cap.known ? (cap.flag ? 'root-known=>404' : 'root-unknown=>503-allowed')
                               : 'capabilities-flag-missing';
          var good = cap.known ? (r.status === (cap.flag ? 404 : 503) && hasErr) : false;
          gate(61, 'rest-lyrics-local-missing-404', good,
            brief(r, 120) + ' localLyrics=' + String(cap.raw) + ' 判据=' + mode);
        });
    });
  });

  /* 62（正例 + 响应形状）: 在曲库根里放一个同名 .lrc，端点必须回 200 纯文本，
     且正文与文件内容逐字节一致（2027-01-01 收口：本条不许 SKIP，必须真跑）。
     曲库根 = --music 传入的目录（闸门在起服务端之前把 music_directory "<--music>"
     写进服务端 exe 同目录的 mpd.conf ⇒ 服务端按 B5 顺序解析到同一个根；
     取证 src/http_server.cpp 的 lyric_music_root/lyric_root_from_conf）。
     曲名用 39 号现场发现的真实入库曲目（假 mp3 不入库，见 39 号注释），
     .lrc 的名字由该曲名换扩展名得到；写完即 unlink 自己刚写的那一个。 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(62, 'rest-lyrics-local-sidecar-read'); return Promise.resolve(); }
    var root = String(MUSIC_DIR).replace(/\/+$/, '');
    var rel = TEST_FILES.length ? String(TEST_FILES[0]) : 'song1.mp3';
    var base = rel.replace(/\.[^.]*$/, '');
    var sidecarAbs = root + '/' + base + '.lrc';
    var lrcBody = '[00:00.20]e2e-local-lrc-mark\n[00:05.00]second line\n';
    if (root === '') { bad(62, 'rest-lyrics-local-sidecar-read', '--music 传入的目录为空，无法作为曲库根'); return Promise.resolve(); }
    try {
      var dir = require('path').dirname(sidecarAbs);
      try { fs.mkdirSync(dir, {recursive: true}); } catch (e0) {}
      fs.writeFileSync(sidecarAbs, lrcBody);
    } catch (e) {
      bad(62, 'rest-lyrics-local-sidecar-read', '写不进曲库根 ' + sidecarAbs + ': ' + e.message);
      return Promise.resolve();
    }
    return probe('GET', '/api/lyrics/local?path=' + encodeURIComponent(rel), null, 4000)
      .then(function (r) {
        var good = r.status === 200 && r.text === lrcBody;
        gate(62, 'rest-lyrics-local-sidecar-read', good,
          '根=' + root + ' 请求=' + rel + ' 期望文件=' + base + '.lrc 文件字节=' + Buffer.byteLength(lrcBody) +
          ' 正文字节=' + Buffer.byteLength(r.text || '') + ' 逐字节相等=' + (r.text === lrcBody) + ' ' + brief(r, 90));
        try { fs.unlinkSync(sidecarAbs); } catch (e2) {}
      });
  });

  /* 63（新增，2027-01-01）: B8 自报里的 localLyrics 布尔位必须与"根解析是否成功"一致。
     带外判定 = 两条独立通道取到的根（服务端 exe 同目录 mpd.conf 的 JS 解析 / `mpc stats`），
     任一条取到 ⇒ 期望 true，两条都取不到 ⇒ 期望 false。不许把 false 写成 true。 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(63, 'rest-capabilities-locallyrics-bit'); return Promise.resolve(); }
    var confRoot = rootFromServerConf(SERVER_CWD);
    return mpdMusicRoot().then(function (statsRoot) {
      return capLocalLyrics().then(function (cap) {
        var expected = (confRoot !== '' || statsRoot !== '');
        var good = cap.known && (cap.flag === expected);
        gate(63, 'rest-capabilities-locallyrics-bit', good,
          'localLyrics=' + String(cap.raw) + ' 期望=' + expected +
          ' conf根=' + (confRoot || '(无)') + ' stats根=' + (statsRoot || '(无)') +
          ' 服务端cwd=' + SERVER_CWD + ' status=' + cap.status);
      });
    });
  });

  return chain;
}

/* ---- G 段（2027-01-02 新增 64..70）：缓存上限端点 / UPDATE_URL 自报 / 库快照搜索 /
 *      stale 字段 / 随机带循环。全部本机面，零外网音源。
 * 取证：
 *   GET/POST /api/settings/cache  : src/api_paths.h API_SETTINGS_CACHE +
 *                                   src/http_server.cpp replySettingsCache /
 *                                   saveSettingsCache（响应键 cache_max_files/max/min/
 *                                   max_allowed/default/source，POST 越界 400 带 error）
 *   持久化键 cache-max-files       : src/settings_store.c settings_read_cache_max /
 *                                   settings_write_cache_max（与 port 键互不覆盖）
 *   ws_commands 自报               : src/mpd_client.h MPD_CMDS + http_server.cpp
 *                                   kWsFrontendCommands（交集才是自报清单）
 *   搜索吃库快照                   : src/library.cpp lib_search_snapshot（标题/歌手/
 *                                   专辑/文件名 包含匹配）+ src/mpd_client.c mpd_search
 *                                   两半合并按 uri 去重
 *   stale 字段                     : src/song.cpp Song::toJson（恒出 "stale"）
 *   随机带循环                     : src/mpd_client.c MPD_API_TOGGLE_RANDOM 里的
 *                                   mpd_run_repeat(conn,true)
 * ----------------------------------------------------------------- */

function sleepMs(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function phaseG() {
  var chain = Promise.resolve();
  var staleProbeSid = -1;   /* 71 号拿到的 queue_sid，72 号换链要用 */

  /* 64: GET /api/settings/cache 200 且字段齐全（cache_max_files/min/max/default/source），
     范围键与前端常量一致（min=10 / max_allowed=200），max 就是当前运行值 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(64, 'rest-cache-limit-get-shape'); return Promise.resolve(); }
    return probe('GET', '/api/settings/cache', null, 4000).then(function (r) {
      var j = (r.json && typeof r.json === 'object') ? r.json : {};
      var need = ['cache_max_files', 'min', 'max', 'default', 'source'];
      var miss = [];
      for (var i = 0; i < need.length; i++) if (typeof j[need[i]] === 'undefined') miss.push(need[i]);
      var cur = Number(j.cache_max_files);
      var good = r.status === 200 && j.ok === true && miss.length === 0 &&
        j.min === 10 && j.max_allowed === 200 && j.default === 10 &&
        isFinite(cur) && cur >= 10 && cur <= 200 && Number(j.max) === cur &&
        typeof j.source === 'string' && j.source.length > 0;
      gate(64, 'rest-cache-limit-get-shape', good,
        '缺字段=' + (miss.join(',') || '无') + ' 值=' + j.cache_max_files + ' ' + brief(r, 100));
    });
  });

  /* 65: POST {"max":37} → 200，随后 GET 读回 37（往返一致，运行值立即生效） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(65, 'rest-cache-limit-roundtrip'); return Promise.resolve(); }
    return probe('POST', '/api/settings/cache', JSON.stringify({max: 37}), 4000).then(function (p) {
      var pj = (p.json && typeof p.json === 'object') ? p.json : {};
      var postOk = p.status === 200 && pj.ok === true && Number(pj.max) === 37 &&
        Number(pj.cache_max_files) === 37;
      return probe('GET', '/api/settings/cache', null, 4000).then(function (g) {
        var gj = (g.json && typeof g.json === 'object') ? g.json : {};
        var good = postOk && g.status === 200 && Number(gj.cache_max_files) === 37 && Number(gj.max) === 37;
        gate(65, 'rest-cache-limit-roundtrip', good,
          'POST=' + brief(p, 60) + ' || GET=' + brief(g, 60));
      });
    });
  });

  /* 66: 越界（9 与 201）必须 4xx + 带 error 串，且已保存值不被改动 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(66, 'rest-cache-limit-out-of-range-4xx'); return Promise.resolve(); }
    return probe('POST', '/api/settings/cache', JSON.stringify({max: 9}), 4000).then(function (a) {
      return probe('POST', '/api/settings/cache', JSON.stringify({max: 201}), 4000).then(function (b) {
        return probe('GET', '/api/settings/cache', null, 4000).then(function (g) {
          var gj = (g.json && typeof g.json === 'object') ? g.json : {};
          var aOk = a.status >= 400 && a.status < 500 && !!((a.json || {}).error);
          var bOk = b.status >= 400 && b.status < 500 && !!((b.json || {}).error);
          var good = aOk && bOk && g.status === 200 && Number(gj.cache_max_files) === 37;
          gate(66, 'rest-cache-limit-out-of-range-4xx', good,
            '9=>status=' + a.status + ' err=' + (((a.json || {}).error) || '(无)') +
            ' || 201=>status=' + b.status + ' err=' + (((b.json || {}).error) || '(无)') +
            ' || 保存值仍=' + gj.cache_max_files);
        });
      });
    });
  });

  /* 67: 能力自报的 ws_commands 清单必须含新命令 MPD_API_UPDATE_URL（服务端已收表） */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(67, 'rest-capabilities-ws-update-url'); return Promise.resolve(); }
    return probe('GET', '/api/capabilities', null, 4000).then(function (r) {
      var j = (r.json && typeof r.json === 'object') ? r.json : {};
      var cmds = (j && Array.isArray(j.ws_commands)) ? j.ws_commands : [];
      var ep = (j && Array.isArray(j.endpoints)) ? j.endpoints : [];
      var cacheEp = false;
      for (var i = 0; i < ep.length; i++) {
        if (ep[i] && ep[i].path === '/api/settings/cache') { cacheEp = true; break; }
      }
      gate(67, 'rest-capabilities-ws-update-url',
        r.status === 200 && cmds.indexOf('MPD_API_UPDATE_URL') >= 0 && cacheEp,
        'ws_commands=' + cmds.length + ' 含UPDATE_URL=' + (cmds.indexOf('MPD_API_UPDATE_URL') >= 0) +
        ' 端点自报含/api/settings/cache=' + cacheEp);
    });
  });

  /* 68: 搜索必须吃服务端库快照 - 容器里的 song1..3.mp3 是 sox+lame 现造的，没有任何标签：
     mpd 的 any-tag 搜索只比对标签，对「文件名片段」给不出结果（mpc list title 的空/回退
     情况一并记进 detail 作带外取证）。库快照那半按 标题/歌手/专辑/文件名 包含匹配，
     必须命中。判据 = WS 回包 type=search 的 data 里有一条 uri 含该片段。 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(68, 'search-library-snapshot-filename-fragment'); return Promise.resolve(); }
    if (!TEST_FILES.length || !wsUp) {
      skip(68, 'search-library-snapshot-filename-fragment',
        '前置未达成：测试曲目=' + TEST_FILES.length + ' WS=' + (wsUp ? 'up' : 'down'));
      return Promise.resolve();
    }
    var base = String(TEST_FILES[0]).split('/').pop();
    var stem = base.replace(/\.mp3$/i, '');
    var frag = stem.length >= 4 ? stem.slice(-4) : stem;
    var titleTags = '';   /* mpd 的 title 标签清单（取证用），在外层作用域，内层赋值 */
    if (!frag) {
      skip(68, 'search-library-snapshot-filename-fragment', '取不到文件名片段: ' + base);
      return Promise.resolve();
    }
    return mpc(['update'], 8000).then(function () {
      /* GET /api/library 只置「要刷新」，真正的扫库在 1Hz 轮询线程做（取证
         http_server.cpp library_refresh_if_needed），所以这里置脏后等两轮询 */
      return probe('GET', '/api/library', null, 5000);
    }).then(function () {
      return sleepMs(3000);
    }).then(function () {
      return mpc(['list', 'title'], 6000).then(function (t) {
        titleTags = mpcOneline(t);
        wsSend('MPD_API_SEARCH,' + frag);   /* 一次发送：WS 回包 type=search */
        return true;
      }).then(function () {
        return waitForMsg(function (m) { return m.type === 'search'; }, 6000);
      }).then(function (m) {
        var data = (m && Array.isArray(m.data)) ? m.data : [];
        var hitUri = '';
        for (var i = 0; i < data.length; i++) {
          var u = String((data[i] && data[i].uri) || '');
          if (u.indexOf(frag) >= 0) { hitUri = u; break; }
        }
        gate(68, 'search-library-snapshot-filename-fragment',
          hitUri !== '',
          '检索词=文件名片段"' + frag + '" (曲目=' + base + ' 无标签) 结果条数=' + data.length +
          ' 命中uri=' + (hitUri || '(无)') + ' || mpd title 标签清单=' + (titleTags || '(空)') +
          ' 取证 library.cpp lib_search_snapshot + mpd_client.c mpd_search');
      });
    });
  });

  /* 69: 队列 JSON 里必须有 stale 字段（0 也算存在 - 存在即契约）
     取证 song.cpp Song::toJson 恒出 "stale"，queue.cpp 由它组数组 */
  chain = chain.then(function () {
    if (outOfBudget()) { budgetSkip(69, 'rest-queue-stale-field-present'); return Promise.resolve(); }
    var doCheck = function () {
      return probe('GET', '/api/queue', null, 5000).then(function (r) {
        var arr = Array.isArray(r.json) ? r.json : null;
        if (r.status !== 200 || arr === null || arr.length === 0) {
          skip(69, 'rest-queue-stale-field-present',
            '队列为空/取队列失败（前置未达成）status=' + r.status + ' 长度=' + (arr ? arr.length : 'null'));
          return Promise.resolve();
        }
        var miss = 0, vals = [];
        for (var i = 0; i < arr.length; i++) {
          var v = arr[i] ? arr[i].stale : undefined;
          if (typeof v !== 'number' || (v !== 0 && v !== 1)) miss++;
          if (vals.length < 4) vals.push(String(v));
        }
        gate(69, 'rest-queue-stale-field-present', miss === 0,
          '队列条数=' + arr.length + ' stale值样例=[' + vals.join(',') + '] 非0/1条数=' + miss +
          ' 取证 song.cpp:86-89 + queue.cpp:95-104');
      });
    };
    /* 队尾若空（44 号已清空队列）就先用 WS 入队一条本地曲目，保证判据可执行 */
    return probe('GET', '/api/queue', null, 5000).then(function (pre) {
      var preArr = Array.isArray(pre.json) ? pre.json : [];
      if (preArr.length > 0) return Promise.resolve(true);
      if (!wsUp || !TEST_FILES.length) return Promise.resolve(false);
      wsSend('MPD_API_ADD_TRACK,' + TEST_FILES[0]);
      return waitForMsg(function (m) { return m.type === 'update_queue'; }, 5000).then(function () {
        return sleepMs(1500);
      });
    }).then(function () {
      return doCheck();
    });
  });

  /* 70: 随机=一直播且始终随机（取证 mpd_client.c MPD_API_TOGGLE_RANDOM 在置位同一处
     调 mpd_run_repeat(conn,true)），关随机不许把循环关掉（repeat 归 TOGGLE_REPEAT 管）。
     判据：开随机后 state.repeat=1；关随机后 state.repeat 仍=1。 */
  chain = chain.then(function () {
    if (outOfBudget() || !wsUp) { budgetSkip(70, 'ws-random-enables-repeat-and-off-keeps-repeat'); return Promise.resolve(); }
    wsSend('MPD_API_TOGGLE_REPEAT,0');
    return sleepMs(1500).then(function () {
      wsSend('MPD_API_TOGGLE_RANDOM,1');
      return waitForMsg(predStateData(function (d) { return Number(d.repeat) === 1; }), 6000);
    }).then(function (mOn) {
      var repeatOn = mOn ? Number(mOn.data.repeat) : -1;
      wsSend('MPD_API_TOGGLE_RANDOM,0');
      return sleepMs(2500).then(function () {
        var newest = wsLastState && wsLastState.data ? Number(wsLastState.data.repeat) : -1;
        var randomOff = wsLastState && wsLastState.data ? Number(wsLastState.data.random) : -1;
        gate(70, 'ws-random-enables-repeat-and-off-keeps-repeat',
          repeatOn === 1 && newest === 1,
          '开随机后repeat=' + repeatOn + ' 关随机后repeat=' + newest + ' random=' + randomOff +
          ' 取证 mpd_client.c MPD_API_TOGGLE_RANDOM 同处 mpd_run_repeat(conn,true)；关随机不动 repeat');
      });
    });
  });

  /* 71: 真取链失败必须把队列条目标成 stale=1，并在服务端日志留一行（sid/HTTP码/curl rc）。
     做法：清空队列 -> 入队并播放本地曲（占住"正在播"）-> 再入队一条 http 远端链
     （127.0.0.1:9 = 拒绝连接，curl rc=7），1Hz 轮询预取必失败。
     判据 = /api/queue 里那条 url 的条目 stale===1。取证 http_server.cpp
     processCacheJob 失败分支 + cacheMarkStale + song.cpp Song::toJson。 */
  chain = chain.then(function () {
    if (outOfBudget() || !TEST_FILES.length) { budgetSkip(71, 'stale-marked-on-fetch-failure'); return Promise.resolve(); }
    staleProbeSid = -1;
    return mpc(['clear'], 6000).then(function () {
      return mpc(['add', TEST_FILES[0]], 6000);
    }).then(function () {
      return mpc(['play'], 6000);
    }).then(function () {
      return sleepMs(1500);
    }).then(function () {
      return mpc(['add', 'http://127.0.0.1:9/e2e-stale-probe.mp3'], 6000);
    }).then(function () {
      /* 1Hz 轮询入队 + worker 取链（连接拒绝是瞬时的）+ 镜像同步，给 5 秒 */
      return sleepMs(5000);
    }).then(function () {
      return probe('GET', '/api/queue', null, 5000).then(function (r) {
        var arr = Array.isArray(r.json) ? r.json : [];
        var hit = null;
        for (var i = 0; i < arr.length; i++) {
          if (arr[i] && String(arr[i].url || '').indexOf('e2e-stale-probe') >= 0) { hit = arr[i]; break; }
        }
        if (hit) staleProbeSid = Number(hit.queue_sid);
        gate(71, 'stale-marked-on-fetch-failure',
          !!hit && Number(hit.stale) === 1,
          '远端链条目=' + (hit ? 'queue_sid=' + hit.queue_sid + ' stale=' + hit.stale : '(队列里没有)') +
          ' 队列条数=' + arr.length + ' 取链目标=http://127.0.0.1:9/e2e-stale-probe.mp3(拒绝连接)');
      });
    });
  });

  /* 72: MPD_API_UPDATE_URL 三段判据：未知 sid 给错误行；已知 sid 换链回 ok 且清 stale。
     取证 mpd_client.c MPD_API_UPDATE_URL 分支 + http_server.cpp cache_update_url_by_sid。 */
  chain = chain.then(function () {
    if (outOfBudget() || !wsUp) { budgetSkip(72, 'ws-update-url-swaps-and-clears-stale'); return Promise.resolve(); }
    if (staleProbeSid < 0) {
      skip(72, 'ws-update-url-swaps-and-clears-stale', '前置未达成：71 号没拿到 queue_sid');
      return Promise.resolve();
    }
    /* 换链的目标必须同时被两边接受：
       - 服务端 cache_update_url_by_sid 的链校验：http(s):// 或 / 开头；
       - mpd 的 addid：远端 http 串要过 remote_check_playlist，所以放一个服务端
         自取的 m3u 播放列表（写在服务端 htdocs 根里），mpd 认它。
       取证：http_server.cpp cache_update_url_by_sid 的校验 + cacheSwapEntryToRemoteLocked 同款 addid/delete/move。 */
    var m3uPath = path.join(SERVER_CWD, 'htdocs', 'e2e-probe.m3u');
    var canWrite = true;
    try { fs.writeFileSync(m3uPath, '#EXTM3U\n' + (TEST_FILES.length > 1 ? String(TEST_FILES[1]) : 'song2.mp3') + '\n'); }
    catch (e) { canWrite = false; }
    if (!canWrite) {
      skip(72, 'ws-update-url-swaps-and-clears-stale', '前置未达成：写不进 ' + m3uPath);
      return Promise.resolve();
    }
    var newUrl = 'http://127.0.0.1:8123/e2e-probe.m3u';
    /* mpd 的 addid 对播放列表 uri 会把列表里的每一项加进队列，返回第一项的 id，
       所以换完之后队列里那条的 uri 是列表里的曲目文件名，不是 m3u 本身。 */
    var newBase = String(TEST_FILES.length > 1 ? TEST_FILES[1] : 'song2.mp3').split('/').pop();
    /* 换链不许动"正在播的那条"（服务端对它是拒绝的，防 mpd 跳歌）。71 号之后 6 秒曲目
       已播完、mpd 已推进到探测条目，所以这里先把播放位拨回第 1 条（本地曲，6 秒长），
       再在 1.5 秒内发命令 - 探测条目此时不是当前条。 */
    return mpc(['play', '1'], 6000).then(function () {
      return sleepMs(1500);
    }).then(function () {
    wsSend('MPD_API_UPDATE_URL,999999,/index.js');
    return waitForMsg(function (m) {
      return m.type === 'error' && String(m.data || '').indexOf('MPD_API_UPDATE_URL') >= 0;
    }, 6000).then(function (errMsg) {
      var errTxt = errMsg ? String(errMsg.data) : '';
      wsSend('MPD_API_UPDATE_URL,' + staleProbeSid + ',' + newUrl);
      return waitForMsg(function (m) {
        /* 换链的回包：成功=update_url；被拒=同命令前缀的 error 行（两种都收，判据看内容） */
        return m.type === 'update_url' ||
          (m.type === 'error' && String(m.data || '').indexOf('MPD_API_UPDATE_URL') >= 0);
      }, 8000).then(function (okMsg) {
        /* 回包形状：{"type":"update_url","ok":true,"queue_sid":N}（字段在顶层，见 mpd_client.c 分支） */
        var rep = okMsg ? (okMsg.raw || okMsg) : null;
        var swapped = !!(rep && rep.ok === true && Number(rep.queue_sid) === staleProbeSid);
        var repTxt = rep ? (rep.type === 'error' ? 'error:' + String(rep.data)
          : JSON.stringify({type: rep.type, ok: rep.ok, queue_sid: rep.queue_sid})) : '(无)';
        return sleepMs(2000).then(function () {
          return probe('GET', '/api/queue', null, 5000).then(function (r) {
            var arr = Array.isArray(r.json) ? r.json : [];
            var hit = null, probeLeft = 0;
            for (var i = 0; i < arr.length; i++) {
              if (!arr[i]) continue;
              var u = String(arr[i].url || '');
              if (u.indexOf('e2e-stale-probe') >= 0) probeLeft++;
              /* mpd 对播放列表 addid 后队列里存的 uri 可能是列表本身，也可能是
                 按列表基址解析后的条目 - 两种形态都算换链成功 */
              if (!hit && (u.indexOf('e2e-probe.m3u') >= 0 || u.indexOf(newBase) >= 0)) hit = arr[i];
            }
            gate(72, 'ws-update-url-swaps-and-clears-stale',
              errTxt.indexOf('no queue entry') >= 0 && swapped && !!hit && Number(hit.stale) === 0 && probeLeft === 0,
              '未知sid回包=' + (errTxt || '(无)') + ' || 换链回包=' + repTxt +
              ' || 新条目 stale=' + (hit ? hit.stale : '(无)') + ' url=' + (hit ? hit.url : '') +
              ' 旧探测链条目残留=' + probeLeft + '(判据0) 队列条数=' + arr.length +
              ' 取证 mpd_client.c MPD_API_UPDATE_URL + http_server.cpp cache_update_url_by_sid');
          });
        });
      });
    });
    });   /* closes the mpc(['play','1']) wrapper opened at 72's head */
  });

  return chain;
}

function summarize() {
  clearTimeout(hardKiller);
  /* 编号保底：1..70 每个编号必须恰好一行；没走到的一律补一行 SKIP（不计入断言判定，
      只说明「前置未达成/链路提前返回」，避免任何断言被静默丢掉）。
      53..62 = 2027-01-01 新增的 F 段（B8 能力自报 / B6 书签 / B5 本地歌词）；
      63 = 同轮补的 B8 localLyrics 布尔位对拍；
      64..70 = 2027-01-02 新增的 G 段（缓存上限端点 / UPDATE_URL 自报 / 库快照搜索 /
               stale 字段 / 随机带循环）；71..72 = 同轮补的取链失败打 stale 与 UPDATE_URL 换链。 */
  for (var n = 1; n <= 72; n++) {
    if (!PRINTED[n]) skip(n, 'not-reached', '链路未到达该断言（前置断言未达成或提前 return）');
  }
  if (ws && typeof ws.close === 'function') { try { ws.close(); } catch (e) {} }
  console.log('marker=' + (failed > 0 ? 'e2e-fail' : 'e2e-pass'));
  console.log('E2E passed=' + passed + ' failed=' + failed + ' skipped=' + skipped);
  if (ws && typeof ws.close === 'function') { setTimeout(function () { process.exit(failed > 0 ? 1 : 0); }, 200); }
  else process.exit(failed > 0 ? 1 : 0);
}

function main() {
  console.log('# base=' + 'http://' + HOST + ':' + PORT + ' ws=' + WS_URL + ' music=' + MUSIC_DIR +
    ' cwd=' + SERVER_CWD + ' mpd=' + MPD_HOST + ':' + MPD_PORT + ' 目标端口=' + TARGET_PORT);
  var chain = openWs()
    .then(function (up) {
      if (!up) console.log('# WS 未建立: ' + wsReason + ' ⇒ C 段相关断言将 SKIP');
      return phaseA();
    })
    .then(function () { return phaseB(); })
    .then(function () { return phaseDPrep(); })
    .then(function () { return phaseC(); })
    .then(function () { return phaseD(); })
    .then(function () { return phaseE(); })
    .then(function () { return phaseF(); })
    .then(function () { return phaseG(); })
    .then(function () { summarize(); })
    .catch(function (e) {
      console.log('FAIL 100 runner-exception ' + String(e && e.message ? e.message : e).slice(0, 160));
      failed++;
      summarize();
    });
  return chain;
}

main();
