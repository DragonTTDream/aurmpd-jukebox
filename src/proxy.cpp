/*
 * G7-S3：同源转发 GET /api/proxy?u=<绝对URL>&h=<base64(JSON 头)>
 *
 * 证据对应（只照规格/取证做，不复制已撤除的 python 代流代码）：
 *   spec/g7s3.md §一.5  取参与解码：mg_http_get_var（src/mongoose.c:1497，内部 mg_url_decode :1524）、
 *                        mg_base64_decode（src/mongoose.c:93）
 *   spec/g7s3.md §一.6  出站只走 mongoose 客户端 API：mg_http_connect（:2509）→ mg_connect（:3957）
 *                        → mg_resolve（:377，IP 字面量 :380-382，DNS :385-386）
 *   spec/g7s3.md §一.8  响应形状：头用 mg_printf 单发，正文 mg_http_write_chunk（:1725）分帧
 *   spec/g7s3.md §一.9  Range 透传：mg_http_get_header（:1560）
 *   spec/g7s3.md §一.7  https 出站：MG_TLS_BUILTIN（src/mongoose.h:2321-2330）+ mg_tls_init（:11233）
 *   简报 §2 常量逐字：拒绝原因串 / UA / Referer / 私网段 / 块上限 65536 / 超时 30 秒
 *   参考语义（只读，不复制）：jukebox-relay.py DENY_CIDRS:42、DROP_INJECT_HEADERS:60、
 *                        PASSTHROUGH_HEADERS:67、wire_headers:72、decode_headers:136
 */
extern "C" {
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "mongoose.h"
}

#include "proxy.hpp"

#define PROXY_URL_MAX 2048
#define PROXY_B64_MAX 6144
#define PROXY_JSON_MAX 4096
#define PROXY_HOST_MAX 256
#define PROXY_PATH_MAX 1900
#define PROXY_RANGE_MAX 128
#define PROXY_NAME_MAX 48
#define PROXY_VALUE_MAX 512
#define PROXY_MAX_HDRS 24
#define PROXY_CHUNK_MAX 65536      // 简报 §2：单块上限 64 KiB
#define PROXY_TIMEOUT_MS 30000     // 简报 §2：超时 30 秒 ⇒ 504
#define PROXY_MAX_REDIRECTS 5      // 2026-12-31：G7-S3 3xx 自动跟随上限（防环）
#define PROXY_SEND_HI (256 * 1024) // 客户端发送缓冲高水位 ⇒ 暂停读上游（内存峰值控制）
#define PROXY_SEND_LO (64 * 1024)  // 低水位 ⇒ 恢复读上游

// 简报 §2 逐字
static const char PROXY_UA[] =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
static const char PROXY_REFERER[] = "https://www.kuwo.cn/";

// 注入会破坏连接本身的头（Host / 长度 / 分帧由我们自己算），h 里出现就丢弃
static const char *DROP_INJECT[] = {"host",  "connection",  "keep-alive",
                                    "proxy-connection",     "transfer-encoding",
                                    "content-length",       "te",
                                    "trailer",             "upgrade",
                                    (const char *) 0};

struct InjectHdr {
  char name[PROXY_NAME_MAX];
  char value[PROXY_VALUE_MAX];
};

enum { PROXY_ST_AWAIT = 0, PROXY_ST_STREAM = 1, PROXY_ST_DONE = 2 };

struct ProxyCtx {
  struct mg_connection *client;   // 浏览器侧连接（可能先关，必须查活）
  unsigned long client_id;
  uint64_t start;
  int state;
  bool chunked_up;                // 上游 Transfer-Encoding: chunked
  bool chunked_out;               // 回浏览器用分块（上游无 Content-Length）
  bool chunk_trailer, bad_framing;
  bool need_crlf;                 // G7-S4：一块正文吃完后，块尾 CRLF 必须先消费，不得进长度行解析
  bool terminator_written;        // G7-S4：分块输出的终止块只写一次
  bool draining;                  // 上游已结束：忽略高水位背压，把所有已收正文搬完再收尾
  int resume_count;               // 2026-12-30：上游提前结束（少于 Content-Length）时的自动续传次数
  int redirects;                  // 2026-12-31：已跟随的 3xx 跳转次数（上限 PROXY_MAX_REDIRECTS）
  long long base_off;             // 客户端 Range 起始偏移（续传 Range 用；-1 = 不续传）
  long long content_len;          // 上游 Content-Length，-1 = 未知
  size_t in_chunk, forwarded;
  char url[PROXY_URL_MAX];
  char host[PROXY_HOST_MAX];
  char path[PROXY_PATH_MAX];
  char range[PROXY_RANGE_MAX];    // 透传的客户端 Range（可空）
  bool https;                     // 目标走 https 出站
  struct InjectHdr inj[PROXY_MAX_HDRS];
  int ninj;
};

/* ---------------- 小工具 ---------------- */

static const char *reason_phrase(int code) {
  switch (code) {
    case 200: return "OK";
    case 201: return "Created";
    case 202: return "Accepted";
    case 204: return "No Content";
    case 206: return "Partial Content";
    case 301: return "Moved Permanently";
    case 302: return "Found";
    case 303: return "See Other";
    case 304: return "Not Modified";
    case 307: return "Temporary Redirect";
    case 308: return "Permanent Redirect";
    case 400: return "Bad Request";
    case 401: return "Unauthorized";
    case 403: return "Forbidden";
    case 404: return "Not Found";
    case 405: return "Method Not Allowed";
    case 408: return "Request Timeout";
    case 416: return "Range Not Satisfiable";
    case 500: return "Internal Server Error";
    case 502: return "Bad Gateway";
    case 503: return "Service Unavailable";
    case 504: return "Gateway Timeout";
    default: return "Proxy";
  }
}

// 拒绝出口：状态码 + 指名原因（403 internal-target / 400 bad-scheme / 400 bad-headers …）
static void proxy_reject(struct mg_connection *c, int code, const char *reason) {
  mg_http_reply(c, code, "Content-Type: application/json\r\n", "{\"error\":\"%s\"}\n",
                reason);
  c->is_resp = 0;      // 本连接的回包写完了
  c->is_draining = 1;  // 发完就关，不留 keep-alive 状态
}

static bool v4_denied(const uint8_t *p) {
  if (p[0] == 127) return true;                      // 127.0.0.0/8
  if (p[0] == 10) return true;                       // 10.0.0.0/8
  if (p[0] == 172 && (p[1] & 0xf0) == 16) return true;  // 172.16.0.0/12
  if (p[0] == 192 && p[1] == 168) return true;       // 192.168.0.0/16
  if (p[0] == 169 && p[1] == 254) return true;       // 169.254.0.0/16（含 169.254.169.254 元数据段）
  if (p[0] == 0) return true;                        // 0.0.0.0/8（Linux 上 0.0.0.0 即本机）
  return false;
}

// 简报 §2 私网段逐字 + 0.0.0.0/8（参考语义 jukebox-relay.py DENY_CIDRS:42 亦含该段）
static bool proxy_addr_denied(const struct mg_addr *a) {
  if (a == NULL) return true;
  if (a->is_ip6) {
    const uint8_t *p = a->ip;
    static const uint8_t zeros[16] = {0};
    if (memcmp(p, zeros, 16) == 0) return true;                     // ::1/128
    if (memcmp(p, zeros, 12) == 0) return v4_denied(p + 12);        // ::ffff:a.b.c.d 映射
    if ((p[0] & 0xfe) == 0xfc) return true;                         // fc00::/7
    if (p[0] == 0xfe && (p[1] & 0xc0) == 0x80) return true;         // fe80::/10
    return false;
  }
  return v4_denied(a->ip);
}

// 主机名 → mg_aton：IP 字面量（含 mg_atonl 认的 "localhost"，src/mongoose.c:3823）
// 注意 mg_url_host 返回的 mg_str 不是 NUL 结尾的独立串（后面还跟着 ":port/path"），
// 必须按长度截出来再交给 mg_aton，否则 "127.0.0.1:1/x" 这类整体解析失败。
static bool literal_addr(const char *host, size_t host_len, struct mg_addr *out) {
  char tmp[PROXY_HOST_MAX];
  size_t n = host_len;
  if (n == 0 || n >= sizeof(tmp)) return false;
  memcpy(tmp, host, n);
  tmp[n] = '\0';
  if (tmp[0] == '[' && tmp[n - 1] == ']') {  // [::1] ⇒ ::1
    memmove(tmp, tmp + 1, n - 2);
    tmp[n - 2] = '\0';
  }
  return mg_aton(mg_str(tmp), out);
}

// 供其他出站路径（/api/download 的 curl 任务）复用同一套“内部目标”判定：
// 绝对 http(s) URL 的主机是回环/私网/链路本地/元数据段（含 localhost 与 [::1]）⇒ true。
bool proxy_url_target_denied(const char *url) {
  struct mg_addr pre;
  struct mg_str hoststr;
  if (url == NULL) return true;
  hoststr = mg_url_host(url);
  if (hoststr.len == 0 || hoststr.len >= PROXY_HOST_MAX) return true;
  return literal_addr(hoststr.buf, hoststr.len, &pre) && proxy_addr_denied(&pre);
}

static int hexval(int c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

// RFC 7230 token（参考语义 wire_headers:72 的 HEADER_TOKEN_RX）
static bool is_token(const char *s) {
  if (s == NULL || *s == '\0') return false;
  for (const char *p = s; *p != '\0'; p++) {
    unsigned char c = (unsigned char) *p;
    if (c >= 'a' && c <= 'z') continue;
    if (c >= 'A' && c <= 'Z') continue;
    if (c >= '0' && c <= '9') continue;
    if (strchr("!#$%&'*+-.^_`|~", (int) c) != NULL) continue;
    return false;
  }
  return true;
}

static bool in_drop_list(const char *name) {
  for (int i = 0; DROP_INJECT[i] != NULL; i++)
    if (mg_strcasecmp(mg_str(name), mg_str(DROP_INJECT[i])) == 0) return true;
  return false;
}

// 解出的 JSON 串 → 注入头数组。返回条数；非法 JSON ⇒ -1（对应 400 bad-headers）
static int parse_inject(const char *json, size_t len, struct InjectHdr *out, int max) {
  const char *s = json;
  size_t n = len;
  while (n > 0 && isspace((unsigned char) *s)) {
    s++;
    n--;
  }
  while (n > 0 && isspace((unsigned char) s[n - 1])) n--;
  if (n < 2 || s[0] != '{' || s[n - 1] != '}') return -1;  // 不是 JSON 对象
  struct mg_str obj = mg_str_n((char *) s, n);
  struct mg_str key, val;
  size_t ofs = 0;
  int cnt = 0, seen = 0;
  char kname[PROXY_NAME_MAX], vtext[PROXY_VALUE_MAX];
  while ((ofs = mg_json_next(obj, ofs, &key, &val)) > 0) {
    seen++;
    if (key.len < 2 || key.buf[0] != '"' || key.buf[key.len - 1] != '"') return -1;
    if (val.len < 2 || val.buf[0] != '"' || val.buf[val.len - 1] != '"') return -1;  // 值必须是字符串
    if (!mg_json_unescape(mg_str_n(key.buf + 1, key.len - 2), kname, sizeof(kname)))
      return -1;
    if (!mg_json_unescape(mg_str_n(val.buf + 1, val.len - 2), vtext, sizeof(vtext)))
      return -1;
    if (strpbrk(kname, "\r\n\0") != NULL) return -1;  // 头里不许有 CR/LF/NUL
    for (const char *p = vtext; *p != '\0'; p++)
      if (*p == '\r' || *p == '\n') return -1;
    char *v = vtext;
    while (*v == ' ' || *v == '\t') v++;
    size_t vl = strlen(v);
    while (vl > 0 && (v[vl - 1] == ' ' || v[vl - 1] == '\t')) v[--vl] = '\0';
    if (kname[0] == '\0') continue;        // 空名字丢弃
    if (in_drop_list(kname)) continue;     // Host/长度/分帧类丢弃
    if (!is_token(kname)) continue;        // 非 ASCII 头名丢弃
    if (cnt < max) {
      snprintf(out[cnt].name, sizeof(out[cnt].name), "%s", kname);
      snprintf(out[cnt].value, sizeof(out[cnt].value), "%s", v);
      cnt++;
    }
  }
  if (n > 2 && seen == 0) return -1;  // "{…}" 里一个成员都解不出来 ⇒ 非法 JSON
  return cnt;
}

/* ---------------- 客户端连接查活（客户端可能先关，指针不能直接用） ---------------- */

static struct mg_connection *live_client(struct mg_connection *uc, struct ProxyCtx *ctx) {
  struct mg_connection *p;
  if (ctx->client == NULL) return NULL;
  for (p = uc->mgr->conns; p != NULL; p = p->next) {
    if (p == ctx->client && p->id == ctx->client_id) return p;  // 同一连接还活着
  }
  ctx->client = NULL;  // 客户端已断开
  return NULL;
}

/* ---------------- 回包 ---------------- */

static void proxy_finish_client(struct mg_connection *c, struct ProxyCtx *ctx) {
  if (c == NULL) return;
  // G7-S4：终止块条件不再依赖 state（收尾点已在置 DONE 之前调用本函数），且只写一次
  if (ctx->chunked_out && !ctx->terminator_written) {
    mg_http_write_chunk(c, NULL, 0);
    ctx->terminator_written = true;
  }
  c->is_resp = 0;
  c->is_draining = 1;  // 发完就关
}

// 客户端可能已断：拒绝回包前先查活
static void proxy_reject_live(struct mg_connection *uc, struct ProxyCtx *ctx, int code,
                              const char *reason) {
  struct mg_connection *c = live_client(uc, ctx);
  if (c != NULL) proxy_reject(c, code, reason);
}

// Content-Length 自解析（库的 mg_to_size_t 不在 mongoose.h 里，不依赖内部函数）
static bool parse_len(const struct mg_str *v, long long *out) {
  long long acc = 0;
  size_t i = 0;
  while (i < v->len && (v->buf[i] == ' ' || v->buf[i] == '\t')) i++;
  if (i >= v->len) return false;
  for (; i < v->len; i++) {
    char ch = v->buf[i];
    if (ch < '0' || ch > '9') return false;
    if (acc > 0x7ffffffffffffffLL) return false;
    acc = acc * 10 + (long long) (ch - '0');
  }
  *out = acc;
  return true;
}

// 上游响应头 → 浏览器（状态码原样透传 + 简报/参考的四个透传头）
static void proxy_send_head(struct mg_connection *c, struct ProxyCtx *ctx,
                            struct mg_http_message *hm) {
  struct mg_str *ct = mg_http_get_header(hm, "Content-Type");
  struct mg_str *cl = mg_http_get_header(hm, "Content-Length");
  struct mg_str *cr = mg_http_get_header(hm, "Content-Range");
  struct mg_str *ar = mg_http_get_header(hm, "Accept-Ranges");
  struct mg_str *te = mg_http_get_header(hm, "Transfer-Encoding");
  struct mg_str *loc = mg_http_get_header(hm, "Location");  // 兜底：3xx 不跟随（或非跟随路径）时别静默丢 Location
  int status = mg_http_status(hm);
  long long clen = -1;

  clen = -1;
  if (cl != NULL && !parse_len(cl, &clen)) clen = -1;  // 上游给了长度 ⇒ 原样带回，按长度精确转发
  ctx->content_len = clen;
  ctx->chunked_out = (clen < 0);
  ctx->chunked_up = (te != NULL && mg_strcasecmp(*te, mg_str("chunked")) == 0);

  mg_printf(c, "HTTP/1.1 %d %s\r\n", status, reason_phrase(status));
  if (ct != NULL) mg_printf(c, "Content-Type: %.*s\r\n", (int) ct->len, ct->buf);
  if (clen >= 0) {
    mg_printf(c, "Content-Length: %lld\r\n", clen);
  } else {
    mg_printf(c, "Transfer-Encoding: chunked\r\n");
  }
  if (cr != NULL) mg_printf(c, "Content-Range: %.*s\r\n", (int) cr->len, cr->buf);
  if (ar != NULL) mg_printf(c, "Accept-Ranges: %.*s\r\n", (int) ar->len, ar->buf);
  if (loc != NULL) mg_printf(c, "Location: %.*s\r\n", (int) loc->len, loc->buf);
  mg_printf(c, "Connection: close\r\n\r\n");
  c->is_resp = 1;  // 正文还在续写，别让库把连接当回包完成
  ctx->state = PROXY_ST_STREAM;
}

static void proxy_send_request(struct mg_connection *uc, struct ProxyCtx *ctx) {
  bool have_ua = false, have_referer = false;
  int i;
  for (i = 0; i < ctx->ninj; i++) {
    if (mg_strcasecmp(mg_str(ctx->inj[i].name), mg_str("User-Agent")) == 0) have_ua = true;
    if (mg_strcasecmp(mg_str(ctx->inj[i].name), mg_str("Referer")) == 0) have_referer = true;
  }
  mg_printf(uc, "GET %s HTTP/1.1\r\n", ctx->path);
  mg_printf(uc, "Host: %s\r\n", ctx->host);
  for (i = 0; i < ctx->ninj; i++) {
    if (mg_strcasecmp(mg_str(ctx->inj[i].name), mg_str("Host")) == 0) continue;
    mg_printf(uc, "%s: %s\r\n", ctx->inj[i].name, ctx->inj[i].value);  // h 覆盖同名注入值
  }
  if (!have_ua) mg_printf(uc, "User-Agent: %s\r\n", PROXY_UA);
  if (!have_referer) mg_printf(uc, "Referer: %s\r\n", PROXY_REFERER);
  if (ctx->resume_count > 0 && ctx->base_off >= 0)
    mg_printf(uc, "Range: bytes=%llu-\r\n",
              (unsigned long long) (ctx->base_off + (long long) ctx->forwarded));
  else if (ctx->range[0] != '\0') mg_printf(uc, "Range: %s\r\n", ctx->range);  // 透传客户端 Range
  mg_printf(uc, "Accept-Encoding: identity\r\n");
  mg_printf(uc, "Connection: close\r\n\r\n");
}

/* ---------------- 3xx 重定向跟随（2026-12-31） ---------------- */

static bool proxy_is_redirect_status(int st) {
  return st == 301 || st == 302 || st == 303 || st == 307 || st == 308;
}

// 由已解析的绝对 URL 写回 ctx：url（mg_http_connect 用）、host（Host 头）、path、https。
// Host 头只在非默认端口时带端口（与 proxy_handle 的线上形状一致）。
static bool proxy_set_target(struct ProxyCtx *ctx, const char *url, bool https) {
  struct mg_str hoststr = mg_url_host(url);
  size_t host_len = hoststr.len;
  const char *colon, *tail;
  int port, dflt;
  if (host_len == 0 || host_len >= PROXY_HOST_MAX) return false;
  if (strlen(url) >= sizeof(ctx->url)) return false;
  snprintf(ctx->url, sizeof(ctx->url), "%s", url);
  memcpy(ctx->host, hoststr.buf, host_len);
  ctx->host[host_len] = '\0';
  port = (int) mg_url_port(url);
  dflt = https ? 443 : 80;
  colon = (const char *) memchr(hoststr.buf, ':', host_len);
  if (port != dflt && (port != 0 || colon != NULL))
    snprintf(ctx->host, sizeof(ctx->host), "%.*s:%d", (int) host_len, hoststr.buf, port);
  tail = hoststr.buf + host_len;
  while (*tail == ':') {
    tail++;
    while (*tail >= '0' && *tail <= '9') tail++;
  }
  if (*tail == '\0')
    snprintf(ctx->path, sizeof(ctx->path), "/");
  else
    snprintf(ctx->path, sizeof(ctx->path), "%s", tail);
  ctx->https = https;
  return true;
}

// 解析出的绝对 URL → 校验主机（私网/回环/元数据段拒）并写回 ctx。
// 返回：0 成功；-1 解析失败；-2 命中内部目标。
static int proxy_apply_redirect_url(struct ProxyCtx *ctx, const char *url, bool https) {
  struct mg_str hoststr = mg_url_host(url);
  struct mg_addr pre;
  if (hoststr.len == 0 || hoststr.len >= PROXY_HOST_MAX) return -1;
  if (literal_addr(hoststr.buf, hoststr.len, &pre) && proxy_addr_denied(&pre)) return -2;
  return proxy_set_target(ctx, url, https) ? 0 : -1;
}

// Location 解析：绝对 http(s)://、协议相对 //host/path、根相对 /path。
// 返回：0 成功；-1 缺失/不支持/解析失败；-2 命中内部目标。
static int proxy_resolve_location(struct ProxyCtx *ctx, const struct mg_str *loc) {
  char cand[PROXY_URL_MAX];
  const char *p = loc->buf;
  size_t len = loc->len, i;
  const char *hash;
  bool https;
  const char *scheme;
  size_t off = 0;
  int n;
  if (p == NULL || len == 0) return -1;
  for (i = 0; i < len; i++) {
    unsigned char ch = (unsigned char) p[i];
    if (ch <= 0x20 || ch == 0x7f) return -1;  // 空白/控制字符（含 CR/LF）一律拒绝
  }
  hash = (const char *) memchr(p, '#', len);
  if (hash != NULL) len = (size_t) (hash - p);  // 请求行不带 fragment
  if (len == 0) return -1;
  if (len >= 7 && mg_strcasecmp(mg_str_n(p, 7), mg_str("http://")) == 0) {
    https = false;
    scheme = "http";
    off = 7;
  } else if (len >= 8 && mg_strcasecmp(mg_str_n(p, 8), mg_str("https://")) == 0) {
    https = true;
    scheme = "https";
    off = 8;
  } else if (len >= 2 && p[0] == '/' && p[1] == '/') {
    https = ctx->https;  // 协议相对：沿用当前 scheme
    scheme = https ? "https" : "http";
    off = 2;
  } else if (p[0] == '/') {
    // 根相对：沿用当前 scheme 与 Host（含非默认端口）
    n = snprintf(cand, sizeof(cand), "%s://%s%.*s",
                 ctx->https ? "https" : "http", ctx->host, (int) len, p);
    if (n <= 0 || (size_t) n >= sizeof(cand)) return -1;
    return proxy_apply_redirect_url(ctx, cand, ctx->https);
  } else {
    return -1;  // 其余相对形态不支持
  }
  if (off >= len) return -1;
  {
    // 绝对/协议相对形式：mg_url_host 只按 '/' 切主机，`http://host?x=1` 会把 "?x=1" 算进主机。
    // 空路径的 query 形式补一个 '/'（`http://host/?x=1`），其余原样。
    const char *rest = p + off;
    size_t rlen = len - off;
    const char *q = (const char *) memchr(rest, '?', rlen);
    const char *slash = (const char *) memchr(rest, '/', rlen);
    if (q != NULL && (slash == NULL || q < slash))
      n = snprintf(cand, sizeof(cand), "%s://%.*s/%.*s", scheme,
                   (int) (q - rest), rest, (int) (rlen - (size_t) (q - rest)), q);
    else
      n = snprintf(cand, sizeof(cand), "%s://%.*s", scheme, (int) rlen, rest);
  }
  if (n <= 0 || (size_t) n >= sizeof(cand)) return -1;
  return proxy_apply_redirect_url(ctx, cand, https);
}

// 把一段上游正文交给浏览器；块上限 64 KiB；客户端发送缓冲过高就停手（内存峰值控制）
static size_t proxy_forward(struct mg_connection *uc, struct ProxyCtx *ctx, const char *data,
                            size_t n) {
  struct mg_connection *c = live_client(uc, ctx);
  if (c == NULL) return 0;
  if (!ctx->draining && c->send.len > PROXY_SEND_HI) {
    uc->is_full = 1;  // 浏览器没消化掉：暂停读上游（c->is_full ⇒ can_read() false）
    return 0;
  }
  if (n > PROXY_CHUNK_MAX) n = PROXY_CHUNK_MAX;
  if (ctx->chunked_out) {
    mg_http_write_chunk(c, data, n);
  } else {
    mg_send(c, data, n);
  }
  ctx->forwarded += n;
  return n;
}

// 边收边写：把 c->recv 里的上游正文搬给浏览器（上游分块时先剥分帧）
static void proxy_pump(struct mg_connection *uc, struct ProxyCtx *ctx) {
  for (;;) {
    uint8_t *buf = uc->recv.buf;
    size_t len = uc->recv.len;
    size_t avail, used, sz;
    long i;
    int ndig;

    if (ctx->state != PROXY_ST_STREAM) {
      mg_iobuf_del(&uc->recv, 0, len);
      return;
    }
    if (len == 0) return;

    // G7-S4：块尾 CRLF 在这里消费掉（原 :403-409 的分支要求 avail==0，永不可达，
    // 于是 CRLF 被喂进长度行解析、置 bad_framing、把未转发正文整块丢掉 = 截断根因）
    if (ctx->chunked_up && ctx->in_chunk == 0 && ctx->need_crlf) {
      if (len >= 2) {
        mg_iobuf_del(&uc->recv, 0, 2);
        ctx->need_crlf = false;
        len = uc->recv.len;
        buf = uc->recv.buf;
        continue;
      }
      return;  // CRLF 还没收全，下次 poll 再来
    }

    if (ctx->chunked_up && ctx->in_chunk == 0) {
      if (ctx->chunk_trailer) {  // 0 长度块 ⇒ 正文结束
        ctx->state = PROXY_ST_DONE;
        proxy_finish_client(live_client(uc, ctx), ctx);
        mg_iobuf_del(&uc->recv, 0, len);
        uc->is_draining = 1;
        return;
      }
      sz = 0;
      ndig = 0;
      used = 0;
      for (i = 0; i + 1 < (long) len; i++) {
        int h = hexval((int) buf[i]);
        if (buf[i] == '\r' && buf[i + 1] == '\n') {
          if (ndig == 0) {
            ctx->bad_framing = true;
          }
          used = (size_t) (i + 2);
          break;
        }
        if (h < 0 || sz > 0x7fffffffull) {
          ctx->bad_framing = true;
          break;
        }
        sz = sz * 16u + (size_t) h;
        ndig++;
      }
      if (ctx->bad_framing) {
        ctx->state = PROXY_ST_DONE;
        proxy_finish_client(live_client(uc, ctx), ctx);
        mg_iobuf_del(&uc->recv, 0, len);
        uc->is_draining = 1;
        return;
      }
      if (used == 0) return;  // 分块长度行还没收全
      mg_iobuf_del(&uc->recv, 0, used);
      if (sz == 0) {
        ctx->chunk_trailer = true;
        continue;
      }
      ctx->in_chunk = sz;
      continue;
    }

    avail = len;
    if (ctx->in_chunk > 0 && avail > ctx->in_chunk) avail = ctx->in_chunk;
    if (avail == 0) {  // 一块数据吃完，跳过分块尾的 CRLF
      if (len >= 2) {
        mg_iobuf_del(&uc->recv, 0, 2);
        continue;
      }
      return;  // CRLF 没收全
    }
    used = proxy_forward(uc, ctx, (const char *) buf, avail);
    if (used == 0) return;  // 客户端没了 / 反压：数据留在原地，下次 poll 再搬
    mg_iobuf_del(&uc->recv, 0, used);
    if (ctx->in_chunk > 0) {
      ctx->in_chunk -= used;
      if (ctx->chunked_up && ctx->in_chunk == 0) ctx->need_crlf = true;  // G7-S4：下一轮先跳块尾 CRLF
    }
    if (used < avail) return;  // 只搬了 64 KiB，剩下的下次搬
    if (ctx->content_len >= 0 && (long long) ctx->forwarded >= ctx->content_len) {
      ctx->state = PROXY_ST_DONE;
      proxy_finish_client(live_client(uc, ctx), ctx);
      uc->is_draining = 1;
      return;
    }
  }
}

/* ---------------- 上游事件 ---------------- */

static void proxy_up_cb(struct mg_connection *uc, int ev, void *ev_data);

// 2026-12-30：上游在 forwarded < content_len 就断开（实测 mongoose 内置 TLS 走 https 时
// 会丢尾部一个 record；http 明文不丢）⇒ 用 Range: bytes=<base+forwarded>- 开新上游续传，
// 客户端连接与原响应头/Content-Length 不变，正文继续接上。失败返回 false（按原样收尾）。
static bool proxy_resume_upstream(struct mg_connection *uc, struct ProxyCtx *ctx) {
  struct mg_connection *nuc;
  if (ctx->state != PROXY_ST_STREAM) return false;
  if (ctx->content_len < 0) return false;
  if ((long long) ctx->forwarded >= ctx->content_len) return false;
  if (ctx->base_off < 0) return false;
  if (ctx->resume_count >= 8) return false;
  ctx->resume_count++;
  uc->fn_data = NULL;  // 旧连接不再触发本 ctx 的回调
  nuc = mg_http_connect(uc->mgr, ctx->url, proxy_up_cb, ctx);
  if (nuc == NULL) {
    ctx->resume_count--;
    return false;
  }
  return true;
}

static void proxy_up_cb(struct mg_connection *uc, int ev, void *ev_data) {
  struct ProxyCtx *ctx = (struct ProxyCtx *) uc->fn_data;
  if (ctx == NULL) return;

  if (ev == MG_EV_CONNECT) {
    if (proxy_addr_denied(&uc->rem)) {  // 解析结果落私网/回环/链路本地/元数据段 ⇒ 403
      proxy_reject_live(uc, ctx, 403, "internal-target");
      ctx->state = PROXY_ST_DONE;
      uc->is_draining = 1;
      return;
    }
    if (ctx->https) {  // https 出站：MG_TLS_BUILTIN（mg_tls_init src/mongoose.c:11233）
      struct mg_tls_opts opts;
      memset(&opts, 0, sizeof(opts));
      opts.skip_verification = 1;  // 内置 TLS 无 CA 链；见 RESULT「TLS 启用方式」与 §六
      opts.name = mg_str(ctx->host[0] == '[' ? ctx->host + 1 : ctx->host);  // SNI（去中括号）
      mg_tls_init(uc, &opts);
      return;  // 请求在 MG_EV_TLS_HS 之后再发
    }
    proxy_send_request(uc, ctx);
  } else if (ev == MG_EV_TLS_HS) {
    proxy_send_request(uc, ctx);
  } else if (ev == MG_EV_HTTP_HDRS) {  // 头到齐：回浏览器头，然后把头从 recv 里摘掉 ⇒ 库放手（:2400 附近）
    struct mg_http_message *hm = (struct mg_http_message *) ev_data;
    struct mg_connection *c = live_client(uc, ctx);
    if (c == NULL) {
      ctx->state = PROXY_ST_DONE;
      uc->is_draining = 1;
      return;
    }
    if (ctx->resume_count == 0 && proxy_is_redirect_status(mg_http_status(hm))) {
      // 2026-12-31：网易云外链 /song/media/outer/url 返回 302 + Location；
      // 原实现只透传 Content-Type/Length/Range 头，Location 被丢弃 ⇒ 客户端收到空 302、
      // 缓存 worker curl 拿到 0 字节。这里在服务端跟随，避免把 302 暴露给浏览器/MDP。
      struct mg_str *loc = mg_http_get_header(hm, "Location");
      int rr;
      if (ctx->redirects >= PROXY_MAX_REDIRECTS)
        rr = -3;  // 超 5 跳（防环）
      else if (loc == NULL || loc->len == 0)
        rr = -1;  // 3xx 但缺 Location
      else
        rr = proxy_resolve_location(ctx, loc);
      if (rr != 0) {
        const char *reason = rr == -2   ? "internal-target"
                             : rr == -3 ? "too-many-redirects"
                                        : "bad-redirect";
        proxy_reject_live(uc, ctx, rr == -2 ? 403 : 502, reason);
        ctx->state = PROXY_ST_DONE;
        mg_iobuf_del(&uc->recv, 0, uc->recv.len);  // 动过 recv ⇒ 库 detach 旧上游
        uc->is_draining = 1;
        return;
      }
      ctx->redirects++;
      // 新目标从响应头开始：清掉上一跳的流状态；ctx->range 保留透传、base_off 不动
      ctx->resume_count = 0;
      ctx->content_len = -1;
      ctx->chunked_up = false;
      ctx->chunked_out = false;
      ctx->chunk_trailer = false;
      ctx->bad_framing = false;
      ctx->need_crlf = false;
      ctx->terminator_written = false;
      ctx->draining = false;
      ctx->in_chunk = 0;
      ctx->forwarded = 0;
      // 旧上游：摘掉回调（其 CLOSE/ERROR 不得收尾/释放 ctx）、清缓冲、等库关连接；
      // 只清缓冲不够——旧 uc 的 is_draining/CLOSE 若仍带 ctx 会把收尾或 free 跑两次。
      mg_iobuf_del(&uc->recv, 0, uc->recv.len);  // 302 正文不 pump，直接丢
      uc->fn_data = NULL;
      uc->is_draining = 1;
      {
        struct mg_connection *nuc = mg_http_connect(uc->mgr, ctx->url, proxy_up_cb, ctx);
        if (nuc == NULL) {
          // 旧 uc 已摘回调；新连接没建起来 ⇒ ctx 只能在这里释放（先给客户端回 502）
          proxy_reject_live(uc, ctx, 502, "redirect-failed");
          ctx->state = PROXY_ST_DONE;
          free(ctx);
          return;
        }
      }
      // 新上游接管 ctx；state 保持 PROXY_ST_AWAIT（不先给客户端发头）
      return;
    }
    if (ctx->resume_count > 0) {  // 续传连接：不重发响应头、不覆盖原 content_len
      int st = mg_http_status(hm);
      if (st == 206) {
        mg_iobuf_del(&uc->recv, 0, hm->head.len);
        proxy_pump(uc, ctx);
        return;
      }
      ctx->state = PROXY_ST_DONE;  // 上游不按 Range 续传 ⇒ 只能按已发长度收尾
      proxy_finish_client(c, ctx);
      uc->is_draining = 1;
      return;
    }
    proxy_send_head(c, ctx, hm);
    mg_iobuf_del(&uc->recv, 0, hm->head.len);  // 动过 recv ⇒ 库 detach HTTP 处理器，之后正文归我们
    proxy_pump(uc, ctx);
  } else if (ev == MG_EV_READ) {
    proxy_pump(uc, ctx);
  } else if (ev == MG_EV_POLL) {
    struct mg_connection *c = live_client(uc, ctx);
    if (c == NULL) {  // 浏览器先断：别再收上游了
      ctx->state = PROXY_ST_DONE;
      uc->is_draining = 1;
      return;
    }
    if (uc->is_full && c->send.len < PROXY_SEND_LO) uc->is_full = 0;  // 反压解除
    if (ctx->state == PROXY_ST_STREAM) proxy_pump(uc, ctx);  // 反压解除后把 uc->recv 里剩下的搬走
    if (ctx->state == PROXY_ST_AWAIT && mg_millis() - ctx->start > PROXY_TIMEOUT_MS) {
      proxy_reject(c, 504, "timeout");  // 查过活（上面 live_client 非空才走到这）
      ctx->state = PROXY_ST_DONE;
      uc->is_draining = 1;
    }
  } else if (ev == MG_EV_HTTP_MSG) {
    // 正常路径不会走到这里（HDRS 里已摘头 ⇒ 库 detach）。兜底：把 body 交出去
    struct mg_http_message *hm = (struct mg_http_message *) ev_data;
    struct mg_connection *c = live_client(uc, ctx);
    if (c == NULL) return;
    if (ctx->state == PROXY_ST_AWAIT) proxy_send_head(c, ctx, hm);
    proxy_pump(uc, ctx);
  } else if (ev == MG_EV_ERROR) {  // DNS 发不出去 / 连接失败 ⇒ 502
    if (ctx->state == PROXY_ST_AWAIT) {
      proxy_reject_live(uc, ctx, 502, "upstream-failed");
    } else if (ctx->state == PROXY_ST_STREAM) {
      // G7-S4：内置 TLS 收到 close_notify 会走 mg_error（mongoose.c:10845）。
      // 流中途的这类"上游结束"必须按完成收尾：先搬完缓冲，再写终止块，不得回 502、不得丢正文。
      // 2026-12-30：背压期间（高水位）上游就结束的话，只 pump 一次搬不完 ⇒ 剩余正文被丢、流被截断。
      ctx->draining = 1;
      for (int guard = 0; guard < 512 && ctx->state == PROXY_ST_STREAM; guard++) {
        size_t before = uc->recv.len;
        proxy_pump(uc, ctx);
        if (uc->recv.len >= before) break;  // 搬不动（客户端没了）
      }
      if (proxy_resume_upstream(uc, ctx)) return;  // 续传接管 ctx，别收尾
      proxy_finish_client(live_client(uc, ctx), ctx);
    }
    ctx->state = PROXY_ST_DONE;
  } else if (ev == MG_EV_CLOSE) {
    struct mg_connection *c = live_client(uc, ctx);
    if (ctx->state == PROXY_ST_STREAM) {
      // 先搬完缓冲里的正文：背压期间上游结束要循环 pump（忽略高水位），否则尾部被丢 ⇒ 客户端见截断
      ctx->draining = 1;
      for (int guard = 0; guard < 512 && ctx->state == PROXY_ST_STREAM; guard++) {
        size_t before = uc->recv.len;
        proxy_pump(uc, ctx);
        if (uc->recv.len >= before) break;
      }
    }
    if (ctx->state == PROXY_ST_AWAIT) {
      if (c != NULL) proxy_reject(c, 502, "upstream-closed");  // 上游没回头就关
    } else if (ctx->state == PROXY_ST_STREAM) {
      if (proxy_resume_upstream(uc, ctx)) return;  // 上游提前断：续传接管 ctx（不 fin/free）
      proxy_finish_client(c, ctx);              // 无法续传：按已发长度收尾
    }
    ctx->state = PROXY_ST_DONE;
    uc->fn_data = NULL;
    free(ctx);
  }
}

/* ---------------- 入口 ---------------- */

void proxy_handle(struct mg_connection *c, struct mg_http_message *hm) {
  char url[PROXY_URL_MAX];
  char b64[PROXY_B64_MAX];
  char json[PROXY_JSON_MAX];
  struct mg_addr pre;
  struct mg_str hoststr;
  struct ProxyCtx *ctx;
  struct mg_connection *uc;
  const char *tail;
  size_t host_len;
  int n, hn = 0, ninj = 0;
  bool https_target;

  n = mg_http_get_var(&hm->query, "u", url, sizeof(url));
  if (n <= 0) {
    proxy_reject(c, 400, "missing-url");  // TODO(未取证)：缺 u 的原因串规格未给，暂用 missing-url
    return;
  }
  size_t ulen = strlen(url);
  if (ulen >= 7 && mg_strcasecmp(mg_str_n(url, 7), mg_str("http://")) == 0) {
    https_target = false;
  } else if (ulen >= 8 && mg_strcasecmp(mg_str_n(url, 8), mg_str("https://")) == 0) {
    https_target = true;
  } else {
    proxy_reject(c, 400, "bad-scheme");  // 简报 §2：只允许 http/https
    return;
  }

  hoststr = mg_url_host(url);  // src/mongoose.c:16751 url.c
  host_len = hoststr.len;
  if (host_len == 0 || host_len >= PROXY_HOST_MAX) {
    proxy_reject(c, 400, "bad-url");  // TODO(未取证)：无主机名的原因串规格未给
    return;
  }
  tail = hoststr.buf + host_len;
  if (literal_addr(hoststr.buf, host_len, &pre) && proxy_addr_denied(&pre)) {
    proxy_reject(c, 403, "internal-target");  // IP 字面量（含 localhost）在上线前就拒
    return;
  }

  ctx = (struct ProxyCtx *) calloc(1, sizeof(*ctx));
  if (ctx == NULL) {
    proxy_reject(c, 502, "proxy-oom");  // TODO(未取证)：OOM 原因串规格未给
    return;
  }
  snprintf(ctx->url, sizeof(ctx->url), "%s", url);
  memcpy(ctx->host, hoststr.buf, host_len);
  ctx->host[host_len] = '\0';
  if (ctx->host[0] == '[') {  // 中括号主机名：mg_aton 不认 [::1]，摘掉再判
    char bare[PROXY_HOST_MAX];
    snprintf(bare, sizeof(bare), "%s", ctx->host);
    if (bare[0] == '[' && bare[strlen(bare) - 1] == ']') {
      bare[strlen(bare) - 1] = '\0';
      memmove(bare, bare + 1, strlen(bare) - 1);
      bare[strlen(bare)] = '\0';
    }
    if (mg_aton(mg_str(bare), &pre) && proxy_addr_denied(&pre)) {
      free(ctx);
      proxy_reject(c, 403, "internal-target");
      return;
    }
  }

  // Host 头带端口（非默认端口才带，与 http.client 的线上形状一致）
  {
    int port = (int) mg_url_port(url);
    int dflt = https_target ? 443 : 80;
    const char *colon = (const char *) memchr(hoststr.buf, ':', host_len);
    if (port != dflt && (port != 0 || colon != NULL))
      snprintf(ctx->host, sizeof(ctx->host), "%s:%d", ctx->host, port);
  }

  // 请求路径：scheme://host[:port] 之后原样（已编码的串不再二次编码，见规格 §六.3）
  while (*tail == ':') {
    tail++;
    while (*tail >= '0' && *tail <= '9') tail++;
  }
  if (*tail == '\0') {
    snprintf(ctx->path, sizeof(ctx->path), "/");
  } else {
    snprintf(ctx->path, sizeof(ctx->path), "%s", tail);
  }

  // h = base64(JSON 头)：非法 base64 / 非法 JSON ⇒ 400 bad-headers
  b64[0] = '\0';
  hn = mg_http_get_var(&hm->query, "h", b64, sizeof(b64));
  if (hn > 0 && b64[0] != '\0') {
    char *p;
    for (p = b64; *p != '\0'; p++) {
      if (*p == ' ') *p = '+';  // mg_url_decode 把 '+' 解成空格（src/mongoose.c:1536）⇒ 还原
    }
    size_t dl = mg_base64_decode(b64, strlen(b64), json, sizeof(json));
    if (dl == 0 || memchr(json, '\0', dl) != NULL) {
      free(ctx);
      proxy_reject(c, 400, "bad-headers");
      return;
    }
    ninj = parse_inject(json, dl, ctx->inj, PROXY_MAX_HDRS);
    if (ninj < 0) {
      free(ctx);
      proxy_reject(c, 400, "bad-headers");
      return;
    }
    ctx->ninj = ninj;
  }

  // 透传客户端 Range（注入头不得覆盖它）
  {
    struct mg_str *rng = mg_http_get_header(hm, "Range");
    if (rng != NULL && rng->len > 0 && rng->len < PROXY_RANGE_MAX) {
      memcpy(ctx->range, rng->buf, rng->len);
      ctx->range[rng->len] = '\0';
    }
  }

  // 续传基线：客户端 Range 为空 ⇒ base 0；"bytes=N-" ⇒ base N（无结束位才允许续传）；其余 ⇒ -1
  ctx->base_off = 0;
  if (ctx->range[0] != '\0') {
    const char *q = ctx->range;
    if (strncmp(q, "bytes=", 6) != 0) {
      ctx->base_off = -1;
    } else {
      long long v = 0; int ok = 0;
      q += 6;
      while (*q >= '0' && *q <= '9') { v = v * 10 + (*q - '0'); q++; ok = 1; }
      if (!ok || *q != '-' || q[1] != '\0') ctx->base_off = -1;
      else ctx->base_off = v;
    }
  }

  ctx->client = c;
  ctx->client_id = c->id;
  ctx->https = https_target;
  ctx->start = mg_millis();
  ctx->state = PROXY_ST_AWAIT;
  ctx->content_len = -1;

  uc = mg_http_connect(c->mgr, ctx->url, proxy_up_cb, ctx);
  if (uc == NULL) {
    free(ctx);
    proxy_reject(c, 502, "upstream-failed");
    return;
  }
  c->is_resp = 1;  // 正文由上游事件驱动续写，库不要提前收尾
}
