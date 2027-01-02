#include <iostream>
#include <atomic>
#include <string>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <cstdint>
#include <vector>
#include <map>
#include <set>
#include <algorithm>
#include <cstring>
#include <cctype>
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <process.h>
#else
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/socket.h>
#include <netdb.h>
#include <arpa/inet.h>
#include <unistd.h>
#include <dirent.h>
#include <pthread.h>
#include <spawn.h>
#include <sys/wait.h>
#include <fcntl.h>     /* 2027-01-02: O_WRONLY/O_CREAT/O_TRUNC for the curl -w capture */
extern char **environ;
#endif
#include "http_server.hpp"
#include "json.hpp"
#include "song.hpp"
//#include "queue.hpp"
#include "mpdqueue.hpp"
#include "library.hpp"
#include "proxy.hpp"   // G7-S3 同源转发
#include "queue_play_logic.h"
#include "settings_store.h"   /* 端口设置：.mpd/aurmpd-settings.json（C 单元，extern "C" 已包好） */
#include "api_paths.h"        /* C-11：/api/* 路径常量的唯一权威定义（逐字节等于原字面量） */
#include "config.h"           /* B8 能力自报：YMPD_VERSION_* 与 WITH_MPD_HOST_CHANGE / HAVE_MPD_MUSIC_DIRECTORY 探测位 */


using json = nlohmann::json;

Mpdqueue SQ;
Library LQ;

/*
 * 队列/播放状态的唯一真相是 mpd，内部队列 SQ 只是 mpd 队列的镜像。
 * 轮询线程 (mpd_poll) 在连接成功、以及 mpd queue_version 变化（外部 mpc /
 * 其它客户端改动）时会调用 queue_sync_from_mpd() 重建 SQ；所以 HTTP 侧对
 * SQ 的读写都用 mpd_lock 串行化，避免重建过程中读到半成品 vector。
 * mpd_lock 是递归锁，与 mpd_poll 持锁调用兼容。
 */
extern "C" void queue_sync_from_mpd(void) {
    SQ.syncFromMpd();
}

/* 2026-12-30: 看门狗用的队列快照（从内部镜像 SQ 写，格式与 mpd_client.c 的 audio_queue_save 相同，
 * 使 audio_queue_restore() 能在 mpd 重启后把队列加回去）。state=0 表示不自动续播。 */
extern "C" int queue_write_restart_snapshot(void) {
    mpd_lock();
    FILE *f = fopen(".mpd/aurmpd-restart-queue", "wb");
    if (f == NULL) {
        mpd_unlock();
        return -1;
    }
    fprintf(f, "aurmpd-restart-queue v1\n");
    fprintf(f, "state 0\nvolume -1\nsongpos -1\n");
    fprintf(f, "repeat 0\nsingle 0\nrandom 0\nconsume 0\ncrossfade 0\n");
    int n = 0;
    for (auto it = SQ.begin(); it != SQ.end(); ++it) {
        std::string u = it->getURL();
        if (u.empty()) continue;
        char enc[65536];
        mpd_uri_encode(u.c_str(), enc, sizeof(enc));
        fprintf(f, "uri %s\n", enc);
        n++;
    }
    fclose(f);
    mpd_unlock();
    return n > 0 ? 0 : -1;
}

/*
 * 2026-12-30：歌曲库快照。原实现 GET /api/library 在 mongoose 事件线程里持 mpd_lock 调
 * getMpdDB()（全库 list_all_meta，最长 mpd 超时 10s）⇒ 单线程事件循环停摆，整站 HTTP/WS 全卡。
 * 现在：GET 只置「要刷新」并立刻回上次快照；全库扫描在 mpd 轮询线程里做（library_refresh_if_needed），
 * 扫完替换快照。标志用 atomic，跨线程读写。
 */
static std::string s_libJson = "[]";
static std::atomic<bool> s_libDirty(true);   // 启动即有需求：连上 mpd 后第一个 poll tick 扫一次
extern "C" void library_refresh_if_needed(void) {
    if (!s_libDirty.exchange(false)) return;
    mpd_lock();
    LQ.clear();
    if (LQ.getMpdDB()) {
        s_libJson = LQ.allAlbumToJson();     // 快照写入也在锁内 ⇒ 读侧不会看到半成品
    } else {
        /* Refresh failed after clearing LQ: keep GET/POST consistent instead of
         * serving an old snapshot while album queries return []. */
        s_libJson = "[]";
    }
    mpd_unlock();
}

// SQ 的 JSON 快照，读操作与同步线程串行化
static std::string queueJson() {
    mpd_lock();
    std::string j = SQ.toJson();
    mpd_unlock();
    return j;
}

/*
 * JSON bodies come straight from the network (unauthenticated LAN clients), so
 * every field is checked for presence and type before use. A malformed body is
 * a 400, never an escaped json::exception (which terminated the process, i.e. a
 * trivial remote DoS).
 */

//解析请求 body 为 JSON；失败返回 false（调用方回 400）
static bool parseBody(struct mg_http_message *hm, json &out){
    try {
        std::string json_str = std::string(hm->body.buf,(int) hm->body.len);
        out = json::parse(json_str);
        return true;
    } catch (const json::exception& e) {
        std::cerr << "JSON parse error: " << e.what() << std::endl;
        return false;
    }
}

//查询某专辑的数据，id在post数据中；body 不合法返回 false
bool queryAlbum(struct mg_http_message *hm, std::string &out){
    json j;
    if(!parseBody(hm, j))
        return false;
    if(!j.is_object() || !j.contains("album") || !j["album"].is_string())
        return false;

    mpd_lock();
    out = LQ.AlbumToJson(j["album"].get<std::string>());
    mpd_unlock();
    return true;
}
// 把 json 数组里的曲目加入 mpd 队列；sidsOut（可为 NULL）按输入顺序收集每个条目的
// mpd song id（-1 表示该条加入失败）。返回第一个成功加入的 queue_sid（或 -1）。
// 调用方需已持有 mpd_lock（mpd_lock 为递归锁，内部再取也安全）。
static int addTracksArray(const json &jsonArray, std::vector<int> *sidsOut) {
    int queue_sid = -1;
    int queue_sid_t = -1;

    if(SQ.length() == 0) //如果SQ中没有歌曲，清空mpd的queue，以保持mpd和SQ的同步。
    {
        mpd_lock();
        if (mpd_conn_ready()) mpd_run_clear(mpd.conn);
        mpd_unlock();
    }

    // 遍历 JSON 数组
    for (const auto& item : jsonArray) {
        // 检查每个元素是否为对象
        if (item.is_object()) {
            std::string id = "";
            std::string title = "";
            std::string album = "";
            std::string artist = "";
            std::string url = "";
            std::string coverArt = "";
            int duration = 0;
            int track = 0;
            int year = 0;
            // 检查键是否存在并提取值
            if (item.contains("id") && item["id"].is_string())
                id = item["id"].get<std::string>();
            if (item.contains("title") && item["title"].is_string())
                title = item["title"].get<std::string>();
            if (item.contains("album") && item["album"].is_string())
                album = item["album"].get<std::string>();
            if (item.contains("artist") && item["artist"].is_string())
                artist = item["artist"].get<std::string>();
            if (item.contains("url") && item["url"].is_string())
                url = item["url"].get<std::string>();
            if (item.contains("duration") && item["duration"].is_number_integer())
                duration = item["duration"].get<int>();
            if (item.contains("track") && item["track"].is_number_integer())
                track = item["track"].get<int>();
            if (item.contains("year") && item["year"].is_number_integer())
                year = item["year"].get<int>();
            if (item.contains("coverArt") && item["coverArt"].is_string())
                coverArt = item["coverArt"].get<std::string>();                
            Song asong = Song(id, artist, title, album, url);
            asong.setDuration(duration);
            asong.setTrack(track);
            asong.setYear(year);
            asong.setCoverart(coverArt);
            queue_sid = SQ.addSong(asong);
            if (sidsOut != NULL) sidsOut->push_back(queue_sid);
            if((queue_sid != -1) && (queue_sid_t == -1))//记住第一个加入queue的id，作为返回值
                queue_sid_t = queue_sid;
        }
    }
    //根据当前queue补全song position信息
    SQ.makeupPos();
    return  queue_sid_t;
}

//根据post内容加入track到mpd的queue，并且返回第一个加入的queue_sid；body 不合法时 ok=false
int addTrackTompd(struct mg_http_message *hm, bool &ok){
    json jsonArray;
    ok = false;
    if(!parseBody(hm, jsonArray))
        return -1;
    // 检查解析结果是否为数组
    if (!jsonArray.is_array()) {
        std::cerr << "jsonArray not is_array" <<std::endl;
        return -1;
    }
    ok = true;
    return addTracksArray(jsonArray, NULL);
}
//根据post的track，删除该track在queue中；body 不合法返回 false
bool rmTrackBySid(struct mg_http_message *hm){
    json j;
    if(!parseBody(hm, j))
        return false;
    if(!j.is_object() || !j.contains("queue_sid") || !j["queue_sid"].is_number_integer())
        return false;

    SQ.removeSongBySid(j["queue_sid"].get<int>());
    return true;
}

// 400 响应：body 缺失/字段缺失/类型不符
static void replyBadRequest(struct mg_connection *c){
    mg_http_reply(c, 400, "Content-Type: application/json\r\n", "%s",
        "{\"error\":\"invalid request body\"}");
}

/*
 * Step 3: download dirs / favorites / downloads.
 * Files sit next to the other jukebox metadata under .mpd/:
 *   .mpd/aurmpd-download-dirs.json  {"dirs":[{"id":"d1","path":"..."}],"default":"..."}
 *   .mpd/aurmpd-favorites.json      {"version":2,"folders":[{id,name,items:[...]}]}
 *                                   (legacy {"items":[...]} is migrated to folder "default" on load)
 * Comments in this block stay ASCII-only on purpose (mingw rejects some unicode punctuation).
 */

static const char *kDlDirsFile = ".mpd/aurmpd-download-dirs.json";
static const char *kFavoritesFile = ".mpd/aurmpd-favorites.json";

static void replyJsonObj(struct mg_connection *c, int status, const json &j) {
    std::string body = j.dump();
    mg_http_reply(c, status, "Content-Type: application/json\r\n", "%s", body.c_str());
}

static bool readTextFile(const char *path, std::string &out) {
    FILE *f = fopen(path, "rb");
    if (f == NULL) return false;
    char buf[4096];
    size_t n = 0;
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) {
        if (out.size() + n > (3UL * 1024UL * 1024UL)) break;
        out.append(buf, n);
    }
    fclose(f);
    return !out.empty();
}

static bool parseJsonObjectText(const std::string &text, json &out) {
    try {
        out = json::parse(text);
        return out.is_object();
    } catch (const json::exception&) {
        return false;
    }
}

static bool readJsonObjectFile(const char *path, json &out) {
    std::string text;
    if (!readTextFile(path, text)) return false;
    return parseJsonObjectText(text, out);
}

static bool writeTextFileFull(const char *path, const std::string &data) {
    FILE *f = fopen(path, "wb");
    if (f == NULL) return false;
    size_t wr = fwrite(data.data(), 1, data.size(), f);
    fclose(f);
    return wr == data.size();
}

/* Atomic replace: write a sibling temp file, flush, then rename over the target. */
static bool writeTextFileAtomic(const char *path, const std::string &data) {
    std::string tmp = std::string(path) + ".tmp";
    FILE *f = fopen(tmp.c_str(), "wb");
    if (f == NULL) return false;
    size_t wr = fwrite(data.data(), 1, data.size(), f);
    bool ok = (wr == data.size());
    if (fflush(f) != 0) ok = false;
    fclose(f);
    if (!ok) { remove(tmp.c_str()); return false; }
#ifdef _WIN32
    if (!MoveFileExA(tmp.c_str(), path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        remove(tmp.c_str());
        return false;
    }
#else
    if (rename(tmp.c_str(), path) != 0) {
        remove(tmp.c_str());
        return false;
    }
#endif
    return true;
}

static std::string safeJsonString(const json &j, const char *key) {
    if (j.is_object() && j.contains(key) && j[key].is_string())
        return j[key].get<std::string>();
    return "";
}

/* ---------------- download dirs config ---------------- */

struct DownloadDirConfig {
    std::vector<std::string> paths;
    std::string dflt;
};

static DownloadDirConfig loadDownloadDirs(void) {
    DownloadDirConfig cfg;
    json stored;
    if (readJsonObjectFile(kDlDirsFile, stored)) {
        if (stored.contains("dirs") && stored["dirs"].is_array()) {
            for (const auto &d : stored["dirs"]) {
                if (!d.is_object()) continue;
                std::string p = safeJsonString(d, "path");
                if (!p.empty()) cfg.paths.push_back(p);
            }
        }
        cfg.dflt = safeJsonString(stored, "default");
    }
    return cfg;
}

static void replyDownloadDirs(struct mg_connection *c) {
    json out;
    out["dirs"] = json::array();
    out["default"] = "";
    json stored;
    if (readJsonObjectFile(kDlDirsFile, stored)) {
        if (stored.contains("dirs") && stored["dirs"].is_array()) {
            for (const auto &d : stored["dirs"]) {
                if (!d.is_object()) continue;
                std::string path = safeJsonString(d, "path");
                if (path.empty()) continue;
                json e;
                e["id"] = safeJsonString(d, "id");
                e["path"] = path;
                out["dirs"].push_back(e);
            }
        }
        out["default"] = safeJsonString(stored, "default");
    }
    replyJsonObj(c, 200, out);
}

static void saveDownloadDirs(struct mg_connection *c, struct mg_http_message *hm) {
    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    json in;
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in)) { replyBadRequest(c); return; }
    json dirsOut = json::array();
    std::vector<std::string> paths;
    if (in.contains("dirs") && in["dirs"].is_array()) {
        for (const auto &d : in["dirs"]) {
            if (!d.is_object()) continue;
            std::string path = safeJsonString(d, "path");
            if (path.empty()) continue;
            std::string id = safeJsonString(d, "id");
            if (id.empty()) id = "d" + std::to_string((int) dirsOut.size() + 1);
            json e;
            e["id"] = id;
            e["path"] = path;
            dirsOut.push_back(e);
            paths.push_back(path);
        }
    }
    std::string dflt = safeJsonString(in, "default");
    if (paths.empty()) {
        dflt = "";
    } else {
        bool found = false;
        for (size_t i = 0; i < paths.size(); ++i) {
            if (paths[i] == dflt) { found = true; break; }
        }
        if (!found) {
            json err;
            err["error"] = "default must be one of dirs";
            replyJsonObj(c, 400, err);
            return;
        }
    }
    json out;
    out["dirs"] = dirsOut;
    out["default"] = dflt;
    if (!writeTextFileFull(kDlDirsFile, out.dump())) {
        json err;
        err["error"] = "cannot write download dirs file";
        replyJsonObj(c, 500, err);
        return;
    }
    json ok;
    ok["status"] = 1;
    replyJsonObj(c, 200, ok);
}

/* ---------------- settings: HTTP listening port ----------------
 * File shape:  .mpd/aurmpd-settings.json   {"version":1,"port":8600}
 * Semantics:  write + restart to take effect. src/main.cpp has the only
 * mg_http_listen() call site in this repo, so a saved port shows up on the
 * next aurmpd start; nothing here (re)opens a listener at runtime.
 * Precedence: -p command line > this file > default 8600.
 * Legal port: 1024..65535 and != 6600 (mpd's own port). The backend is the
 * authority; the UI validates the same rule before it sends.
 * http_cmdline_port() is defined in src/main.cpp (its -p value) and declared
 * here locally, because this round may not touch http_server.hpp.
 */
extern "C" int http_cmdline_port(void);

static void replySettingsPort(struct mg_connection *c) {
    char err[160];
    int saved, eff, cmd;
    json out;
    err[0] = '\0';
    saved = settings_read_port(SETTINGS_FILE_PATH, 0, err, sizeof err);   /* 0 = 文件里没有可用值 */
    eff = http_local_port();
    cmd = http_cmdline_port();
    out["ok"] = true;
    out["saved"] = saved;
    out["effective"] = eff;
    out["restart_needed"] = (saved > 0 && saved != eff);
    out["source"] = (cmd > 0) ? "cmdline" : ((saved > 0) ? "config" : "default");
    replyJsonObj(c, 200, out);
}

static void saveSettingsPort(struct mg_connection *c, struct mg_http_message *hm) {
    int port, eff;
    json in, out, err;
    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in)) { replyBadRequest(c); return; }
    /* 取整数用本文件既有的手段（nlohmann：is_number_integer + get<int>()，见 rmTrackBySid） */
    if (!in.is_object() || !in.contains("port") || !in["port"].is_number_integer()) {
        err["error"] = "port must be an integer";
        replyJsonObj(c, 400, err);
        return;
    }
    port = in["port"].get<int>();
    if (settings_port_valid(port) == 0) {
        err["error"] = "port must be 1024-65535 and must not be 6600 (mpd's own port)";
        replyJsonObj(c, 400, err);
        return;
    }
    if (settings_write_port(SETTINGS_FILE_PATH, port) != 0) {
        err["error"] = "cannot write settings file";
        replyJsonObj(c, 500, err);
        return;
    }
    eff = http_local_port();
    out["ok"] = true;
    out["saved"] = true;                                   /* 已写进文件 */
    out["effective"] = eff;                                /* 本次进程真正在听的口 */
    out["restart_needed"] = (port != eff);                 /* 写了重启才生效 */
    out["source"] = (http_cmdline_port() > 0) ? "cmdline" : "config";
    replyJsonObj(c, 200, out);
}

/* ---------------- settings: queue cache file limit (2027-01-02) ----------------
 * File shape:  .mpd/aurmpd-settings.json   {"version":1,"port":8600,"cache-max-files":10}
 * Runtime shape: the cache scheduler keeps the value in g_cacheMaxFiles (see the
 * cache section), so POST takes effect on the next prefetch/eviction - NO restart.
 * Legal range and default: SETTINGS_CACHE_MIN / SETTINGS_CACHE_MAX /
 * SETTINGS_CACHE_DEFAULT in src/settings_store.h (10 / 200 / 10). An out-of-range
 * POST is a 400 and writes nothing; the same range is what the frontend validates.
 * Response shape (both verbs):
 *   {"ok":true,"cache_max_files":N,"max":N,"min":10,"max_allowed":200,"default":10,
 *    "source":"config|default"}
 * "max" is the CURRENT limit (the key aurial/src/js/jsx/cacheStore.js reads), and
 * "cache_max_files" carries the same number under the spec name. "max_allowed" is
 * the upper bound, so the range never lives only in the frontend.
 * The cache-limit getters live in the cache section below; forward-declared here
 * because this endpoint is registered above it.
 */
static int cacheLimitGet(void);
static void cacheLimitSetRuntime(int v);
/* 2.0.0 local library directory setting (implementation lives in the cache
 * helper block below so it can use cacheDirPath/utf8ToWide). */
static void replySettingsLocalLibrary(struct mg_connection *c);
static void saveSettingsLocalLibrary(struct mg_connection *c, struct mg_http_message *hm);
static void replyFsDirs(struct mg_connection *c, struct mg_http_message *hm);
static void replyMintBook(struct mg_connection *c, struct mg_http_message *hm);
static void saveMintBook(struct mg_connection *c, struct mg_http_message *hm);

static void replySettingsCache(struct mg_connection *c) {
    json out;
    int cur = cacheLimitGet();
    out["ok"] = true;
    out["cache_max_files"] = cur;
    out["max"] = cur;
    out["min"] = SETTINGS_CACHE_MIN;
    out["max_allowed"] = SETTINGS_CACHE_MAX;
    out["default"] = SETTINGS_CACHE_DEFAULT;
    out["source"] = "config";   /* a saved value, the default, or a clamped saved value */
    replyJsonObj(c, 200, out);
}

static void saveSettingsCache(struct mg_connection *c, struct mg_http_message *hm) {
    int value, eff;
    json in, out, err;

    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in)) { replyBadRequest(c); return; }
    /* "max" is the key the frontend sends; "cache_max_files" is accepted as an alias */
    if (!in.is_object() ||
        (!in.contains("max") && !in.contains("cache_max_files"))) {
        err["error"] = "max must be an integer";
        replyJsonObj(c, 400, err);
        return;
    }
    {
        const json &v = in.contains("max") ? in["max"] : in["cache_max_files"];
        if (!v.is_number_integer()) {
            err["error"] = "max must be an integer";
            replyJsonObj(c, 400, err);
            return;
        }
        value = v.get<int>();
    }
    if (settings_cache_max_valid(value) == 0) {
        err["error"] = "max must be " + std::to_string(SETTINGS_CACHE_MIN) + "-" +
                       std::to_string(SETTINGS_CACHE_MAX);
        replyJsonObj(c, 400, err);
        return;
    }
    if (settings_write_cache_max(SETTINGS_FILE_PATH, value) != 0) {
        err["error"] = "cannot write settings file";
        replyJsonObj(c, 500, err);
        return;
    }
    cacheLimitSetRuntime(value);          /* takes effect on the next prefetch/eviction */
    eff = cacheLimitGet();
    out["ok"] = true;
    out["cache_max_files"] = eff;
    out["max"] = eff;
    out["min"] = SETTINGS_CACHE_MIN;
    out["max_allowed"] = SETTINGS_CACHE_MAX;
    out["default"] = SETTINGS_CACHE_DEFAULT;
    out["source"] = "config";
    out["saved"] = true;
    out["restart_needed"] = false;        /* runtime value, no restart involved */
    replyJsonObj(c, 200, out);
}

/* ---------------- favorites (v2: multiple folders, legacy v1 auto-migrated) ---------------- */

static const char *kDefaultFavFolderId = "default";
/* UTF-8 bytes of the Chinese default folder name, kept ASCII-only in source for mingw. */
static const char *kDefaultFavFolderName = "\xe9\xbb\x98\xe8\xae\xa4\xe6\x94\xb6\xe8\x97\x8f\xe5\xa4\xb9";
static const size_t kFavoritesMaxBytes = 1024UL * 1024UL;

static void replyFavError(struct mg_connection *c, int status, const std::string &msg) {
    json err;
    err["error"] = msg;
    replyJsonObj(c, status, err);
}

static std::string favText(const json &j, const char *key) {
    if (j.is_object() && j.contains(key) && j[key].is_string())
        return j[key].get<std::string>();
    return "";
}

static std::string favScalarText(const json &j, const char *key) {
    if (!j.is_object() || !j.contains(key)) return "";
    const json &v = j[key];
    if (v.is_string()) return v.get<std::string>();
    if (v.is_number_integer()) return std::to_string(v.get<long long>());
    if (v.is_number_unsigned()) return std::to_string(v.get<unsigned long long>());
    return "";
}

/* Dedupe key: id, else url, else source + rid/uid/musicrid. Empty when item has none. */
static std::string favItemKey(const json &it) {
    if (!it.is_object()) return "";
    std::string id = favScalarText(it, "id");
    if (!id.empty()) return "id:" + id;
    std::string url = favScalarText(it, "url");
    if (!url.empty()) return "url:" + url;
    std::string rid = favScalarText(it, "rid");
    if (rid.empty()) rid = favScalarText(it, "uid");
    if (rid.empty()) rid = favScalarText(it, "musicrid");
    if (!rid.empty()) return "src:" + favScalarText(it, "source") + ":rid:" + rid;
    return "";
}

static json favMakeDefaultFolder(void) {
    json f;
    f["id"] = kDefaultFavFolderId;
    f["name"] = kDefaultFavFolderName;
    f["items"] = json::array();
    return f;
}

static bool favIsDefaultFolder(const json &f) {
    return f.is_object() && favText(f, "id") == kDefaultFavFolderId;
}

/* Normalize stored data (v1 {items} or v2 {folders}) into the canonical v2 document. */
static json favNormalizeDoc(const json &stored) {
    json folders = json::array();
    bool hasDefault = false;
    if (stored.is_object() && stored.contains("folders") && stored["folders"].is_array()) {
        std::set<std::string> seenIds;
        for (const auto &f : stored["folders"]) {
            if (!f.is_object()) continue;
            std::string id = favText(f, "id");
            if (id.empty() || seenIds.count(id)) continue;
            seenIds.insert(id);
            json nf;
            nf["id"] = id;
            std::string name = favText(f, "name");
            nf["name"] = name.empty() ? id : name;
            nf["items"] = (f.contains("items") && f["items"].is_array()) ? f["items"] : json::array();
            if (id == kDefaultFavFolderId) hasDefault = true;
            folders.push_back(nf);
        }
    }
    if (!hasDefault) {
        json def = favMakeDefaultFolder();
        if (stored.is_object() && stored.contains("items") && stored["items"].is_array())
            def["items"] = stored["items"];
        folders.insert(folders.begin(), def);
    }
    json doc;
    doc["version"] = 2;
    doc["folders"] = folders;
    return doc;
}

static json favLoadDoc(void) {
    json stored;
    if (readJsonObjectFile(kFavoritesFile, stored)) return favNormalizeDoc(stored);
    return favNormalizeDoc(json::object());
}

/* Client view: folders + legacy "items" (default folder items, else dedup union). */
static json favDocForClient(const json &doc) {
    json out = doc;
    out["version"] = 2;
    json items = json::array();
    bool foundDefault = false;
    for (const auto &f : doc["folders"]) {
        if (favIsDefaultFolder(f) && f["items"].is_array()) {
            items = f["items"];
            foundDefault = true;
            break;
        }
    }
    if (!foundDefault) {
        std::set<std::string> seen;
        for (const auto &f : doc["folders"]) {
            if (!f.is_object() || !f["items"].is_array()) continue;
            for (const auto &it : f["items"]) {
                std::string k = favItemKey(it);
                if (!k.empty() && seen.count(k)) continue;
                if (!k.empty()) seen.insert(k);
                items.push_back(it);
            }
        }
    }
    out["items"] = items;
    return out;
}

static int favFindFolder(const json &doc, const std::string &ref) {
    if (!doc.contains("folders") || !doc["folders"].is_array()) return -1;
    for (size_t i = 0; i < doc["folders"].size(); ++i) {
        if (favText(doc["folders"][i], "id") == ref) return (int) i;
    }
    for (size_t i = 0; i < doc["folders"].size(); ++i) {
        if (favText(doc["folders"][i], "name") == ref) return (int) i;
    }
    return -1;
}

static int favDefaultFolderIndex(const json &doc) {
    return favFindFolder(doc, kDefaultFavFolderId);
}

static std::string favNewFolderId(const json &doc) {
    std::set<std::string> ids;
    for (const auto &f : doc["folders"]) {
        if (f.is_object()) ids.insert(favText(f, "id"));
    }
    for (int n = 1; n < 100000; ++n) {
        std::string id = "f" + std::to_string(n);
        if (!ids.count(id)) return id;
    }
    return "f" + std::to_string((long long) time(NULL));
}

/* Create a folder when ref matches neither id nor name (ref is used as the new name). */
static int favEnsureFolder(json &doc, const std::string &ref) {
    std::string want = ref.empty() ? std::string(kDefaultFavFolderId) : ref;
    int idx = favFindFolder(doc, want);
    if (idx >= 0) return idx;
    json nf;
    nf["id"] = favNewFolderId(doc);
    nf["name"] = (want == kDefaultFavFolderId) ? std::string(kDefaultFavFolderName) : want;
    nf["items"] = json::array();
    doc["folders"].push_back(nf);
    return (int) doc["folders"].size() - 1;
}

static std::string favUniqueFolderName(const json &doc, const std::string &base, const std::string &skipId) {
    std::set<std::string> names;
    for (const auto &f : doc["folders"]) {
        if (!f.is_object()) continue;
        if (!skipId.empty() && favText(f, "id") == skipId) continue;
        names.insert(favText(f, "name"));
    }
    if (!names.count(base)) return base;
    for (int n = 2; n < 100000; ++n) {
        std::string candidate = base + " (" + std::to_string(n) + ")";
        if (!names.count(candidate)) return candidate;
    }
    return base + " (" + std::to_string((long long) time(NULL)) + ")";
}

static void favAppendItems(json &folder, const json &list) {
    if (!folder.is_object()) return;
    if (!folder.contains("items") || !folder["items"].is_array()) folder["items"] = json::array();
    std::set<std::string> seen;
    for (const auto &it : folder["items"]) {
        std::string k = favItemKey(it);
        if (!k.empty()) seen.insert(k);
    }
    for (const auto &it : list) {
        if (!it.is_object()) continue;
        std::string k = favItemKey(it);
        if (!k.empty() && seen.count(k)) continue;
        if (!k.empty()) seen.insert(k);
        folder["items"].push_back(it);
    }
}

static bool favWriteDoc(struct mg_connection *c, const json &doc) {
    std::string body = doc.dump();
    if (body.size() > kFavoritesMaxBytes) {
        replyFavError(c, 400, "favorites file would exceed 1MB limit");
        return false;
    }
    if (!writeTextFileAtomic(kFavoritesFile, body)) {
        replyFavError(c, 500, "cannot write favorites file");
        return false;
    }
    return true;
}

static void favReplyDoc(struct mg_connection *c, const json &doc, const json *extraFolder) {
    json out = favDocForClient(doc);
    out["status"] = 1;
    if (extraFolder != NULL) out["folder"] = *extraFolder;
    replyJsonObj(c, 200, out);
}

static void replyFavorites(struct mg_connection *c) {
    json doc = favLoadDoc();
    replyJsonObj(c, 200, favDocForClient(doc));
}

static void saveFavorites(struct mg_connection *c, struct mg_http_message *hm) {
    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    if (hm->body.len > kFavoritesMaxBytes) {
        replyFavError(c, 400, "favorites payload too large");
        return;
    }
    json in;
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in)) { replyBadRequest(c); return; }

    json doc = favLoadDoc();
    std::string action = favText(in, "action");

    if (action.empty()) {
        /* Legacy shapes: {items:[...]} replaces default folder, {item:{...}} adds one. */
        int di = favDefaultFolderIndex(doc);
        if (in.contains("items") && in["items"].is_array()) {
            if (di < 0) di = favEnsureFolder(doc, kDefaultFavFolderId);
            doc["folders"][di]["items"] = in["items"];
            if (in.contains("item") && in["item"].is_object()) {
                json one = json::array();
                one.push_back(in["item"]);
                favAppendItems(doc["folders"][di], one);
            }
        } else if (in.contains("item") && in["item"].is_object()) {
            if (di < 0) di = favEnsureFolder(doc, kDefaultFavFolderId);
            json one = json::array();
            one.push_back(in["item"]);
            favAppendItems(doc["folders"][di], one);
        } else {
            if (di < 0) di = favEnsureFolder(doc, kDefaultFavFolderId);
            doc["folders"][di]["items"] = json::array();
        }
        if (!favWriteDoc(c, doc)) return;
        favReplyDoc(c, doc, NULL);
        return;
    }

    if (action == "add") {
        if (!in.contains("items") || !in["items"].is_array()) {
            replyFavError(c, 400, "action add requires items array");
            return;
        }
        std::string ref = favText(in, "folder");
        int fi = favEnsureFolder(doc, ref);
        favAppendItems(doc["folders"][fi], in["items"]);
        if (!favWriteDoc(c, doc)) return;
        favReplyDoc(c, doc, NULL);
        return;
    }

    if (action == "remove") {
        std::string ref = favText(in, "folder");
        if (ref.empty()) ref = kDefaultFavFolderId;
        int fi = favFindFolder(doc, ref);
        if (fi < 0) { replyFavError(c, 400, "folder not found"); return; }
        if (!in.contains("ids") || !in["ids"].is_array()) {
            replyFavError(c, 400, "action remove requires ids array");
            return;
        }
        std::set<std::string> removeIds;
        for (const auto &idv : in["ids"]) {
            if (idv.is_string()) removeIds.insert(idv.get<std::string>());
            else if (idv.is_number_integer()) removeIds.insert(std::to_string(idv.get<long long>()));
        }
        json kept = json::array();
        for (const auto &it : doc["folders"][fi]["items"]) {
            std::string id = favScalarText(it, "id");
            std::string key = favItemKey(it);
            if (removeIds.count(id) || removeIds.count(key)) continue;
            kept.push_back(it);
        }
        doc["folders"][fi]["items"] = kept;
        if (!favWriteDoc(c, doc)) return;
        favReplyDoc(c, doc, NULL);
        return;
    }

    if (action == "createFolder") {
        std::string name = favText(in, "name");
        if (name.empty()) { replyFavError(c, 400, "folder name required"); return; }
        std::string unique = favUniqueFolderName(doc, name, "");
        json nf;
        nf["id"] = favNewFolderId(doc);
        nf["name"] = unique;
        nf["items"] = json::array();
        doc["folders"].push_back(nf);
        if (!favWriteDoc(c, doc)) return;
        favReplyDoc(c, doc, &nf);
        return;
    }

    if (action == "renameFolder") {
        std::string ref = favText(in, "folder");
        int fi = favFindFolder(doc, ref);
        if (fi < 0) { replyFavError(c, 400, "folder not found"); return; }
        std::string name = favText(in, "name");
        if (name.empty()) { replyFavError(c, 400, "folder name required"); return; }
        std::string id = favText(doc["folders"][fi], "id");
        if (favText(doc["folders"][fi], "name") != name) {
            if (favUniqueFolderName(doc, name, id) != name) {
                replyFavError(c, 400, "folder name already exists");
                return;
            }
            doc["folders"][fi]["name"] = name;
        }
        if (!favWriteDoc(c, doc)) return;
        favReplyDoc(c, doc, &doc["folders"][fi]);
        return;
    }

    if (action == "deleteFolder") {
        std::string ref = favText(in, "folder");
        int fi = favFindFolder(doc, ref);
        if (fi < 0) { replyFavError(c, 400, "folder not found"); return; }
        if (favIsDefaultFolder(doc["folders"][fi])) {
            replyFavError(c, 400, "cannot delete default folder");
            return;
        }
        doc["folders"].erase(doc["folders"].begin() + fi);
        if (!favWriteDoc(c, doc)) return;
        favReplyDoc(c, doc, NULL);
        return;
    }

    replyFavError(c, 400, "unknown action: " + action);
}

/* ---------------- bookmarks (B6, 2027-01-01) ----------------
 * Storage follows favorites exactly: same metadata directory (.mpd/) and the
 * same atomic replace helper writeTextFileAtomic() (see kFavoritesFile and
 * favWriteDoc() above); no new location, no new write style.
 * File shape:  .mpd/aurmpd-bookmarks.json
 *   {"version":1,"items":[{id,title,artist,album,url,source,duration,createdAt}]}
 * Endpoints (API_BOOKMARK in src/api_paths.h, dispatch chain in callback_http):
 *   GET  /api/bookmark                              -> {"ok":true,"version":1,"items":[...]}
 *   POST /api/bookmark  {"action":"add","item":{...}}
 *   POST /api/bookmark  {"action":"delete","id":"b1"}
 * Both writes answer with the stored document, so the client re-reads the truth
 * from the server instead of assembling its own view.
 */

static const char *kBookmarksFile = ".mpd/aurmpd-bookmarks.json";
static const size_t kBookmarksMaxBytes = 1024UL * 1024UL;
static const size_t kBookmarksMaxItems = 500;

static void replyBookmarkError(struct mg_connection *c, int status, const std::string &msg) {
    json err;
    err["ok"] = false;
    err["error"] = msg;
    replyJsonObj(c, status, err);
}

/* Canonical (empty) document: {"version":1,"items":[]} plus whatever was stored. */
static json bookmarksLoadDoc(void) {
    json stored;
    json doc;
    doc["version"] = 1;
    doc["items"] = json::array();
    if (readJsonObjectFile(kBookmarksFile, stored) &&
        stored.contains("items") && stored["items"].is_array()) {
        for (const auto &it : stored["items"])
            if (it.is_object()) doc["items"].push_back(it);
    }
    return doc;
}

static std::string bookmarkNewId(const json &doc) {
    std::set<std::string> ids;
    for (const auto &it : doc["items"]) {
        if (it.is_object()) ids.insert(favText(it, "id"));
    }
    for (int n = 1; n < 1000000; ++n) {
        std::string id = "b" + std::to_string(n);
        if (!ids.count(id)) return id;
    }
    return "b" + std::to_string((long long) time(NULL));
}

/* Integer field of an item, 0 when absent/not an integer. get<> on a huge
 * unsigned can throw, so the read is guarded (this callback must not throw). */
static long long bookmarkNumber(const json &j, const char *key) {
    try {
        if (j.is_object() && j.contains(key) && j[key].is_number_integer())
            return (long long) j[key].get<long long>();
    } catch (const json::exception&) {
        return 0;
    }
    return 0;
}

static bool bookmarksWriteDoc(struct mg_connection *c, const json &doc) {
    std::string body = doc.dump();
    if (body.size() > kBookmarksMaxBytes) {
        replyBookmarkError(c, 400, "bookmarks file would exceed 1MB limit");
        return false;
    }
    if (!writeTextFileAtomic(kBookmarksFile, body)) {
        replyBookmarkError(c, 500, "cannot write bookmarks file");
        return false;
    }
    return true;
}

static void bookmarksReplyDoc(struct mg_connection *c, const json &doc) {
    json out = doc;
    out["ok"] = true;
    out["status"] = 1;
    replyJsonObj(c, 200, out);
}

static void replyBookmarks(struct mg_connection *c) {
    json doc = bookmarksLoadDoc();
    json out = doc;
    out["ok"] = true;
    replyJsonObj(c, 200, out);
}

static void saveBookmark(struct mg_connection *c, struct mg_http_message *hm) {
    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    if (hm->body.len > kBookmarksMaxBytes) {
        replyBookmarkError(c, 400, "bookmarks payload too large");
        return;
    }
    json in;
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in)) { replyBadRequest(c); return; }

    std::string action = favText(in, "action");
    json doc = bookmarksLoadDoc();

    if (action == "add") {
        if (!in.contains("item") || !in["item"].is_object()) {
            replyBookmarkError(c, 400, "add needs an item object");
            return;
        }
        const json &it = in["item"];
        std::string url = favText(it, "url");
        if (url.empty()) {
            replyBookmarkError(c, 400, "item.url is required (a bookmark must be playable)");
            return;
        }
        if (doc["items"].size() >= kBookmarksMaxItems) {
            replyBookmarkError(c, 400, "bookmark limit is 500 items");
            return;
        }
        std::string title = favText(it, "title");
        json nb;
        nb["id"] = bookmarkNewId(doc);
        nb["title"] = title.empty() ? url : title;
        nb["artist"] = favText(it, "artist");
        nb["album"] = favText(it, "album");
        nb["url"] = url;
        nb["source"] = favText(it, "source");
        nb["duration"] = bookmarkNumber(it, "duration");
        nb["createdAt"] = (long long) time(NULL);
        doc["items"].push_back(nb);
        if (!bookmarksWriteDoc(c, doc)) return;
        bookmarksReplyDoc(c, doc);
        return;
    }

    if (action == "delete") {
        std::string id = favText(in, "id");
        if (id.empty()) {
            replyBookmarkError(c, 400, "delete needs an id");
            return;
        }
        for (size_t i = 0; i < doc["items"].size(); ++i) {
            if (doc["items"][i].is_object() && favText(doc["items"][i], "id") == id) {
                doc["items"].erase(doc["items"].begin() + (long) i);
                if (!bookmarksWriteDoc(c, doc)) return;
                bookmarksReplyDoc(c, doc);
                return;
            }
        }
        replyBookmarkError(c, 404, "bookmark id not found");
        return;
    }

    replyBookmarkError(c, 400, "unknown action: " + action);
}

/* ---------------- capabilities self-report (B8, 2027-01-01) ----------------
 * Every value here is exported from code facts of THIS build; nothing that this
 * server cannot do is listed.
 *   version     : YMPD_VERSION_MAJOR/MINOR/PATCH from config.h. That header is
 *                 generated from src/config.h.in:22-24 and the single source is
 *                 the repository VERSION file (CMakeLists.txt:12-21).
 *   endpoints   : kApiRoutes below. Every path is an API_* constant of
 *                 src/api_paths.h (the one authority for /api/* paths) and every
 *                 method agrees with the is_post_route / is_get_route check at
 *                 the top of callback_http(); the '*' suffixes are marked.
 *   ws_commands : MPD_CMDS(GEN_STR) (src/mpd_client.h:43-81, what this server
 *                 accepts) intersected with the names the frontend declares in
 *                 aurial/src/js/wsProtocol.js. The three host-change commands
 *                 compile only inside #ifdef WITH_MPD_HOST_CHANGE
 *                 (src/mpd_client.c:1074), so they are listed only in such a build.
 *   localLyrics : true when GET /api/lyrics/local can resolve mpd's
 *                 music_directory in this run (see lyric_music_root() below);
 *                 false means that endpoint answers 503. The bit is computed by
 *                 calling the SAME function the endpoint uses, so it can never
 *                 report true for a build/run whose endpoint would fail.
 */

/* B5/B8 (2027-01-01): the capabilities bit is computed by the local-lyrics root
 * resolver, which lives below in the local-lyrics section. Forward declarations
 * only - no behaviour lives here. */
#define LYRICS_PATH_CAP 4096
static int lyric_music_root(char *out, size_t outlen);

struct ApiRouteInfo {
    const char *path;
    bool is_get;
    bool is_post;
    bool is_pattern;   /* the constant carries '*' (mg_match wildcard suffix) */
};

static const ApiRouteInfo kApiRoutes[] = {
    {API_HELLO,              true,  false, false},
    {API_QUEUE,              true,  false, false},
    {API_QUEUE_ADD_STAR,     false, true,  true},
    {API_QUEUE_ADD_PLAY,     false, true,  false},
    {API_QUEUE_REPLACE_STAR, false, true,  true},
    {API_QUEUE_REPLACE_PLAY, false, true,  false},
    {API_QUEUE_DEL,          false, true,  false},
    {API_QUEUE_CACHE,        false, true,  false},
    {API_CACHE_STATS,        true,  false, false},
    {API_LIBRARY,            true,  true,  false},
    {API_SOURCES,            true,  true,  false},
    {API_DOWNLOAD_DIRS,      true,  true,  false},
    {API_FAVORITES,          true,  true,  false},
    {API_DOWNLOAD,           false, true,  false},
    {API_DOWNLOAD_STATUS,    true,  false, false},
    {API_SETTINGS_PORT,      true,  true,  false},
    {API_SETTINGS_CACHE,     true,  true,  false},   /* 2027-01-02: cache file limit */
    {API_SETTINGS_LOCAL_LIBRARY, true, true, false}, /* 2.0.0: local library directory */
    {API_FS_DIRS,            true,  false, false},   /* 2.0.0: directory picker listing */
    {API_MINT_BOOK,          true,  true,  false},   /* 2.0.0: server-side source book (mint book) */
    {API_PROXY,              true,  false, false},
    {API_CAPABILITIES,       true,  false, false},
    {API_LYRICS_LOCAL,       true,  false, false},
    {API_BOOKMARK,           true,  true,  false},
    {"/stream",              true,  false, false}   /* compatibility alias, same dispatch branch */
};

/* Names the frontend declares (aurial/src/js/wsProtocol.js, WS-cmd block). */
static const char *kWsFrontendCommands[] = {
    "MPD_API_GET_PLAYLISTS",
    "MPD_API_GET_PLAYLIST_SONGS",
    "MPD_API_SAVE_QUEUE",
    "MPD_API_ADD_PLAYLIST",
    "MPD_API_RM_PLAYLIST",
    "MPD_API_UPDATE_DB",
    "MPD_API_UPDATE_URL",   /* 2027-01-02: client-fed chain refresh (ws_commands self-report) */
    "MPD_API_GET_AUTOSTART",
    "MPD_API_SET_AUTOSTART",
    "MPD_API_GET_AUDIO_DEVICES",
    "MPD_API_SET_AUDIO_DEVICE",
    "MPD_API_PLAY_TRACK",
    "MPD_API_SET_NEXT",
    "MPD_API_SET_PREV",
    "MPD_API_SET_PLAY",
    "MPD_API_SET_PAUSE",
    "MPD_API_SET_STOP",
    "MPD_API_SET_VOLUME",
    "MPD_API_SET_SEEK",
    "MPD_API_TOGGLE_RANDOM",
    "MPD_API_TOGGLE_REPEAT",
    "MPD_API_TOGGLE_SINGLE",
    "MPD_API_TOGGLE_CONSUME",
    "MPD_API_GET_OUTPUTS",
    "MPD_API_TOGGLE_OUTPUT",
    "MPD_API_TOGGLE_CROSSFADE"
};

static int wsCommandImplemented(const char *name) {
    if (strcmp(name, "MPD_API_GET_MPDHOST") == 0 ||
        strcmp(name, "MPD_API_SET_MPDHOST") == 0 ||
        strcmp(name, "MPD_API_SET_MPDPASS") == 0) {
#ifdef WITH_MPD_HOST_CHANGE
        return 1;
#else
        return 0;   /* switch case not compiled in this build (mpd_client.c:1074) */
#endif
    }
    return 1;
}

static void replyCapabilities(struct mg_connection *c) {
    char ver[32];
    json out;
    snprintf(ver, sizeof ver, "%d.%d.%d",
             (int) YMPD_VERSION_MAJOR, (int) YMPD_VERSION_MINOR, (int) YMPD_VERSION_PATCH);
    out["ok"] = true;
    out["version"] = ver;
    out["version_source"] = "VERSION file -> CMakeLists.txt -> config.h YMPD_VERSION_*";
    out["endpoints"] = json::array();
    for (size_t i = 0; i < sizeof kApiRoutes / sizeof kApiRoutes[0]; ++i) {
        const ApiRouteInfo &r = kApiRoutes[i];
        if (r.is_get) {
            json e;
            e["method"] = "GET";
            e["path"] = r.path;
            e["pattern"] = r.is_pattern;
            out["endpoints"].push_back(e);
        }
        if (r.is_post) {
            json e;
            e["method"] = "POST";
            e["path"] = r.path;
            e["pattern"] = r.is_pattern;
            out["endpoints"].push_back(e);
        }
    }
    out["ws_commands"] = json::array();
    {
        static const char *server_cmds[] = { MPD_CMDS(GEN_STR) };
        size_t nsrv = sizeof server_cmds / sizeof server_cmds[0];
        size_t nfront = sizeof kWsFrontendCommands / sizeof kWsFrontendCommands[0];
        for (size_t i = 0; i < nsrv; ++i) {
            int impl = wsCommandImplemented(server_cmds[i]);
            for (size_t j = 0; j < nfront; ++j) {
                if (strcmp(server_cmds[i], kWsFrontendCommands[j]) == 0) {
                    if (impl != 0) out["ws_commands"].push_back(server_cmds[i]);
                    break;
                }
            }
        }
    }
    /* localLyrics: same resolver, same run as GET /api/lyrics/local.
     * 1 = a root was resolved => the endpoint will look for the sidecar file.
     * 0 = no root => the endpoint answers 503 (http_server.cpp 503 branch). */
    {
        char lroot[LYRICS_PATH_CAP];
        lroot[0] = '\0';
        out["localLyrics"] = (lyric_music_root(lroot, sizeof lroot) != 0);
    }
    replyJsonObj(c, 200, out);
}

/* ---------------- local lyrics sidecar (B5, 2027-01-01) ----------------
 * GET /api/lyrics/local?path=<path relative to mpd music_directory>
 * Reads the ".lrc" sidecar of the song with the same name.
 *
 * The root is not a config value of this server: mpd owns music_directory and
 * the only general way to learn it is to ask the connected mpd (stats). libmpdclient
 * exposes it as mpd_audio_info.music_directory; CMake probes that field
 * (HAVE_MPD_MUSIC_DIRECTORY in config.h). When the field is not available the
 * endpoint says so with 503 - it never guesses a root.
 *
 * Hard rules (the reason this endpoint is allowed to read files at all):
 *   - `path` must be RELATIVE: no leading '/' or '\\', no drive letter "X:",
 *     no UNC, no ':' at all, no backslash, no control character;
 *   - no '.' / '..' segment, no empty segment ('//'), so the joined path cannot
 *     climb out of the root;
 *   - the joined path is checked to start with the root before it is opened.
 * Anything suspicious answers 400 with a short JSON body; a missing sidecar
 * answers 404. Success is the raw UTF-8 file as text/plain; charset=utf-8.
 */

#define LYRICS_MAX_FILE_BYTES (512UL * 1024UL)

static void replyLyricError(struct mg_connection *c, int status, const char *msg, const char *path) {
    json err;
    err["ok"] = false;
    err["error"] = msg;
    if (path != NULL) err["path"] = path;
    replyJsonObj(c, status, err);
}

/* 1 when p is a path relative to the music directory, 0 otherwise. ASCII-only logic. */
static int lyric_path_is_relative(const char *p) {
    size_t i, seg_start, seg_len;
    if (p == NULL || p[0] == '\0') return 0;
    if (strlen(p) >= LYRICS_PATH_CAP) return 0;
    if (p[0] == '/' || p[0] == '\\') return 0;
    for (i = 0; p[i] != '\0'; ++i) {
        unsigned char ch = (unsigned char) p[i];
        if (ch < 0x20 || ch == 0x7F) return 0;      /* control chars: no */
        if (ch == ':' || ch == '\\') return 0;      /* schemes / drive letters / windows sep */
    }
    seg_start = 0;
    for (i = 0; ; ++i) {
        if (p[i] == '/' || p[i] == '\0') {
            seg_len = i - seg_start;
            if (seg_len == 0) return 0;                               /* empty segment ('//' or trailing '/') */
            if (seg_len == 1 && p[seg_start] == '.') return 0;       /* '.' segment */
            if (seg_len == 2 && p[seg_start] == '.' && p[seg_start + 1] == '.') return 0;  /* '..' */
            if (p[i] == '\0') break;
            seg_start = i + 1;
        }
    }
    return 1;
}

/* B5 root source 1: mpd's music_directory, asked from the live connection.
 * 1 = wrote a root. Compiled only when this libmpdclient exposes the field
 * (HAVE_MPD_MUSIC_DIRECTORY, CMakeLists.txt probe). */
static int lyric_root_from_mpd(char *out, size_t outlen) {
#ifdef HAVE_MPD_MUSIC_DIRECTORY
    struct mpd_entity *entity;
    int ok = 0;
    out[0] = '\0';
    if (mpd_conn_ready() == 0) return 0;
    mpd_lock();
    if (mpd_send_stats_command(mpd.conn) != 0) {
        while ((entity = mpd_recv_entity(mpd.conn)) != NULL) {
            if (entity->type == MPD_RESPONSE_AUDIO) {
                const char *md = entity->entry.audio_info.music_directory;
                if (md != NULL && md[0] != '\0') {
                    strncpy(out, md, outlen - 1);
                    out[outlen - 1] = '\0';
                    ok = 1;
                }
            }
            mpd_entity_free(entity);
        }
        mpd_response_finish(mpd.conn);
    }
    if (ok == 0) mpd_connection_clear_error(mpd.conn);
    mpd_unlock();
    /* strip trailing separators so the containment check has one shape to compare */
    while (ok != 0 && outlen > 1) {
        size_t len = strlen(out);
        if (len == 0) { ok = 0; break; }
        if (out[len - 1] == '/' || out[len - 1] == '\\') out[len - 1] = '\0';
        else break;
    }
    return ok;
#else
    (void) out;
    (void) outlen;
    return 0;
#endif
}

/* Directory that holds this executable. Defined further below (see exeDirPath);
 * it is the same helper the cache dir uses (cacheDirPath), so "next to the exe"
 * has one meaning in this file. Forward declaration only.
 * Source chosen: /proc/self/exe (Linux) + GetModuleFileNameW (Windows), NOT
 * argv[0]. argv[0] is whatever the caller typed: a tray launcher / scheduled
 * task starts "aurmpd.exe" by bare name resolved through PATH, so argv[0] does
 * not reliably name the binary's folder, while the OS-filled image path does.
 * That folder is also where the shipped mpd keeps its config (observed
 * production fact: mpd.exe and mpd.conf sit in the same directory). */
static std::string exeDirPath(void);

/* B5 root source 2: parse music_directory out of <exe dir>/mpd.conf.
 * 1 = wrote a root. ASCII-only parsing rules:
 *   - a line whose first non-blank char is '#' is a comment: skipped;
 *   - 'music_directory' must start the trimmed line and must be followed by
 *     whitespace, so 'music_directoryX' is not a match;
 *   - the value must sit inside double quotes (mpd.conf quoting); a line whose
 *     quote is not closed is not a match;
 *   - '\' separators are folded to '/', so the root and the joined path have
 *     ONE shape (Windows APIs accept '/', Linux requires it);
 *   - on Windows '%NAME%' tokens are expanded with ExpandEnvironmentStringsA
 *     (a shipped mpd.conf may well spell its path with %LOCALAPPDATA%-style
 *     variables); expansion failure leaves the raw value;
 *   - trailing separators are stripped; an empty value is not a match.
 * The file is read per request (small file; edits take effect without restart). */
static int lyric_root_from_conf(char *out, size_t outlen) {
    std::string conf = exeDirPath() + "/mpd.conf";
    FILE *f = fopen(conf.c_str(), "rb");
    char line[4096];
    char value[LYRICS_PATH_CAP];
    size_t k, len;
    if (f == NULL) return 0;
    value[0] = '\0';
    while (fgets(line, sizeof line, f) != NULL) {
        const char *p = line;
        while (*p == ' ' || *p == '\t') p++;
        if (*p == '#') continue;
        if (strncmp(p, "music_directory", 15) != 0) continue;
        p += 15;
        if (*p != ' ' && *p != '\t') continue;
        while (*p == ' ' || *p == '\t') p++;
        if (*p != '"') continue;
        p++;
        k = 0;
        while (*p != '\0' && *p != '"' && k + 1 < sizeof value) { value[k++] = *p++; }
        if (*p != '"') continue;
        value[k] = '\0';
        if (value[0] != '\0') break;
    }
    fclose(f);
    if (value[0] == '\0') return 0;
#ifdef _WIN32
    if (strchr(value, '%') != NULL) {
        char exp[LYRICS_PATH_CAP];
        DWORD n = ExpandEnvironmentStringsA(value, exp, (DWORD) sizeof exp);
        if (n > 0 && n < (DWORD) sizeof exp) {
            size_t el = strlen(exp);
            if (el >= sizeof value) el = sizeof value - 1;
            memcpy(value, exp, el);
            value[el] = '\0';
        }
    }
#endif
    for (k = 0; value[k] != '\0'; ++k) {
        if (value[k] == '\\') value[k] = '/';
    }
    len = strlen(value);
    while (len > 1 && value[len - 1] == '/') { value[--len] = '\0'; }
    if (value[0] == '\0') return 0;
    len = strlen(value);
    if (len >= outlen) len = outlen - 1;
    memcpy(out, value, len);
    out[len] = '\0';
    return 1;
}

/* mpd's music_directory for this run, in the order the B5 contract fixes:
 *   1) ask the live mpd (libmpdclient field, only when this build has it);
 *   2) parse music_directory out of the mpd.conf sitting next to this exe;
 *   3) neither => 0, and the caller answers 503. The server never guesses a
 *      root and never reads outside a root it actually read. */
static int lyric_music_root(char *out, size_t outlen) {
    if (out == NULL || outlen < 2) return 0;
    out[0] = '\0';
    if (lyric_root_from_mpd(out, outlen) != 0 && out[0] != '\0') return 1;
    out[0] = '\0';
    return lyric_root_from_conf(out, outlen);
}

/* root + "/" + rel, with the last extension replaced by ".lrc". 1 on success. */
static int lyric_target_path(const char *root, const char *rel, char *out, size_t outlen) {
    size_t rootlen = strlen(root);
    size_t rellen = strlen(rel);
    size_t i, cut, n;
    if (rootlen == 0 || rellen == 0) return 0;
    if (rootlen + rellen + 8 >= outlen) return 0;
    memcpy(out, root, rootlen);
    n = rootlen;
    out[n++] = '/';
    memcpy(out + n, rel, rellen);
    n += rellen;
    out[n] = '\0';
    /* extension: last '.' after the last '/', if any */
    cut = n;
    for (i = 0; i < n; ++i) {
        if (out[i] == '/') cut = i + 1;
    }
    for (i = n; i > cut; --i) {
        if (out[i - 1] == '.') { cut = i - 1; break; }
    }
    if (strcmp(out + cut, ".lrc") == 0) return 1;   /* already the sidecar itself */
    if (cut + 4 < outlen) {
        memcpy(out + cut, ".lrc", 5);
        return 1;
    }
    return 0;
}

static void replyLocalLyric(struct mg_connection *c, struct mg_http_message *hm) {
    char rel[LYRICS_PATH_CAP];
    char root[LYRICS_PATH_CAP];
    char target[2 * LYRICS_PATH_CAP + 8];
    FILE *f;
    std::string body;
    char buf[4096];
    size_t got;
    int n = mg_http_get_var(&hm->query, "path", rel, sizeof rel);
    if (n <= 0 || rel[0] == '\0') {
        replyLyricError(c, 400, "path query parameter is required", NULL);
        return;
    }
    if (lyric_path_is_relative(rel) == 0) {
        replyLyricError(c, 400, "path must be relative to mpd music_directory: no '..' and no absolute path", rel);
        return;
    }
    if (lyric_music_root(root, sizeof root) == 0) {
        replyLyricError(c, 503, "this server cannot read mpd music_directory, local lyrics are unavailable", rel);
        return;
    }
    if (lyric_target_path(root, rel, target, sizeof target) == 0) {
        replyLyricError(c, 400, "path is too long", rel);
        return;
    }
    if (strncmp(target, root, strlen(root)) != 0) {
        replyLyricError(c, 400, "path escapes the music directory", rel);
        return;
    }
    f = fopen(target, "rb");
    if (f == NULL) {
        replyLyricError(c, 404, "local lyric file not found", rel);
        return;
    }
    while ((got = fread(buf, 1, sizeof buf, f)) > 0) {
        if (body.size() + got > LYRICS_MAX_FILE_BYTES) {
            fclose(f);
            replyLyricError(c, 413, "local lyric file is larger than 512KB", rel);
            return;
        }
        body.append(buf, got);
    }
    fclose(f);
    if (body.empty()) {
        replyLyricError(c, 404, "local lyric file is empty", rel);
        return;
    }
    if (strlen(body.c_str()) != body.size()) {
        replyLyricError(c, 415, "local lyric file is not plain text", rel);
        return;
    }
    mg_http_reply(c, 200, "Content-Type: text/plain; charset=utf-8\r\n", "%.*s",
                  (int) body.size(), body.c_str());
}

/* ---------------- background downloads (curl.exe, no blocking of mongoose) ---------------- */

struct DownloadTask {
    std::string id;
    std::string state;   // running | ok | failed
    std::string path;
    std::string error;
    long long bytes;
    long long ts;
};

/* The mingw toolchain here is the win32 thread model (no std::thread / std::mutex),
 * so the task state lock and background launch use OS primitives directly. */
#ifdef _WIN32
static SRWLOCK g_dlLock = SRWLOCK_INIT;
struct DlLock {
    DlLock() { AcquireSRWLockExclusive(&g_dlLock); }
    ~DlLock() { ReleaseSRWLockExclusive(&g_dlLock); }
};
#else
static pthread_mutex_t g_dlMutex = PTHREAD_MUTEX_INITIALIZER;
struct DlLock {
    DlLock() { pthread_mutex_lock(&g_dlMutex); }
    ~DlLock() { pthread_mutex_unlock(&g_dlMutex); }
};
#endif
static std::map<std::string, DownloadTask> g_dlTasks;
static unsigned long long g_dlSeq = 0;

static bool isHttpUrl(const std::string &url) {
    std::string s;
    for (size_t i = 0; i < url.size() && i < 8; ++i) {
        char ch = url[i];
        if (ch >= 'A' && ch <= 'Z') ch = (char) (ch - 'A' + 'a');
        s.push_back(ch);
    }
    return url.size() >= 7 && s.compare(0, 7, "http://") == 0
        || url.size() >= 8 && s.compare(0, 8, "https://") == 0;
}

/* 2026-12-30 审查 high：下载走 shell 时 URL/文件名/目录里的元字符可逃逸执行命令。
 * 这里统一拒绝引号与 shell 元字符（换行/回车/NUL 一并拒），即便下游改为直接传 argv 也保留这一层。 */
static bool hasShellMeta(const std::string &s) {
    for (size_t i = 0; i < s.size(); ++i) {
        unsigned char ch = (unsigned char) s[i];
        if (ch == '"' || ch == '\'' || ch == '&' || ch == '|' || ch == '<' || ch == '>' ||
            ch == '^' || ch == '`' || ch == '$' || ch == '\n' || ch == '\r' || ch == 0)
            return true;
    }
    return false;
}

/* 2026-12-30: URLs are passed to curl.exe via CreateProcessW/posix_spawnp as a real
 * argv entry (no shell), so '&' etc. are fine data. Only control characters are rejected. */
static bool hasUrlCtrl(const std::string &s) {
    for (size_t i = 0; i < s.size(); ++i) {
        unsigned char ch = (unsigned char) s[i];
        if (ch == '\n' || ch == '\r' || ch == 0) return true;
    }
    return false;
}

/* Same-origin check for /api/download: allow URLs that point at this daemon itself
 * (frontend hands over absolute same-origin /api/proxy?... URLs with '&'), while
 * still rejecting other loopback/private targets. */
static bool isOwnOriginUrl(const std::string &url, struct mg_http_message *hm) {
    std::string rest;
    if (url.compare(0, 7, "http://") == 0) rest = url.substr(7);
    else if (url.compare(0, 8, "https://") == 0) rest = url.substr(8);
    else return false;
    size_t slash = rest.find('/');
    std::string hostport = (slash == std::string::npos) ? rest : rest.substr(0, slash);
    std::string port = std::to_string(http_local_port());
    if (hostport == ("127.0.0.1:" + port) || hostport == ("localhost:" + port)) return true;
    struct mg_str *hh = mg_http_get_header(hm, "Host");
    if (hh != NULL && hh->len == hostport.size() &&
        memcmp(hh->buf, hostport.data(), hostport.size()) == 0) return true;
    return false;
}

/* 2026-12-30: /api/download SSRF 补强。除 /api/proxy 的 IP 字面量判定外，
 * 对绝对 URL 的主机名做 DNS 解析；任一解析结果落在回环/私网/链路本地/元数据段就拒绝。
 * 同源自身地址或 Host 已在调用方按 sameOrigin 放行，不经过这里。 */
static bool downloadIpv4Denied(const unsigned char *p) {
    if (p[0] == 127) return true;
    if (p[0] == 10) return true;
    if (p[0] == 172 && (p[1] & 0xf0) == 16) return true;
    if (p[0] == 192 && p[1] == 168) return true;
    if (p[0] == 169 && p[1] == 254) return true;
    if (p[0] == 0) return true;
    return false;
}

static bool downloadAddrDenied(const struct sockaddr *sa, int family) {
    if (sa == NULL) return true;
    if (family == AF_INET) {
        const unsigned char *p =
            (const unsigned char *) &((const struct sockaddr_in *) sa)->sin_addr;
        return downloadIpv4Denied(p);
    }
    if (family == AF_INET6) {
        const unsigned char *p =
            ((const struct sockaddr_in6 *) sa)->sin6_addr.s6_addr;
        bool zero10 = true, zero12 = true;
        for (int i = 0; i < 10; ++i) if (p[i] != 0) zero10 = false;
        for (int i = 0; i < 12; ++i) if (p[i] != 0) zero12 = false;
        if (zero12 || (zero10 && p[10] == 0xff && p[11] == 0xff))
            return downloadIpv4Denied(p + 12);
        if ((p[0] & 0xfe) == 0xfc) return true;                 // fc00::/7
        if (p[0] == 0xfe && (p[1] & 0xc0) == 0x80) return true; // fe80::/10
    }
    return false;
}

/* Resolve the URL host once and build a curl --resolve pin. Returning false
 * (DNS failure, denied address, or no usable address) is a DENY now: the old
 * code let DNS failures through to curl and curl re-resolved later (TOCTOU). */
static bool downloadResolvePinned(const std::string &url, std::string &resolveSpec) {
    resolveSpec.clear();
    struct mg_str hs = mg_url_host(url.c_str());
    if (hs.len == 0 || hs.len >= 256) return false;
    std::string host(hs.buf, hs.len);
    if (host.size() >= 2 && host[0] == '[' && host[host.size() - 1] == ']')
        host = host.substr(1, host.size() - 2);
    if (host.empty()) return false;
    unsigned short port = mg_url_port(url.c_str());
    if (port == 0) port = (url.rfind("https://", 0) == 0) ? 443 : 80;

    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    struct addrinfo *res = NULL;
    int rc = getaddrinfo(host.c_str(), NULL, &hints, &res);
    if (rc != 0 || res == NULL) return false;
    bool denied = false;
    std::string ip4, ip6;
    for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
        if (ai->ai_addr != NULL && downloadAddrDenied(ai->ai_addr, ai->ai_family)) {
            denied = true;
            break;
        }
        char num[NI_MAXHOST];
        if (ai->ai_addr != NULL && ai->ai_addrlen > 0 &&
            getnameinfo(ai->ai_addr, ai->ai_addrlen, num, sizeof num, NULL, 0, NI_NUMERICHOST) == 0) {
            if (ai->ai_family == AF_INET && ip4.empty()) ip4 = num;
            else if (ai->ai_family == AF_INET6 && ip6.empty()) ip6 = std::string("[") + num + "]";
        }
    }
    freeaddrinfo(res);
    if (denied || (ip4.empty() && ip6.empty())) return false;
    resolveSpec = host + ":" + std::to_string((int) port) + ":" + (ip4.empty() ? ip6 : ip4);
    return true;
}

static std::string sanitizeFilename(const std::string &in) {
    std::string s = in;
    size_t slash = s.find_last_of("/\\");
    if (slash != std::string::npos) s = s.substr(slash + 1);
    std::string out;
    for (size_t i = 0; i < s.size(); ++i) {
        unsigned char ch = (unsigned char) s[i];
        if (ch < 0x20) continue;
        if (ch == '/' || ch == '\\' || ch == ':' || ch == '*' || ch == '?' ||
            ch == '"' || ch == '<' || ch == '>') continue;
        out.push_back((char) ch);
    }
    for (;;) {
        size_t p = out.find("..");
        if (p == std::string::npos) break;
        out.erase(p, 2);
    }
    while (!out.empty() && (out[out.size() - 1] == ' ' || out[out.size() - 1] == '.'))
        out.erase(out.size() - 1, 1);
    while (!out.empty() && (out[0] == ' ' || out[0] == '.'))
        out.erase(0, 1);
    if (out.empty()) out = "download";
    return out;
}

#ifdef _WIN32
static std::wstring utf8ToWide(const std::string &s) {
    if (s.empty()) return std::wstring();
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int) s.size(), NULL, 0);
    if (n <= 0) return std::wstring();
    std::wstring w((size_t) n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int) s.size(), &w[0], n);
    return w;
}

static void ensureDirW(const std::wstring &path) {
    if (path.empty()) return;
    std::wstring cur;
    for (size_t i = 0; i < path.size(); ++i) {
        cur.push_back(path[i]);
        if (path[i] == L'\\' || path[i] == L'/') {
            if (cur.size() > 1) CreateDirectoryW(cur.c_str(), NULL);
        }
    }
    CreateDirectoryW(cur.c_str(), NULL);
}

static std::wstring quoteW(const std::wstring &a) {
    std::wstring out;
    out.push_back(L'"');
    size_t backslashes = 0;
    for (size_t i = 0; i < a.size(); ++i) {
        if (a[i] == L'\\') {
            backslashes++;
            out.push_back(a[i]);
        } else if (a[i] == L'"') {
            out.append(backslashes + 1, L'\\');
            out.push_back(L'"');
            backslashes = 0;
        } else {
            backslashes = 0;
            out.push_back(a[i]);
        }
    }
    out.append(backslashes, L'\\');  // 引号前的尾部反斜杠要成对，否则会转义掉右引号
    out.push_back(L'"');
    return out;
}

/* 直接传 argv（CreateProcessW），不再经过 cmd.exe：中文路径按 UTF-16 传，元字符不解释。
 * 2027-01-02: -w %{http_code} makes curl print the FINAL response code (after -L
 * redirects) on stdout; when httpCodeOut != NULL that stdout is captured through an
 * inherited pipe so the worker can log the HTTP code next to the curl exit code.
 * rc semantics are unchanged (curl's exit code), so every existing caller behaves
 * exactly as before. */
static int runCurlDirectHttp(const std::string &fullPath, const std::string &url, long *httpCodeOut,
                             const std::string &resolveSpec = "") {
    std::wstring cmd = L"curl.exe -L --fail --silent --show-error --max-redirs 3 --proto-redir =http,https ";
    if (!resolveSpec.empty())
        cmd += L"--resolve " + quoteW(utf8ToWide(resolveSpec)) + L" ";
    cmd += (httpCodeOut != NULL ? std::wstring(L"-w %{http_code} ") : std::wstring()) +
        L"-o " + quoteW(utf8ToWide(fullPath)) + L" " + quoteW(utf8ToWide(url));
    std::vector<wchar_t> cmdline(cmd.begin(), cmd.end());
    cmdline.push_back(L'\0');
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    ZeroMemory(&pi, sizeof(pi));
    HANDLE hRead = NULL, hWrite = NULL;
    if (httpCodeOut != NULL) {
        SECURITY_ATTRIBUTES sa;
        sa.nLength = sizeof(sa);
        sa.lpSecurityDescriptor = NULL;
        sa.bInheritHandle = TRUE;                       /* the write end is inheritable */
        if (!CreatePipe(&hRead, &hWrite, &sa, 0)) { hRead = NULL; hWrite = NULL; }
        else SetHandleInformation(hRead, HANDLE_FLAG_INHERIT, 0);   /* keep the read end ours */
        si.hStdOutput = hWrite;
        si.hStdError = GetStdHandle(STD_ERROR_HANDLE);  /* curl's --show-error text stays on ours */
        si.dwFlags |= STARTF_USESTDHANDLES;
    }
    if (!CreateProcessW(NULL, &cmdline[0], NULL, NULL, (hWrite != NULL) ? TRUE : FALSE,
                        CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) {
        if (hWrite != NULL) { CloseHandle(hWrite); CloseHandle(hRead); }
        return -1;
    }
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hProcess);
    CloseHandle(pi.hThread);
    if (httpCodeOut != NULL) {
        char num[24];
        size_t got = 0;
        *httpCodeOut = 0;
        if (hWrite != NULL) CloseHandle(hWrite);        /* our copy: EOF after the child exits */
        if (hRead != NULL) {
            for (;;) {
                DWORD n = 0;
                if (!ReadFile(hRead, num + got, (DWORD) (sizeof num - got - 1), &n, NULL) || n == 0) break;
                got += (size_t) n;
                if (got >= sizeof num - 1) break;
            }
            num[got] = '\0';
            *httpCodeOut = (long) strtoll(num, NULL, 10);
            CloseHandle(hRead);
        }
    }
    return (int) code;
}

static int runCurlDirect(const std::string &fullPath, const std::string &url) {
    return runCurlDirectHttp(fullPath, url, NULL);
}

static bool curlExists(void) {
    wchar_t found[MAX_PATH];
    DWORD n = SearchPathW(NULL, L"curl.exe", NULL, MAX_PATH, found, NULL);
    return n > 0 && n < MAX_PATH;
}
#else
static void ensureDirPosix(const std::string &path) {
    if (path.empty()) return;
    std::string cur;
    size_t i = 0;
    if (path[0] == '/') { cur = "/"; i = 1; }
    for (; i <= path.size(); ++i) {
        if (i == path.size() || path[i] == '/') {
            if (!cur.empty() && cur != "/") mkdir(cur.c_str(), 0755);
            if (i < path.size()) cur.push_back('/');
        } else {
            cur.push_back(path[i]);
        }
    }
}

static bool curlExists(void) {
    return access("/usr/bin/curl", X_OK) == 0 || access("/usr/local/bin/curl", X_OK) == 0;
}

/* 直接传 argv（posix_spawnp），不再经过 shell：URL/路径中的元字符只是一段数据。
 * 2027-01-02: -w %{http_code} prints the FINAL response code (after -L redirects) on
 * stdout; when httpCodeOut != NULL, stdout is redirected into a side file through the
 * spawn file actions, so the worker logs the HTTP code next to the curl exit code.
 * rc semantics unchanged (curl's exit code) => every existing caller behaves as before. */
static int runCurlDirectHttp(const std::string &fullPath, const std::string &url, long *httpCodeOut,
                             const std::string &resolveSpec = "") {
    std::vector<char *> args;
    args.push_back((char *) "curl");
    args.push_back((char *) "-L");
    args.push_back((char *) "--fail");
    args.push_back((char *) "--silent");
    args.push_back((char *) "--show-error");
    args.push_back((char *) "--max-redirs");
    args.push_back((char *) "3");
    args.push_back((char *) "--proto-redir");
    args.push_back((char *) "=http,https");
    std::string resolveArg;
    if (!resolveSpec.empty()) {
        resolveArg = resolveSpec;
        args.push_back((char *) "--resolve");
        args.push_back((char *) resolveArg.c_str());
    }
    if (httpCodeOut != NULL) {
        args.push_back((char *) "-w");
        args.push_back((char *) "%{http_code}");
    }
    args.push_back((char *) "-o");
    args.push_back((char *) fullPath.c_str());
    args.push_back((char *) url.c_str());
    args.push_back(NULL);
    char **argv = args.data();
    pid_t pid;
    std::string codePath;

    if (httpCodeOut == NULL) {
        if (posix_spawnp(&pid, "curl", NULL, NULL, argv, environ) != 0) return -1;
    } else {
        posix_spawn_file_actions_t fa;
        *httpCodeOut = 0;
        codePath = fullPath + ".httpcode";
        remove(codePath.c_str());
        if (posix_spawn_file_actions_init(&fa) != 0) return -1;
        /* child's fd 1 (curl's -w write-out) -> side file, read back after the exit */
        if (posix_spawn_file_actions_addopen(&fa, 1, codePath.c_str(),
                                             O_WRONLY | O_CREAT | O_TRUNC, 0644) != 0) {
            posix_spawn_file_actions_destroy(&fa);
            return -1;
        }
        if (posix_spawnp(&pid, "curl", &fa, NULL, argv, environ) != 0) {
            posix_spawn_file_actions_destroy(&fa);
            remove(codePath.c_str());
            return -1;
        }
        posix_spawn_file_actions_destroy(&fa);
    }
    int status = 0;
    if (waitpid(pid, &status, 0) < 0) {
        if (httpCodeOut != NULL) remove(codePath.c_str());
        return -1;
    }
    int rc = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
    if (httpCodeOut != NULL) {
        FILE *f = fopen(codePath.c_str(), "rb");
        if (f != NULL) {
            char num[24];
            size_t got = fread(num, 1, sizeof num - 1, f);
            fclose(f);
            num[got] = '\0';
            *httpCodeOut = (long) strtoll(num, NULL, 10);
        }
        remove(codePath.c_str());
    }
    return rc;
}

static int runCurlDirect(const std::string &fullPath, const std::string &url) {
    return runCurlDirectHttp(fullPath, url, NULL);
}
#endif

static long long fileSizeOf(const std::string &path) {
#ifdef _WIN32
    std::wstring wp = utf8ToWide(path);
    WIN32_FILE_ATTRIBUTE_DATA fad;
    if (GetFileAttributesExW(wp.c_str(), GetFileExInfoStandard, &fad)) {
        return ((long long) fad.nFileSizeHigh << 32) | (long long) fad.nFileSizeLow;
    }
    return 0;
#else
    struct stat st;
    if (stat(path.c_str(), &st) == 0) return (long long) st.st_size;
    return 0;
#endif
}

static std::string joinPath(const std::string &dir, const std::string &filename) {
    std::string full = dir;
    if (!full.empty() && full[full.size() - 1] != '/' && full[full.size() - 1] != '\\') {
#ifdef _WIN32
        full += "\\";
#else
        full += "/";
#endif
    }
    full += filename;
    return full;
}

static void runDownloadTask(std::string id, std::string url, std::string dir, std::string filename,
                            const std::string &resolveSpec) {
    std::string fullPath = joinPath(dir, filename);
    int rc = -1;
#ifdef _WIN32
    ensureDirW(utf8ToWide(dir));
#else
    ensureDirPosix(dir);
#endif
    rc = runCurlDirectHttp(fullPath, url, NULL, resolveSpec);
    long long bytes = (rc == 0) ? fileSizeOf(fullPath) : 0;
    long long now = (long long) time(NULL);
    DlLock lock;
    std::map<std::string, DownloadTask>::iterator it = g_dlTasks.find(id);
    if (it != g_dlTasks.end()) {
        it->second.path = fullPath;
        it->second.bytes = bytes;
        it->second.ts = now;
        if (rc == 0) {
            it->second.state = "ok";
            it->second.error.clear();
        } else {
            it->second.state = "failed";
            it->second.error = "curl exit " + std::to_string(rc);
        }
    }
}

struct DownloadJob {
    std::string id;
    std::string url;
    std::string dir;
    std::string filename;
    std::string resolveSpec;
};

static void runDownloadJob(DownloadJob *job) {
    if (job == NULL) return;
    runDownloadTask(job->id, job->url, job->dir, job->filename, job->resolveSpec);
    delete job;
}

#ifdef _WIN32
static void __cdecl downloadThreadEntry(void *param) {
    runDownloadJob((DownloadJob *) param);
}
#else
static void *downloadThreadEntry(void *param) {
    runDownloadJob((DownloadJob *) param);
    return NULL;
}
#endif

static void markDownloadLaunchFailed(const std::string &id) {
    DlLock lock;
    std::map<std::string, DownloadTask>::iterator it = g_dlTasks.find(id);
    if (it != g_dlTasks.end()) {
        it->second.state = "failed";
        it->second.error = "thread create failed";
        it->second.ts = (long long) time(NULL);
    }
}

static void launchDownloadTask(const std::string &id, const std::string &url,
                               const std::string &dir, const std::string &filename,
                               const std::string &resolveSpec) {
    DownloadJob *job = new DownloadJob();
    job->id = id;
    job->url = url;
    job->dir = dir;
    job->filename = filename;
    job->resolveSpec = resolveSpec;
#ifdef _WIN32
    uintptr_t th = _beginthread(downloadThreadEntry, 0, job);
    if (th == 0 || th == (uintptr_t) -1) {
        delete job;
        markDownloadLaunchFailed(id);
    }
#else
    pthread_t tid;
    if (pthread_create(&tid, NULL, downloadThreadEntry, job) == 0) {
        pthread_detach(tid);
    } else {
        delete job;
        markDownloadLaunchFailed(id);
    }
#endif
}

static void handleDownloadPost(struct mg_connection *c, struct mg_http_message *hm) {
    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    json in;
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in)) { replyBadRequest(c); return; }
    std::string url = safeJsonString(in, "url");
    std::string dir = safeJsonString(in, "dir");
    std::string rawFilename = safeJsonString(in, "filename");
    std::string filename = sanitizeFilename(rawFilename);
    if (url.empty()) {
        json err;
        err["error"] = "missing url";
        replyJsonObj(c, 400, err);
        return;
    }
    if (hasUrlCtrl(url)) {
        json err;
        err["error"] = "url contains control characters";
        replyJsonObj(c, 400, err);
        return;
    }
    if (hasShellMeta(rawFilename)) {
        json err;
        err["error"] = "filename contains forbidden characters";
        replyJsonObj(c, 400, err);
        return;
    }
    if (hasShellMeta(dir)) {
        json err;
        err["error"] = "directory contains forbidden characters";
        replyJsonObj(c, 400, err);
        return;
    }
    bool sameOrigin = (url[0] == '/');
    if (sameOrigin) {
        // Same-origin relative URL: only ever rewrite to loopback with our own port.
        url = "http://127.0.0.1:" + std::to_string(http_local_port()) + url;
    }
    if (!isHttpUrl(url)) {
        json err;
        err["error"] = "only http/https url allowed";
        replyJsonObj(c, 400, err);
        return;
    }
    if (!sameOrigin && isOwnOriginUrl(url, hm)) sameOrigin = true;
    std::string resolveSpec;
    if (!sameOrigin && (proxy_url_target_denied(url.c_str()) ||
                        !downloadResolvePinned(url, resolveSpec))) {
        // 与 /api/proxy 相同的内部目标判定：回环/私网/链路本地/元数据段一律拒绝
        json err;
        err["error"] = "internal-target";
        replyJsonObj(c, 400, err);
        return;
    }
    DownloadDirConfig cfg = loadDownloadDirs();
    if (dir.empty()) dir = cfg.dflt;
    bool allowed = false;
    for (size_t i = 0; i < cfg.paths.size(); ++i) {
        if (cfg.paths[i] == dir) { allowed = true; break; }
    }
    if (dir.empty() || !allowed) {
        json err;
        err["error"] = "directory not configured";
        replyJsonObj(c, 400, err);
        return;
    }
    if (hasShellMeta(dir)) {
        // 配置里带进来的目录同样不许含 shell 元字符
        json err;
        err["error"] = "directory contains forbidden characters";
        replyJsonObj(c, 400, err);
        return;
    }
    if (!curlExists()) {
        json err;
        err["error"] = "curl.exe not found on this system";
        replyJsonObj(c, 502, err);
        return;
    }
    std::string fullPath = joinPath(dir, filename);
    std::string id;
    long long now = (long long) time(NULL);
    {
        DlLock lock;
        g_dlSeq++;
        id = "t" + std::to_string(g_dlSeq) + "_" + std::to_string(now);
        DownloadTask t;
        t.id = id;
        t.state = "running";
        t.path = fullPath;
        t.error = "";
        t.bytes = 0;
        t.ts = now;
        g_dlTasks[id] = t;
        if (g_dlTasks.size() > 200) {
            std::string victim;
            long long oldest = 0;
            for (std::map<std::string, DownloadTask>::iterator it = g_dlTasks.begin(); it != g_dlTasks.end(); ++it) {
                if (it->second.state == "running") continue;
                if (victim.empty() || it->second.ts < oldest) {
                    victim = it->first;
                    oldest = it->second.ts;
                }
            }
            if (!victim.empty()) g_dlTasks.erase(victim);
        }
    }
    launchDownloadTask(id, url, dir, filename, resolveSpec);
    json out;
    out["ok"] = true;
    out["task"] = id;
    replyJsonObj(c, 200, out);
}

static void replyDownloadStatus(struct mg_connection *c) {
    std::vector<DownloadTask> list;
    {
        DlLock lock;
        for (std::map<std::string, DownloadTask>::iterator it = g_dlTasks.begin(); it != g_dlTasks.end(); ++it)
            list.push_back(it->second);
    }
    std::sort(list.begin(), list.end(), [](const DownloadTask &a, const DownloadTask &b) {
        if (a.ts != b.ts) return a.ts > b.ts;
        return a.id > b.id;
    });
    json out;
    out["tasks"] = json::array();
    for (size_t i = 0; i < list.size() && i < 50; ++i) {
        json t;
        t["id"] = list[i].id;
        t["state"] = list[i].state;
        t["path"] = list[i].path;
        t["bytes"] = list[i].bytes;
        t["error"] = list[i].error;
        t["ts"] = list[i].ts;
        out["tasks"].push_back(t);
    }
    replyJsonObj(c, 200, out);
}

/* ---------------- 2026-12-31: queue cache scheduler (max 10 files, prefetch next) ----------------
 * POST /api/queue/cache {"action":"play"|"add","tracks":[{title,artist,album,duration,url}]}
 *   action=add  : enqueue all tracks with their remote urls only; nothing is downloaded here.
 *   action=play : enqueue all tracks, then cache/play tracks[0] only (the rest rely on prefetch).
 * Cache dir: <exe dir>/cache. Files are <fnv1a64(url)>.mp3; downloads go to
 * <hash>.mp3.tmp and are atomically renamed. A local index lives in
 * <cache dir>/.cache-index. A single worker thread downloads one FIFO job at a time.
 * The 1 Hz mpd poll tick (cache_poll_tick) predicts the next queue entry and prefetches
 * it when needed. Eviction keeps at most the runtime file limit (cacheLimitGet(),
 * default 10, 10..200, set by POST /api/settings/cache) mp3 files (oldest mtime first,
 * one by one) and never evicts the current or predicted-next file. A queue entry that
 * still points at an evicted local file is first restored to its remote url (same
 * position) before the file is removed. All mpd calls are guarded by mpd_lock() +
 * mpd_conn_ready(); downloads never hold mpd_lock. Comments stay ASCII-only (mingw).
 */
/* 2027-01-02: the file limit is a RUNTIME value (default 10, legal 10..200), not a
 * compile-time constant any more. The legal range and the default come from the
 * settings store (src/settings_store.h SETTINGS_CACHE_*), which is also where the
 * value is persisted under the key "cache-max-files". cacheLimitLoadFromStore()
 * reads it at startup; POST /api/settings/cache replaces it at once. Every reader
 * below (eviction, the 1 Hz tick, the stats reply) reads the variable, so the very
 * next prefetch/eviction uses the new value - no restart. Out-of-range values are
 * clamped to 10..200. std::atomic keeps the worker / poll / HTTP threads consistent
 * without touching mpd_lock. */
static std::atomic<int> g_cacheMaxFiles(SETTINGS_CACHE_DEFAULT);

static int cacheLimitClamp(int v) {
    if (v < SETTINGS_CACHE_MIN) return SETTINGS_CACHE_MIN;
    if (v > SETTINGS_CACHE_MAX) return SETTINGS_CACHE_MAX;
    return v;
}

static int cacheLimitGet(void) {
    return g_cacheMaxFiles.load();
}

/* Apply a new limit to the running scheduler (the caller persists it first). */
static void cacheLimitSetRuntime(int v) {
    g_cacheMaxFiles.store(cacheLimitClamp(v));
}

/* Startup: read the persisted limit; missing/invalid value = default 10.
 * Exported as cache_limit_load_from_store() (declared in mpd_client.h, extern "C")
 * and called once from main() before any thread starts. */
static void cacheLimitLoadFromStore(void) {
    char err[160];
    int v = settings_read_cache_max(SETTINGS_FILE_PATH, SETTINGS_CACHE_DEFAULT, err, sizeof err);
    cacheLimitSetRuntime(v);
    fprintf(stderr, "CACHE: max files = %d at startup\n", cacheLimitGet());
}

extern "C" void cache_limit_load_from_store(void) {
    cacheLimitLoadFromStore();
}

struct CacheJob {
    std::string url;
    std::string title;
    std::string artist;
    std::string album;
    int duration;
    int old_song_id;
    bool play;
};

struct CacheEntry {
    std::string filename;
    std::string url;
    std::string title;
    std::string artist;
    std::string album;
    int duration;
};

struct CacheFileInfo {
    std::string name;
    long long mtime;
    long long size;
};

static std::vector<CacheJob> g_cacheJobs;
static std::set<std::string> g_cacheActiveUrls;   /* queued or downloading */
static std::set<std::string> g_cachePlayUrls;     /* urls that must play after caching */
static std::map<std::string, CacheEntry> g_cacheIndex;  /* filename -> entry */
static bool g_cacheIndexLoaded = false;
static bool g_cacheWorkerStarted = false;

/* ---------------- random-next draw state (one draw per playing track) ----------------
 * When random (shuffle) is on, cache_poll_tick draws a random next track once per
 * playing song and physically moves it to the slot right after the current one, so
 * prefetch and eviction protection keep using the mpd queue order (pos+1).
 * g_randomPlayed is the bag of song ids already drawn/played; it is session-only and
 * is reset when random is toggled off/on, on reconnect, and when the bag empties.
 * All state is touched under mpd_lock (tick / toggle / cache swap). */
static std::set<unsigned> g_randomPlayed;
static int g_randomLastChoiceForSong = 0;   /* current song id this draw belongs to */
static int g_randomChosenNextSid = -1;      /* drawn next song id (queue_sid) */
static unsigned long long g_randomRngState = 0;

static unsigned int randomNextU32(void) {
    if (g_randomRngState == 0) {
        unsigned long long seed = (unsigned long long) time(NULL);
        seed ^= ((unsigned long long) (uintptr_t) &g_randomRngState) << 17;
        seed ^= 0x9e3779b97f4a7c15ULL;
        if (seed == 0) seed = 0x123456789abcdefULL;
        g_randomRngState = seed;
    }
    unsigned long long x = g_randomRngState;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    g_randomRngState = x;
    return (unsigned int) (x >> 32);
}

static void randomResetStateLocked(void) {
    g_randomPlayed.clear();
    g_randomLastChoiceForSong = 0;
    g_randomChosenNextSid = -1;
}

extern "C" void random_state_reset(void) {
    mpd_lock();
    randomResetStateLocked();
    mpd_unlock();
}

/* A queue entry swapped by the cache layer (remote <-> local) gets a new mpd song id
 * at the same position; keep the draw state pointing at the same track. */
static void randomNoteQueueIdChanged(int oldId, int newId) {
    if (oldId < 0 || newId < 0 || oldId == newId) return;
    if (g_randomLastChoiceForSong == oldId) g_randomLastChoiceForSong = newId;
    if (g_randomChosenNextSid == oldId) g_randomChosenNextSid = newId;
    if (g_randomPlayed.find((unsigned) oldId) != g_randomPlayed.end()) {
        g_randomPlayed.erase((unsigned) oldId);
        g_randomPlayed.insert((unsigned) newId);
    }
}

static void cacheEvictIfNeededLocked(void);
static void enqueueCacheJob(const CacheJob &job);

static std::string exeDirPath(void) {
#ifdef _WIN32
    wchar_t wpath[MAX_PATH];
    DWORD n = GetModuleFileNameW(NULL, wpath, MAX_PATH);
    if (n > 0 && n < MAX_PATH) {
        char buf[MAX_PATH * 4];
        int len = WideCharToMultiByte(CP_UTF8, 0, wpath, -1, buf, sizeof(buf), NULL, NULL);
        if (len > 0) {
            std::string s(buf);
            size_t slash = s.find_last_of("\\/");
            if (slash != std::string::npos) s = s.substr(0, slash);
            return s;
        }
    }
    return ".";
#else
    char buf[4096];
    ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
    if (n > 0) {
        buf[n] = '\0';
        std::string s(buf);
        size_t slash = s.find_last_of('/');
        if (slash != std::string::npos) s = s.substr(0, slash);
        return s;
    }
    char cwd[4096];
    if (getcwd(cwd, sizeof(cwd)) != NULL) return std::string(cwd);
    return ".";
#endif
}

static std::string cacheDirPath(void) {
    return joinPath(exeDirPath(), "cache");
}

/* FNV-1a 64-bit hex (16 lowercase hex digits) over the url bytes. */
static std::string fnv1a64Hex(const std::string &s) {
    unsigned long long h = 14695981039346656037ULL;
    for (size_t i = 0; i < s.size(); ++i) {
        h ^= (unsigned long long) (unsigned char) s[i];
        h *= 1099511628211ULL;
    }
    static const char *hex = "0123456789abcdef";
    std::string out(16, '0');
    for (int i = 15; i >= 0; --i) {
        out[(size_t) i] = hex[(size_t) (h & 0xfULL)];
        h >>= 4;
    }
    return out;
}

static void removeFileAt(const std::string &path) {
#ifdef _WIN32
    DeleteFileW(utf8ToWide(path).c_str());
#else
    remove(path.c_str());
#endif
}

static void cacheWaitMs(int ms) {
#ifdef _WIN32
    Sleep((DWORD) ms);
#else
    usleep((useconds_t) ms * 1000);
#endif
}

static void cacheEnsureDir(const std::string &dir) {
#ifdef _WIN32
    ensureDirW(utf8ToWide(dir));
#else
    ensureDirPosix(dir);
#endif
}

/* ---------------- local library directory (2.0.0) ----------------
 * MPD's music_directory is the cache dir so cached online tracks stay playable.
 * The user's own music dir is exposed inside it through a directory junction
 * (Windows) or symlink (POSIX) named "local"; MPD 0.23 follows it (verified on
 * the host: 340 local songs indexed under local/). Settings stores the path in
 *   .mpd/aurmpd-local-library.json   {"version":1,"dir":"C:/Users/.../Music"}
 * Empty dir = use the default Music folder (%USERPROFILE%/Music or $HOME/Music).
 * POST applies the link at once and asks MPD to rescan the database. */
static const char *kLocalLibraryFile = ".mpd/aurmpd-local-library.json";
static const char *kLocalLibraryLinkName = "local";
static std::atomic<bool> s_localLibUpdatePending(false);

static std::string localLibrarySavedDir(void) {
    json doc;
    if (!readJsonObjectFile(kLocalLibraryFile, doc)) return "";
    return safeJsonString(doc, "dir");
}

static std::string localLibraryDefaultDir(void) {
#ifdef _WIN32
    const char *p = getenv("USERPROFILE");
    if (p != NULL && *p != '\0') {
        std::string d(p);
        for (size_t i = 0; i < d.size(); ++i) if (d[i] == '\\') d[i] = '/';
        return d + "/Music";
    }
#else
    const char *p = getenv("HOME");
    if (p != NULL && *p != '\0') return std::string(p) + "/Music";
#endif
    return "";
}

static bool localLibraryDirExists(const std::string &dir) {
    if (dir.empty()) return false;
#ifdef _WIN32
    DWORD a = GetFileAttributesW(utf8ToWide(dir).c_str());
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY) != 0;
#else
    struct stat st;
    return stat(dir.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
#endif
}

static std::string localLibraryEffectiveDir(void) {
    std::string saved = localLibrarySavedDir();
    if (!saved.empty()) return saved;
    return localLibraryDefaultDir();
}

static bool localLibraryDirAllowed(const std::string &dir) {
    /* absolute path, no shell metacharacters: the Windows junction is created
     * through "cmd /c mklink /J", so quotes and % & | < > ^ are refused. */
    if (dir.empty() || dir.size() > 512) return false;
#ifdef _WIN32
    bool abs = (dir.size() >= 3 && isalpha((unsigned char) dir[0]) && dir[1] == ':' &&
                (dir[2] == '/' || dir[2] == '\\')) ||
               (dir.size() >= 2 && dir[0] == '\\' && dir[1] == '\\');
#else
    bool abs = dir[0] == '/';
#endif
    if (!abs) return false;
    for (size_t i = 0; i < dir.size(); ++i) {
        unsigned char c = (unsigned char) dir[i];
        if (c < 0x20) return false;
        if (c == '"' || c == '%' || c == '&' || c == '|' || c == '<' || c == '>' || c == '^') return false;
    }
    return true;
}

static std::string localLibraryLinkPath(void) {
    return joinPath(cacheDirPath(), kLocalLibraryLinkName);
}

static bool localLibraryLinkPresent(void) {
    std::string link = localLibraryLinkPath();
#ifdef _WIN32
    DWORD a = GetFileAttributesW(utf8ToWide(link).c_str());
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
           (a & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
#else
    struct stat st;
    return lstat(link.c_str(), &st) == 0 && S_ISLNK(st.st_mode);
#endif
}

static bool localLibraryApplyLink(const std::string &dir) {
    if (!localLibraryDirExists(dir)) return false;
    std::string link = localLibraryLinkPath();
    cacheEnsureDir(cacheDirPath());
#ifdef _WIN32
    DWORD a = GetFileAttributesW(utf8ToWide(link).c_str());
    if (a != INVALID_FILE_ATTRIBUTES) {
        if ((a & FILE_ATTRIBUTE_REPARSE_POINT) == 0) return false; /* real entry: never delete */
        if (!RemoveDirectoryW(utf8ToWide(link).c_str())) return false;
    }
    std::wstring wl = utf8ToWide(link);
    std::wstring wt = utf8ToWide(dir);
    for (size_t i = 0; i < wl.size(); ++i) if (wl[i] == L'/') wl[i] = L'\\';
    for (size_t i = 0; i < wt.size(); ++i) if (wt[i] == L'/') wt[i] = L'\\';
    std::wstring cmd = L"cmd.exe /c mklink /J \"" + wl + L"\" \"" + wt + L"\"";
    std::vector<wchar_t> buf(cmd.begin(), cmd.end());
    buf.push_back(L'\0');
    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    if (!CreateProcessW(NULL, &buf[0], NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi))
        return false;
    DWORD wait = WaitForSingleObject(pi.hProcess, 15000);
    DWORD code = 1;
    if (wait == WAIT_OBJECT_0) GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return wait == WAIT_OBJECT_0 && code == 0;
#else
    struct stat st;
    if (lstat(link.c_str(), &st) == 0) {
        if (!S_ISLNK(st.st_mode)) return false;
        unlink(link.c_str());
    }
    return symlink(dir.c_str(), link.c_str()) == 0;
#endif
}

static void localLibraryRequestRescan(void) {
    bool ok = false;
    if (mpd_conn_ready()) {
        mpd_lock();
        if (mpd_conn_ready()) {
            ok = mpd_run_update(mpd.conn, NULL) != 0;
            if (!ok) mpd_connection_clear_error(mpd.conn);
        }
        mpd_unlock();
    }
    s_localLibUpdatePending.store(!ok);
}

static void localLibraryFlushPendingRescan(void) {
    if (!s_localLibUpdatePending.load()) return;
    if (!mpd_conn_ready()) return;
    mpd_lock();
    if (mpd_conn_ready()) {
        if (mpd_run_update(mpd.conn, NULL) != 0) s_localLibUpdatePending.store(false);
        else mpd_connection_clear_error(mpd.conn);
    }
    mpd_unlock();
}

void local_library_startup_apply(void) {
    std::string dir = localLibraryEffectiveDir();
    if (!localLibraryDirExists(dir)) return;
    if (localLibraryApplyLink(dir)) {
        s_localLibUpdatePending.store(true);
        fprintf(stderr, "LOCAL-LIB: startup link %s -> %s\n", localLibraryLinkPath().c_str(), dir.c_str());
    }
}

static void localLibraryReplyState(struct mg_connection *c) {
    json out;
    std::string saved = localLibrarySavedDir();
    std::string eff = saved.empty() ? localLibraryDefaultDir() : saved;
    out["ok"] = true;
    out["dir"] = saved;
    out["effective"] = eff;
    out["default"] = localLibraryDefaultDir();
    out["exists"] = localLibraryDirExists(eff);
    out["linked"] = localLibraryLinkPresent();
    out["link"] = kLocalLibraryLinkName;
    replyJsonObj(c, 200, out);
}

static void replySettingsLocalLibrary(struct mg_connection *c) {
    localLibraryReplyState(c);
}

static void saveSettingsLocalLibrary(struct mg_connection *c, struct mg_http_message *hm) {
    json in, out, err;
    std::string dir;
    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in) ||
        !in.is_object() || !in.contains("dir") || !in["dir"].is_string()) {
        err["error"] = "dir must be a string";
        replyJsonObj(c, 400, err);
        return;
    }
    dir = in["dir"].get<std::string>();
    {
        size_t a = 0, b = dir.size();
        while (a < b && (dir[a] == ' ' || dir[a] == '\t')) ++a;
        while (b > a && (dir[b - 1] == ' ' || dir[b - 1] == '\t')) --b;
        dir = dir.substr(a, b - a);
    }
    if (dir.empty()) {
        /* empty string = clear the override (falls back to the default Music folder) */
    } else {
        if (!localLibraryDirAllowed(dir)) {
            err["error"] = "dir must be an absolute path without shell metacharacters";
            replyJsonObj(c, 400, err);
            return;
        }
        if (!localLibraryDirExists(dir)) {
            err["error"] = "directory not found";
            replyJsonObj(c, 400, err);
            return;
        }
    }
    {
        json doc;
        doc["version"] = 1;
        if (!dir.empty()) doc["dir"] = dir;
        cacheEnsureDir(".mpd");
        if (!writeTextFileAtomic(kLocalLibraryFile, doc.dump())) {
            err["error"] = "cannot write settings file";
            replyJsonObj(c, 500, err);
            return;
        }
    }
    {
        std::string eff = dir.empty() ? localLibraryDefaultDir() : dir;
        if (localLibraryDirExists(eff)) {
            if (!localLibraryApplyLink(eff)) {
                err["error"] = "cannot create the library link";
                replyJsonObj(c, 500, err);
                return;
            }
            localLibraryRequestRescan();
        }
    }
    localLibraryReplyState(c);
}

#ifdef _WIN32
static std::string wideToUtf8(const wchar_t *ws) {
    if (ws == NULL) return "";
    int len = WideCharToMultiByte(CP_UTF8, 0, ws, -1, NULL, 0, NULL, NULL);
    if (len <= 0) return "";
    std::vector<char> buf((size_t) len);
    WideCharToMultiByte(CP_UTF8, 0, ws, -1, &buf[0], len, NULL, NULL);
    return std::string(buf.data(), (size_t) (len - 1));
}
#endif

/* ---------------- directory picker: GET /api/fs/dirs?path=<abs> ----------------
 * 2.0.0: the settings page can pick the local library folder instead of typing
 * it. Lists one level of subdirectories plus the known roots (drives on Windows,
 * "/" on POSIX). Absolute paths only; replies use forward slashes. */
static std::string fsNormDir(std::string p) {
    for (size_t i = 0; i < p.size(); ++i) if (p[i] == '\\') p[i] = '/';
    while (p.size() > 1 && p[p.size() - 1] == '/') {
        if (p.size() == 3 && p[1] == ':') break; /* "C:/" root */
        p.erase(p.size() - 1);
    }
    return p;
}

static void replyFsDirs(struct mg_connection *c, struct mg_http_message *hm) {
    json out, err;
    char raw[1024];
    raw[0] = '\0';
    int n = mg_http_get_var(&hm->query, "path", raw, sizeof(raw));
    std::string path = (n > 0) ? fsNormDir(std::string(raw)) : "";
    json roots = json::array();
    out["dirs"] = json::array();
#ifdef _WIN32
    {
        wchar_t drives[512];
        DWORD got = GetLogicalDriveStringsW(511, drives);
        if (got > 0) {
            for (wchar_t *p = drives; *p != L'\0'; p += wcslen(p) + 1) {
                std::string s = wideToUtf8(p);
                for (size_t i = 0; i < s.size(); ++i) if (s[i] == '\\') s[i] = '/';
                roots.push_back(s);
            }
        }
    }
    if (path.empty()) {
        const char *up = getenv("USERPROFILE");
        if (up != NULL && *up != '\0') path = fsNormDir(std::string(up));
        else if (!roots.empty()) path = roots[0].get<std::string>();
    }
    bool abs = (path.size() >= 3 && isalpha((unsigned char) path[0]) && path[1] == ':' && path[2] == '/') ||
               (path.size() >= 2 && path[0] == '/' && path[1] == '/');
    if (!abs || !localLibraryDirExists(path)) {
        err["error"] = "directory not found";
        replyJsonObj(c, 400, err);
        return;
    }
    {
        std::wstring wpath = utf8ToWide(path);
        for (size_t i = 0; i < wpath.size(); ++i) if (wpath[i] == L'/') wpath[i] = L'\\';
        std::wstring pat = wpath;
        if (!pat.empty() && pat[pat.size() - 1] != L'\\') pat += L'\\';
        pat += L'*';
        WIN32_FIND_DATAW fd;
        HANDLE h = FindFirstFileW(pat.c_str(), &fd);
        if (h != INVALID_HANDLE_VALUE) {
            do {
                if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) continue;
                std::string nm = wideToUtf8(fd.cFileName);
                if (nm == "." || nm == "..") continue;
                if (out["dirs"].size() >= 1000) break;
                json item;
                item["name"] = nm;
                item["path"] = (path == "/" ? "" : path) + "/" + nm;
                out["dirs"].push_back(item);
            } while (FindNextFileW(h, &fd));
            FindClose(h);
        }
    }
#else
    roots.push_back("/");
    if (path.empty()) {
        const char *home = getenv("HOME");
        path = (home != NULL && *home != '\0') ? fsNormDir(std::string(home)) : "/";
    }
    if (path.empty() || path[0] != '/' || !localLibraryDirExists(path)) {
        err["error"] = "directory not found";
        replyJsonObj(c, 400, err);
        return;
    }
    {
        DIR *d = opendir(path.c_str());
        if (d != NULL) {
            struct dirent *e;
            while ((e = readdir(d)) != NULL) {
                if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
                std::string full = joinPath(path, e->d_name);
                struct stat st;
                if (stat(full.c_str(), &st) != 0 || !S_ISDIR(st.st_mode)) continue;
                if (out["dirs"].size() >= 1000) break;
                json item;
                item["name"] = e->d_name;
                item["path"] = full;
                out["dirs"].push_back(item);
            }
            closedir(d);
        }
    }
#endif
    {
        std::vector<json> v(out["dirs"].begin(), out["dirs"].end());
        std::sort(v.begin(), v.end(), [](const json &a, const json &b) {
            std::string x = a.value("name", ""), y = b.value("name", "");
            for (size_t i = 0; i < x.size(); ++i) x[i] = (char) tolower((unsigned char) x[i]);
            for (size_t i = 0; i < y.size(); ++i) y[i] = (char) tolower((unsigned char) y[i]);
            return x < y;
        });
        out["dirs"] = json::array();
        for (size_t i = 0; i < v.size(); ++i) out["dirs"].push_back(v[i]);
    }
    std::string parent;
    {
        size_t pos = path.find_last_of('/');
        if (pos != std::string::npos) {
            if (pos == 0) parent = "/";
            else parent = path.substr(0, pos);
#ifdef _WIN32
            if (parent.size() == 2 && parent[1] == ':') parent += "/";
            if (path.size() == 3 && path[1] == ':' && path[2] == '/') parent = "";
#endif
        }
    }
    out["ok"] = true;
    out["path"] = path;
    out["parent"] = parent;
    out["roots"] = roots;
    replyJsonObj(c, 200, out);
}

/* ---------------- 2.0.0 server-side mint book ----------------
 * Source record for online queue entries (formerly only browser localStorage
 * 'aurmpd.mintBook'). Any browser / after restart can look it up by fingerprint.
 * File shape: .mpd/aurmpd-mint-book.json
 *   {"version":1,"entries":[{fp,title,artist,duration,provider,mid,key,recordId,quality,headers,use}]}
 * Endpoints (API_MINT_BOOK in src/api_paths.h):
 *   GET  /api/mint-book            -> {"ok":true,"entries":[...]}
 *   GET  /api/mint-book?fp=<enc>   -> {"ok":true,"entry":{...}|null}
 *   POST /api/mint-book            -> body is one entry, upsert by fp (LRU cap 200)
 */
static const char *kMintBookFile = ".mpd/aurmpd-mint-book.json";
static const size_t kMintBookMaxEntries = 200;
static const size_t kMintBookMaxBytes = 1024UL * 1024UL;

static json mintBookLoadDoc(void) {
    json stored;
    json doc;
    doc["version"] = 1;
    doc["entries"] = json::array();
    if (readJsonObjectFile(kMintBookFile, stored) &&
        stored.contains("entries") && stored["entries"].is_array()) {
        for (const auto &it : stored["entries"])
            if (it.is_object()) doc["entries"].push_back(it);
    }
    return doc;
}

static void mintBookReplyError(struct mg_connection *c, int status, const std::string &msg) {
    json err;
    err["ok"] = false;
    err["error"] = msg;
    replyJsonObj(c, status, err);
}

static void replyMintBook(struct mg_connection *c, struct mg_http_message *hm) {
    char raw[4096];
    raw[0] = '\0';
    int n = mg_http_get_var(&hm->query, "fp", raw, sizeof(raw));
    json doc = mintBookLoadDoc();
    json out;
    out["ok"] = true;
    if (n > 0) {
        std::string fp(raw, (size_t) n);
        out["entry"] = nullptr;
        for (const auto &it : doc["entries"]) {
            if (it.is_object() && favText(it, "fp") == fp) { out["entry"] = it; break; }
        }
    } else {
        out["entries"] = doc["entries"];
    }
    replyJsonObj(c, 200, out);
}

static void saveMintBook(struct mg_connection *c, struct mg_http_message *hm) {
    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    if (hm->body.len > kMintBookMaxBytes) {
        mintBookReplyError(c, 400, "mint book payload too large");
        return;
    }
    json in;
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in)) { replyBadRequest(c); return; }
    std::string fp = favText(in, "fp");
    if (fp.empty()) { mintBookReplyError(c, 400, "fp is required"); return; }
    if (fp.size() > 2048) { mintBookReplyError(c, 400, "fp too long"); return; }
    std::string provider = favText(in, "provider");
    if (provider != "kuwo" && provider != "record") {
        mintBookReplyError(c, 400, "provider must be kuwo or record");
        return;
    }
    std::string mid = favText(in, "mid");
    if (mid.empty()) { mintBookReplyError(c, 400, "mid is required"); return; }
    if (mid.size() > 512) { mintBookReplyError(c, 400, "mid too long"); return; }
    std::string recordId = favText(in, "recordId");
    if (provider == "record" && recordId.empty()) {
        mintBookReplyError(c, 400, "recordId is required for provider record");
        return;
    }
    std::string title = favText(in, "title");
    std::string artist = favText(in, "artist");
    std::string key = favText(in, "key");
    std::string quality = favText(in, "quality");
    if (title.size() > 1024 || artist.size() > 1024 || key.size() > 512 ||
        recordId.size() > 512 || quality.size() > 128) {
        mintBookReplyError(c, 400, "mint book field too long");
        return;
    }
    long long dur = bookmarkNumber(in, "duration");
    if (dur < 0) dur = 0;
    long long use = bookmarkNumber(in, "use");
    if (use <= 0) use = (long long) time(NULL);
    json ne;
    ne["fp"] = fp;
    ne["title"] = title;
    ne["artist"] = artist;
    ne["duration"] = dur;
    ne["provider"] = provider;
    ne["mid"] = mid;
    ne["key"] = key;
    ne["recordId"] = recordId;
    ne["quality"] = quality;
    ne["headers"] = (provider == "record") ? "record" : "kw";
    ne["use"] = use;
    json doc = mintBookLoadDoc();
    json arr = json::array();
    arr.push_back(ne);
    for (const auto &it : doc["entries"]) {
        if (it.is_object() && favText(it, "fp") != fp) arr.push_back(it);
    }
    if (arr.size() > kMintBookMaxEntries) {
        std::stable_sort(arr.begin(), arr.end(), [](const json &a, const json &b) {
            return bookmarkNumber(a, "use") > bookmarkNumber(b, "use");
        });
        while (arr.size() > kMintBookMaxEntries) arr.erase(arr.end() - 1);
    }
    doc["entries"] = arr;
    std::string body = doc.dump();
    if (body.size() > kMintBookMaxBytes) {
        mintBookReplyError(c, 400, "mint book would exceed 1MB limit");
        return;
    }
    cacheEnsureDir(".mpd");
    if (!writeTextFileAtomic(kMintBookFile, body)) {
        mintBookReplyError(c, 500, "cannot write mint book file");
        return;
    }
    json out;
    out["ok"] = true;
    out["fp"] = fp;
    out["count"] = (long long) doc["entries"].size();
    replyJsonObj(c, 200, out);
}

static FILE *cacheOpenFile(const std::string &path, const char *mode) {
#ifdef _WIN32
    return _wfopen(utf8ToWide(path).c_str(), utf8ToWide(mode).c_str());
#else
    return fopen(path.c_str(), mode);
#endif
}

/* atomic tmp -> dst rename (index write-back and finished mp3 files) */
static bool cacheReplaceFile(const std::string &tmp, const std::string &dst) {
#ifdef _WIN32
    return MoveFileExW(utf8ToWide(tmp).c_str(), utf8ToWide(dst).c_str(),
                       MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != 0;
#else
    return rename(tmp.c_str(), dst.c_str()) == 0;
#endif
}

static bool cacheIsMp3Name(const std::string &name) {
    if (name.size() < 4) return false;
    std::string ext = name.substr(name.size() - 4);
    for (size_t i = 0; i < ext.size(); ++i) {
        if (ext[i] >= 'A' && ext[i] <= 'Z') ext[i] = (char) (ext[i] - 'A' + 'a');
    }
    return ext == ".mp3";
}

static std::string cacheBaseName(const std::string &url) {
    size_t p = url.find_last_of("/\\");
    if (p == std::string::npos) return url;
    return url.substr(p + 1);
}

static std::string cacheFieldClean(const std::string &in) {
    std::string out;
    for (size_t i = 0; i < in.size(); ++i) {
        char ch = in[i];
        if (ch == '\t' || ch == '\n' || ch == '\r' || ch == '\0') continue;
        out.push_back(ch);
    }
    return out;
}

/* list only cached mp3 files (never .cache-index / .tmp) */
static void cacheListFiles(std::vector<CacheFileInfo> &out) {
    out.clear();
    std::string dir = cacheDirPath();
#ifdef _WIN32
    std::wstring wdir = utf8ToWide(dir);
    std::wstring pat = wdir + L"\\*";
    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pat.c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return;
    do {
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
        std::string name = wideToUtf8(fd.cFileName);
        if (!cacheIsMp3Name(name)) continue;
        CacheFileInfo info;
        info.name = name;
        info.size = ((long long) fd.nFileSizeHigh << 32) | (long long) fd.nFileSizeLow;
        info.mtime = ((long long) fd.ftLastWriteTime.dwHighDateTime << 32) |
                     (long long) fd.ftLastWriteTime.dwLowDateTime;
        out.push_back(info);
    } while (FindNextFileW(h, &fd));
    FindClose(h);
#else
    DIR *d = opendir(dir.c_str());
    if (d == NULL) return;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
        std::string name = e->d_name;
        if (!cacheIsMp3Name(name)) continue;
        std::string full = joinPath(dir, name);
        struct stat st;
        if (stat(full.c_str(), &st) != 0 || !S_ISREG(st.st_mode)) continue;
        CacheFileInfo info;
        info.name = name;
        info.mtime = (long long) st.st_mtime;
        info.size = (long long) st.st_size;
        out.push_back(info);
    }
    closedir(d);
#endif
}

static int cacheCountMp3Files(void) {
    std::vector<CacheFileInfo> files;
    cacheListFiles(files);
    return (int) files.size();
}

static bool cacheLocalFileExists(const std::string &url) {
    if (url.empty() || isHttpUrl(url) || url[0] == '/') return false;
    return fileSizeOf(joinPath(cacheDirPath(), url)) > 0;
}

/* ---------------- cache index: filename<TAB>url<TAB>title<TAB>artist<TAB>album<TAB>duration */

static void cacheIndexLoadLocked(void) {
    g_cacheIndex.clear();
    g_cacheIndexLoaded = true;
    std::string path = joinPath(cacheDirPath(), ".cache-index");
    FILE *f = cacheOpenFile(path, "rb");
    if (f == NULL) return;
    std::string text;
    char buf[4096];
    size_t n = 0;
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) {
        if (text.size() + n > (4UL * 1024UL * 1024UL)) break;
        text.append(buf, n);
    }
    fclose(f);
    size_t start = 0;
    while (start < text.size()) {
        size_t nl = text.find('\n', start);
        std::string line = (nl == std::string::npos) ? text.substr(start)
                                                     : text.substr(start, nl - start);
        start = (nl == std::string::npos) ? text.size() : nl + 1;
        if (!line.empty() && line[line.size() - 1] == '\r') line.erase(line.size() - 1);
        if (line.empty()) continue;
        std::vector<std::string> parts;
        size_t p = 0;
        for (int i = 0; i < 5; ++i) {
            size_t t = line.find('\t', p);
            if (t == std::string::npos) break;
            parts.push_back(line.substr(p, t - p));
            p = t + 1;
        }
        if (parts.size() < 5) continue;
        parts.push_back(line.substr(p));
        CacheEntry e;
        e.filename = parts[0];
        e.url = parts[1];
        e.title = parts[2];
        e.artist = parts[3];
        e.album = parts[4];
        e.duration = atoi(parts[5].c_str());
        if (e.filename.empty() || e.url.empty()) continue;
        g_cacheIndex[e.filename] = e;
    }
}

static void cacheIndexEnsureLoadedLocked(void) {
    if (!g_cacheIndexLoaded) cacheIndexLoadLocked();
}

static void cacheIndexSaveLocked(void) {
    std::string dir = cacheDirPath();
    cacheEnsureDir(dir);
    std::string tmp = joinPath(dir, ".cache-index.tmp");
    std::string dst = joinPath(dir, ".cache-index");
    FILE *f = cacheOpenFile(tmp, "wb");
    if (f == NULL) {
        fprintf(stderr, "CACHE: cannot write index tmp\n");
        return;
    }
    for (std::map<std::string, CacheEntry>::iterator it = g_cacheIndex.begin();
         it != g_cacheIndex.end(); ++it) {
        const CacheEntry &e = it->second;
        fprintf(f, "%s\t%s\t%s\t%s\t%s\t%d\n",
                cacheFieldClean(e.filename).c_str(), cacheFieldClean(e.url).c_str(),
                cacheFieldClean(e.title).c_str(), cacheFieldClean(e.artist).c_str(),
                cacheFieldClean(e.album).c_str(), e.duration);
    }
    fclose(f);
    if (!cacheReplaceFile(tmp, dst)) {
        fprintf(stderr, "CACHE: index rename failed\n");
        removeFileAt(tmp);
    }
}

/* ---------------- mpd queue helpers (all called with mpd_lock held) ---------------- */

static bool queueFindEntryById(int wantId, std::string &uriOut, unsigned &posOut) {
    if (!mpd_conn_ready()) return false;
    if (!mpd_send_list_queue_meta(mpd.conn)) {
        fprintf(stderr, "CACHE: list queue failed: %s\n",
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        return false;
    }
    bool found = false;
    struct mpd_song *song;
    while ((song = mpd_recv_song(mpd.conn)) != NULL) {
        if (!found && (int) mpd_song_get_id(song) == wantId) {
            const char *uri = mpd_song_get_uri(song);
            uriOut = (uri != NULL) ? uri : "";
            posOut = mpd_song_get_pos(song);
            found = true;
        }
        mpd_song_free(song);
    }
    if (mpd_connection_get_error(mpd.conn) != MPD_ERROR_SUCCESS ||
        !mpd_response_finish(mpd.conn)) {
        fprintf(stderr, "CACHE: recv queue failed: %s\n",
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        return false;
    }
    return found;
}

static bool queueFindEntryByPos(unsigned wantPos, int &idOut, std::string &uriOut) {
    if (!mpd_conn_ready()) return false;
    if (!mpd_send_list_queue_meta(mpd.conn)) {
        fprintf(stderr, "CACHE: list queue failed: %s\n",
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        return false;
    }
    bool found = false;
    struct mpd_song *song;
    while ((song = mpd_recv_song(mpd.conn)) != NULL) {
        if (!found && mpd_song_get_pos(song) == wantPos) {
            idOut = (int) mpd_song_get_id(song);
            const char *uri = mpd_song_get_uri(song);
            uriOut = (uri != NULL) ? uri : "";
            found = true;
        }
        mpd_song_free(song);
    }
    if (mpd_connection_get_error(mpd.conn) != MPD_ERROR_SUCCESS ||
        !mpd_response_finish(mpd.conn)) {
        fprintf(stderr, "CACHE: recv queue failed: %s\n",
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        return false;
    }
    return found;
}

static bool queueFindEntryByUri(const std::string &wantUri, int &idOut, unsigned &posOut) {
    if (!mpd_conn_ready()) return false;
    if (!mpd_send_list_queue_meta(mpd.conn)) {
        fprintf(stderr, "CACHE: list queue failed: %s\n",
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        return false;
    }
    bool found = false;
    struct mpd_song *song;
    while ((song = mpd_recv_song(mpd.conn)) != NULL) {
        if (!found) {
            const char *uri = mpd_song_get_uri(song);
            if (uri != NULL && wantUri == uri) {
                idOut = (int) mpd_song_get_id(song);
                posOut = mpd_song_get_pos(song);
                found = true;
            }
        }
        mpd_song_free(song);
    }
    if (mpd_connection_get_error(mpd.conn) != MPD_ERROR_SUCCESS ||
        !mpd_response_finish(mpd.conn)) {
        fprintf(stderr, "CACHE: recv queue failed: %s\n",
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        return false;
    }
    return found;
}

/* addid a cached local filename. MPD normally requires the file to be in the
 * music database; if the first addid fails (e.g. "No such song" for a freshly
 * downloaded file), request a single-file update and retry once. */
static int cacheAddLocalToMpd(const std::string &filename) {
    int new_id = mpd_run_add_id(mpd.conn, filename.c_str());
    if (new_id >= 0) return new_id;
    fprintf(stderr, "CACHE: addid '%s' failed: %s; trying update\n", filename.c_str(),
            mpd_connection_get_error_message(mpd.conn));
    mpd_connection_clear_error(mpd.conn);
    unsigned job = mpd_run_update(mpd.conn, filename.c_str());
    if (job == 0) {
        fprintf(stderr, "CACHE: update '%s' failed: %s\n", filename.c_str(),
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        return -1;
    }
    for (int i = 0; i < 30; ++i) {
        struct mpd_status *st = mpd_run_status(mpd.conn);
        if (st == NULL) {
            mpd_connection_clear_error(mpd.conn);
            break;
        }
        unsigned uid = mpd_status_get_update_id(st);
        mpd_status_free(st);
        if (uid == 0 || uid != job) break;
        /* Do not hold mpd_lock across the 100ms wait: up to 30 iterations used to
         * block every HTTP queue read and WS reply for up to ~3 seconds. */
        mpd_unlock();
        cacheWaitMs(100);
        mpd_lock();
    }
    new_id = mpd_run_add_id(mpd.conn, filename.c_str());
    if (new_id < 0) {
        fprintf(stderr, "CACHE: addid '%s' failed after update: %s\n", filename.c_str(),
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
    }
    return new_id;
}

/* swap queue entry oldId (remote url) -> local cached filename, same position.
 *
 * 2026-12-31: the old code deleted oldId unconditionally. If mpd had already
 * advanced to that entry (it became the current song while the download or
 * update scan was running), delete_id(current) makes mpd's DeleteInternal()
 * start the next song immediately -> every track skips within a second.
 * Rules now:
 *   1. add the local copy first (update scan may block for seconds),
 *   2. re-check that oldId still exists and is still the remote url,
 *   3. if oldId is the mpd current song id, switch playback to the new local
 *      id FIRST (same song), then delete old, then move new back to its slot,
 *   4. restore the pause/stop transport state when we had to switch first. */
static int cacheSwapEntryToLocalLocked(int oldId, const std::string &remoteUrl,
                                       const std::string &filename,
                                       const std::string &title, const std::string &artist,
                                       const std::string &album, int duration) {
    if (!mpd_conn_ready()) return -1;
    std::string uri;
    unsigned pos = 0;
    if (!queueFindEntryById(oldId, uri, pos)) {
        fprintf(stderr, "CACHE: queue entry gone (id=%d); skip swap\n", oldId);
        return -1;
    }
    if (uri == filename) return oldId;  /* already points at the local file */
    if (uri != remoteUrl) {
        fprintf(stderr, "CACHE: queue entry id=%d uri changed; skip swap\n", oldId);
        return -1;
    }
    int newId = cacheAddLocalToMpd(filename);
    if (newId < 0) return -1;
    /* addid/update may have blocked for seconds: qid/pos may have moved and the
     * entry may now be the current song. Re-read before touching anything. */
    uri.clear();
    pos = 0;
    if (!queueFindEntryById(oldId, uri, pos) || uri != remoteUrl) {
        fprintf(stderr, "CACHE: queue entry id=%d gone/changed after addid; drop new id=%d\n",
                oldId, newId);
        if (!mpd_run_delete_id(mpd.conn, (unsigned) newId))
            mpd_connection_clear_error(mpd.conn);
        return -1;
    }
    int currentId = -1;
    int curState = (int) MPD_STATE_UNKNOWN;
    struct mpd_status *st = mpd_run_status(mpd.conn);
    if (st != NULL) {
        currentId = (int) mpd_status_get_song_id(st);
        curState = (int) mpd_status_get_state(st);
        mpd_status_free(st);
    } else {
        mpd_connection_clear_error(mpd.conn);
    }
    int plan = queue_swap_plan_for(oldId, currentId, curState);
    bool oldIsCurrent = (plan == QPL_SWAP_PLAY_NEW_FIRST);
    if (oldIsCurrent) {
        if (!mpd_run_play_id(mpd.conn, (unsigned) newId)) {
            fprintf(stderr, "CACHE: play_id new=%d failed: %s\n", newId,
                    mpd_connection_get_error_message(mpd.conn));
            mpd_connection_clear_error(mpd.conn);
            if (!mpd_run_delete_id(mpd.conn, (unsigned) newId))
                mpd_connection_clear_error(mpd.conn);
            return -1;
        }
    }
    if (!mpd_run_delete_id(mpd.conn, (unsigned) oldId)) {
        fprintf(stderr, "CACHE: delete old id=%d failed: %s\n", oldId,
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        if (!mpd_run_delete_id(mpd.conn, (unsigned) newId))
            mpd_connection_clear_error(mpd.conn);
        return -1;
    }
    if (!mpd_run_move_id(mpd.conn, (unsigned) newId, pos)) {
        fprintf(stderr, "CACHE: move id=%d to pos=%u failed: %s\n", newId, pos,
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
    }
    if (oldIsCurrent) {
        /* Preserve what the caller saw before play_id(new) switched transport. */
        if (curState == (int) MPD_STATE_PAUSE) {
            if (!mpd_run_pause(mpd.conn, true))
                mpd_connection_clear_error(mpd.conn);
        } else if (curState == (int) MPD_STATE_STOP) {
            if (!mpd_run_stop(mpd.conn))
                mpd_connection_clear_error(mpd.conn);
        }
    }
    randomNoteQueueIdChanged(oldId, newId);
    queueMetaSaveFields(filename, title, artist, album, duration);
    return newId;
}

/* swap a local queue entry back to its remote url, same position */
static bool cacheSwapEntryToRemoteLocked(int oldId, const std::string &localFilename,
                                         const CacheEntry &ent) {
    if (!mpd_conn_ready()) return false;
    if (ent.url.empty() || ent.url == localFilename) return false;
    std::string uri;
    unsigned pos = 0;
    if (!queueFindEntryById(oldId, uri, pos)) return true;
    if (uri != localFilename) return true;
    /* Never delete the mpd current song id (playing or paused): deleting it
     * makes mpd jump to the next entry. Declining here makes eviction skip
     * this file and keep it protected. */
    int curBefore = -1;
    struct mpd_status *stBefore = mpd_run_status(mpd.conn);
    if (stBefore != NULL) {
        curBefore = (int) mpd_status_get_song_id(stBefore);
        mpd_status_free(stBefore);
    } else {
        mpd_connection_clear_error(mpd.conn);
    }
    if (curBefore >= 0 && oldId == curBefore) {
        fprintf(stderr, "CACHE: evict skip id=%d (currently playing)\n", oldId);
        return false;
    }
    int newId = mpd_run_add_id(mpd.conn, ent.url.c_str());
    if (newId < 0) {
        fprintf(stderr, "CACHE: restore addid '%s' failed: %s\n", ent.url.c_str(),
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        return false;
    }
    /* Re-check after addid: the entry may have become current in between. */
    int curAfter = -1;
    struct mpd_status *stAfter = mpd_run_status(mpd.conn);
    if (stAfter != NULL) {
        curAfter = (int) mpd_status_get_song_id(stAfter);
        mpd_status_free(stAfter);
    } else {
        mpd_connection_clear_error(mpd.conn);
    }
    if (curAfter >= 0 && oldId == curAfter) {
        fprintf(stderr, "CACHE: evict skip id=%d (became current)\n", oldId);
        if (!mpd_run_delete_id(mpd.conn, (unsigned) newId))
            mpd_connection_clear_error(mpd.conn);
        return false;
    }
    if (!mpd_run_delete_id(mpd.conn, (unsigned) oldId)) {
        fprintf(stderr, "CACHE: restore delete id=%d failed: %s\n", oldId,
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        if (!mpd_run_delete_id(mpd.conn, (unsigned) newId))
            mpd_connection_clear_error(mpd.conn);
        return false;
    }
    if (!mpd_run_move_id(mpd.conn, (unsigned) newId, pos)) {
        fprintf(stderr, "CACHE: restore move id=%d pos=%u failed: %s\n", newId, pos,
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
    }
    randomNoteQueueIdChanged(oldId, newId);
    queueMetaSaveFields(ent.url, ent.title, ent.artist, ent.album, ent.duration);
    return true;
}

/* ---------------- prediction + protection ---------------- */

static void cachePredictNextPos(int state, int song_pos, int queue_len, int repeat,
                                int *currentPos, int *nextPos) {
    int cur = -1;
    int nxt = -1;
    if (queue_len > 0) {
        if (state == (int) MPD_STATE_PLAY) {
            if (song_pos >= 0 && song_pos < queue_len) {
                cur = song_pos;
                if (song_pos + 1 < queue_len) nxt = song_pos + 1;
                else if (repeat) nxt = 0;
            }
        } else if (state == (int) MPD_STATE_PAUSE) {
            if (song_pos >= 0 && song_pos < queue_len) {
                cur = song_pos;
                nxt = song_pos;
            }
        } else if (state == (int) MPD_STATE_STOP) {
            nxt = 0;
        }
    }
    if (currentPos != NULL) *currentPos = cur;
    if (nextPos != NULL) *nextPos = nxt;
}

static void cacheAddProtectedUrl(std::set<std::string> &out, const std::string &url) {
    if (url.empty()) return;
    if (isHttpUrl(url)) return;
    if (url[0] == '/') return;
    out.insert(cacheBaseName(url));
}

/* current playing file + predicted next file + active/in-flight download targets */
static std::set<std::string> cacheProtectedFilenamesLocked(void) {
    std::set<std::string> out;
    {
        DlLock lock;
        cacheIndexEnsureLoadedLocked();
        for (std::set<std::string>::iterator it = g_cacheActiveUrls.begin();
             it != g_cacheActiveUrls.end(); ++it) {
            out.insert(fnv1a64Hex(*it) + ".mp3");
        }
        for (std::set<std::string>::iterator it = g_cachePlayUrls.begin();
             it != g_cachePlayUrls.end(); ++it) {
            out.insert(fnv1a64Hex(*it) + ".mp3");
        }
    }
    if (!mpd_conn_ready()) return out;
    struct mpd_status *st = mpd_run_status(mpd.conn);
    if (st == NULL) {
        fprintf(stderr, "CACHE: protected status failed: %s\n",
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        return out;
    }
    int state = (int) mpd_status_get_state(st);
    int song_pos = (int) mpd_status_get_song_pos(st);
    int qlen = (int) mpd_status_get_queue_length(st);
    int repeat = (int) mpd_status_get_repeat(st);
    int curId = (int) mpd_status_get_song_id(st);
    mpd_status_free(st);
    int curPos = -1, nextPos = -1;
    cachePredictNextPos(state, song_pos, qlen, repeat, &curPos, &nextPos);
    if (song_pos >= 0 && (qlen <= 0 || song_pos < qlen)) {
        std::optional<Song> s = SQ.getSongByPos((unsigned) song_pos);
        if (s) cacheAddProtectedUrl(out, s->getURL());
    }
    if (curId >= 0) {
        std::optional<Song> s = SQ.getSongBySId((unsigned) curId);
        if (s) cacheAddProtectedUrl(out, s->getURL());
    }
    if (curPos >= 0) {
        std::optional<Song> s = SQ.getSongByPos((unsigned) curPos);
        if (s) cacheAddProtectedUrl(out, s->getURL());
    }
    if (nextPos >= 0) {
        std::optional<Song> s = SQ.getSongByPos((unsigned) nextPos);
        if (s) cacheAddProtectedUrl(out, s->getURL());
    }
    return out;
}

/* ---------------- eviction: one file at a time until <= the runtime limit ---------------- */

static void cacheEvictIfNeededLocked(void) {
    if (!mpd_conn_ready()) return;
    for (int guard = 0; guard < 1000; ++guard) {
        std::vector<CacheFileInfo> files;
        cacheListFiles(files);
        if ((int) files.size() <= cacheLimitGet()) return;
        std::set<std::string> protect = cacheProtectedFilenamesLocked();
        std::sort(files.begin(), files.end(), [](const CacheFileInfo &a, const CacheFileInfo &b) {
            if (a.mtime != b.mtime) return a.mtime < b.mtime;
            return a.name < b.name;
        });
        bool didOne = false;
        for (size_t i = 0; i < files.size(); ++i) {
            const std::string &name = files[i].name;
            if (protect.find(name) != protect.end()) continue;
            CacheEntry ent;
            bool hasEnt = false;
            {
                DlLock lock;
                cacheIndexEnsureLoadedLocked();
                std::map<std::string, CacheEntry>::iterator it = g_cacheIndex.find(name);
                if (it != g_cacheIndex.end()) { ent = it->second; hasEnt = true; }
            }
            bool restoreOk = true;
            for (;;) {
                int qid = -1;
                unsigned qpos = 0;
                if (!queueFindEntryByUri(name, qid, qpos)) break;
                if (!hasEnt || ent.url.empty() || ent.url == name) {
                    restoreOk = false;
                    break;
                }
                if (!cacheSwapEntryToRemoteLocked(qid, name, ent)) {
                    restoreOk = false;
                    break;
                }
            }
            if (!restoreOk) {
                fprintf(stderr, "CACHE: evict skip %s (queue restore failed)\n", name.c_str());
                continue;
            }
            removeFileAt(joinPath(cacheDirPath(), name));
            {
                DlLock lock;
                g_cacheIndex.erase(name);
                cacheIndexSaveLocked();
            }
            SQ.syncFromMpd();
            didOne = true;
            break;
        }
        if (!didOne) return;
    }
}

/* ---------------- worker ---------------- */

static void cacheFinishJob(const std::string &url) {
    DlLock lock;
    g_cacheActiveUrls.erase(url);
    g_cachePlayUrls.erase(url);
}

/* 2027-01-02: stale marker writer for the queue mirror.
 * stale=1 means "the chain this queue entry points at did not produce a file";
 * stale=0 means "the last fetch worked (or nothing was tried yet)". SQ is the
 * mpd-queue mirror, so like every other SQ touch this runs under mpd_lock, and
 * the field lands in Song::toJson() => GET /api/queue, the queue broadcast and
 * every POST /api/queue/* reply all show it. */
static void cacheMarkStale(int queueSid, int stale) {
    if (queueSid < 0) return;
    mpd_lock();
    std::optional<Song> s = SQ.getSongBySId((unsigned int) queueSid);
    if (s) {
        s->setStale(stale);
        SQ.updateSonge(*s);
    }
    mpd_unlock();
}

static void processCacheJob(const CacheJob &job) {
    /* one log line per fetch attempt: sid / url (first 80 chars) / HTTP code / curl rc */
    if (job.url.empty() || hasUrlCtrl(job.url) ||
        !(job.url[0] == '/' || isHttpUrl(job.url))) {
        fprintf(stderr, "CACHE: fetch failed sid=%d http=0 rc=-1 url=%.80s (invalid url)\n",
                job.old_song_id, job.url.c_str());
        cacheMarkStale(job.old_song_id, 1);
        cacheFinishJob(job.url);
        return;
    }
    std::string dir = cacheDirPath();
    cacheEnsureDir(dir);
    std::string filename = fnv1a64Hex(job.url) + ".mp3";
    std::string fullPath = joinPath(dir, filename);
    std::string tmpPath = fullPath + ".tmp";
    bool haveFile = (fileSizeOf(fullPath) > 0);
    if (!haveFile) {
        removeFileAt(tmpPath);
        std::string dlUrl = job.url;
        if (dlUrl[0] == '/')
            dlUrl = "http://127.0.0.1:" + std::to_string(http_local_port()) + dlUrl;
        long httpCode = 0;
        int rc = runCurlDirectHttp(tmpPath, dlUrl, &httpCode);
        long long bytes = (rc == 0) ? fileSizeOf(tmpPath) : 0;
        /* Failure = curl rc != 0, or 0 bytes (an empty 302 whose Location was dropped
         * still gives rc=0), or a non-2xx final HTTP code. httpCode == 0 means the
         * -w write-out produced nothing readable, then the curl rc decides alone. */
        bool badCode = (httpCode != 0 && (httpCode < 200 || httpCode > 299));
        // 0 字节也算失败：上游空 302（Location 被丢）时 curl 仍 rc=0，旧日志会写成 fetch failed rc=0
        if (rc != 0 || bytes <= 0 || badCode) {
            removeFileAt(tmpPath);
            fprintf(stderr, "CACHE: fetch failed sid=%d http=%ld rc=%d bytes=%lld url=%.80s\n",
                    job.old_song_id, httpCode, rc, bytes, job.url.c_str());
            cacheMarkStale(job.old_song_id, 1);
            cacheFinishJob(job.url);
            return;
        }
        if (!cacheReplaceFile(tmpPath, fullPath)) {
            removeFileAt(tmpPath);
            fprintf(stderr, "CACHE: fetch failed sid=%d http=%ld rc=%d bytes=%lld url=%.80s (rename failed)\n",
                    job.old_song_id, httpCode, rc, bytes, job.url.c_str());
            cacheMarkStale(job.old_song_id, 1);
            cacheFinishJob(job.url);
            return;
        }
        fprintf(stderr, "CACHE: fetched sid=%d http=%ld rc=%d bytes=%lld -> %s\n",
                job.old_song_id, httpCode, rc, bytes, fullPath.c_str());
    }
    /* the chain answered with a usable file: the entry is fresh again */
    cacheMarkStale(job.old_song_id, 0);

    CacheEntry eff;
    {
        DlLock lock;
        cacheIndexEnsureLoadedLocked();
        CacheEntry ent;
        ent.filename = filename;
        ent.url = job.url;
        ent.title = job.title;
        ent.artist = job.artist;
        ent.album = job.album;
        ent.duration = job.duration;
        std::map<std::string, CacheEntry>::iterator it = g_cacheIndex.find(filename);
        if (it != g_cacheIndex.end()) {
            if (ent.url.empty()) ent.url = it->second.url;
            if (ent.title.empty()) ent.title = it->second.title;
            if (ent.artist.empty()) ent.artist = it->second.artist;
            if (ent.album.empty()) ent.album = it->second.album;
            if (ent.duration <= 0) ent.duration = it->second.duration;
        }
        g_cacheIndex[filename] = ent;
        cacheIndexSaveLocked();
        eff = ent;
    }

    mpd_lock();
    if (!mpd_conn_ready()) {
        fprintf(stderr, "CACHE: mpd not ready; keeping remote queue entry id=%d\n",
                job.old_song_id);
        mpd_unlock();
        cacheFinishJob(job.url);
        return;
    }
    int newId = -1;
    if (job.old_song_id >= 0) {
        newId = cacheSwapEntryToLocalLocked(job.old_song_id, job.url, filename,
                                            eff.title, eff.artist, eff.album, eff.duration);
    }
    bool wantPlay = job.play;
    if (!wantPlay) {
        DlLock lock;
        if (g_cachePlayUrls.find(job.url) != g_cachePlayUrls.end()) wantPlay = true;
    }
    if (wantPlay && newId >= 0) {
        if (!mpd_run_play_id(mpd.conn, (unsigned) newId)) {
            fprintf(stderr, "CACHE: play id=%d failed: %s\n", newId,
                    mpd_connection_get_error_message(mpd.conn));
            mpd_connection_clear_error(mpd.conn);
        }
    } else if (wantPlay && newId < 0) {
        fprintf(stderr, "CACHE: play skipped, no local queue entry for url=%s\n",
                job.url.c_str());
    }
    cacheEvictIfNeededLocked();
    SQ.syncFromMpd();
    mpd_unlock();
    cacheFinishJob(job.url);
}

static void runCacheWorker(void) {
    for (;;) {
        CacheJob job;
        bool has = false;
        {
            DlLock lock;
            if (!g_cacheJobs.empty()) {
                job = g_cacheJobs.front();
                g_cacheJobs.erase(g_cacheJobs.begin());
                has = true;
            }
        }
        if (!has) {
            cacheWaitMs(100);
            continue;
        }
        processCacheJob(job);
    }
}

#ifdef _WIN32
static void __cdecl cacheWorkerThreadEntry(void *param) {
    (void) param;
    runCacheWorker();
}
#else
static void *cacheWorkerThreadEntry(void *param) {
    (void) param;
    runCacheWorker();
    return NULL;
}
#endif

/* enqueue a cache task (dedup by url: queued / downloading / already cached) */
static void enqueueCacheJob(const CacheJob &job) {
    if (job.url.empty() || hasUrlCtrl(job.url) ||
        !(job.url[0] == '/' || isHttpUrl(job.url))) {
        fprintf(stderr, "CACHE: enqueue skip invalid url: %s\n", job.url.c_str());
        return;
    }
    bool startWorker = false;
    {
        DlLock lock;
        cacheIndexEnsureLoadedLocked();
        if (job.play) g_cachePlayUrls.insert(job.url);
        if (g_cacheActiveUrls.find(job.url) != g_cacheActiveUrls.end()) return;
        /* 2026-12-31: do NOT skip when the cached mp3 already exists. A queue
         * entry may still point at the remote url while the file is warm from
         * an earlier play; processCacheJob() will then swap it to the local
         * filename immediately (haveFile path) instead of leaving mpd to
         * auto-advance onto a remote url. */
        g_cacheJobs.push_back(job);
        g_cacheActiveUrls.insert(job.url);
        startWorker = !g_cacheWorkerStarted;
        if (startWorker) {
#ifdef _WIN32
            uintptr_t th = _beginthread(cacheWorkerThreadEntry, 0, NULL);
            if (th == 0 || th == (uintptr_t) -1) {
                fprintf(stderr, "CACHE: failed to start worker thread\n");
            } else {
                g_cacheWorkerStarted = true;
            }
#else
            pthread_t tid;
            if (pthread_create(&tid, NULL, cacheWorkerThreadEntry, NULL) == 0) {
                pthread_detach(tid);
                g_cacheWorkerStarted = true;
            } else {
                fprintf(stderr, "CACHE: failed to start worker thread\n");
            }
#endif
        }
    }
}

/* ---------------- prediction tick: prefetch the next song if needed ---------------- */

extern "C" void cache_poll_tick(int state, int song_pos, int queue_len, int repeat,
                                int single, int song_id, int shuffle) {
    if (!mpd_conn_ready()) return;
    mpd_lock();  /* recursive: mpd_poll already holds mpd_lock */
    {
        DlLock lock;
        cacheIndexEnsureLoadedLocked();
    }
    /* SQ mirror must match the mpd queue; otherwise skip this tick */
    if ((int) SQ.length() != queue_len) {
        mpd_unlock();
        return;
    }
    /* ---- invariant: mpd must never keep a remote url as the current song ----
     * If the current entry still points at an http(s) / proxy url (for example
     * mpd auto-advanced before the next-entry swap finished), pause the remote
     * stream and ask the worker to cache the same entry with play=true. When
     * the local file is ready the swap switches playback to it (see
     * cacheSwapEntryToLocalLocked). Paused state only requests the swap. */
    bool pausedRemote = false;
    if ((state == (int) MPD_STATE_PLAY || state == (int) MPD_STATE_PAUSE) &&
        song_pos >= 0 && song_pos < queue_len) {
        std::optional<Song> cur;
        if (song_id >= 0) cur = SQ.getSongBySId((unsigned) song_id);
        if (!cur) cur = SQ.getSongByPos((unsigned) song_pos);
        if (cur) {
            std::string curUrl = cur->getURL();
            if (!curUrl.empty() && (isHttpUrl(curUrl) || curUrl[0] == '/')) {
                CacheJob job;
                job.url = curUrl;
                job.title = cur->getTitle();
                job.artist = cur->getArtist();
                job.album = cur->getAlbum();
                job.duration = cur->getDuration();
                job.old_song_id = (song_id >= 0) ? song_id : cur->getQueueSId();
                job.play = (state == (int) MPD_STATE_PLAY);
                fprintf(stderr, "CACHE: current entry id=%d is remote; caching before play\n",
                        job.old_song_id);
                enqueueCacheJob(job);
                if (state == (int) MPD_STATE_PLAY) {
                    if (!mpd_run_pause(mpd.conn, true)) {
                        fprintf(stderr, "CACHE: pause remote current failed: %s\n",
                                mpd_connection_get_error_message(mpd.conn));
                        mpd_connection_clear_error(mpd.conn);
                    } else {
                        pausedRemote = true;
                    }
                }
            }
        }
    }
    /* ---- random-next draw: once per playing song, move it to the next slot ----
     * Skip while paused/stopped, in single (loop-one) mode, or when there is no
     * next slot (last entry with repeat off). When random is off only the draw
     * state is cleared; the queue order is never touched. */
    if (!shuffle) {
        randomResetStateLocked();
    } else if (!pausedRemote && state == (int) MPD_STATE_PLAY && single == 0 && queue_len > 1 &&
               song_pos >= 0 && song_pos < queue_len) {
        std::optional<Song> cur = SQ.getSongByPos((unsigned) song_pos);
        if (cur) {
            int curSid = cur->getQueueSId();
            /* mirror must agree with mpd about the current song id */
            if (curSid >= 0 && (song_id < 0 || curSid == song_id)) {
                int slot = (song_pos + 1 < queue_len) ? (song_pos + 1) : (repeat ? 0 : -1);
                bool haveChoice = false;
                if (slot >= 0 && g_randomLastChoiceForSong == curSid) {
                    std::optional<Song> atNext = SQ.getSongByPos((unsigned) slot);
                    if (atNext && atNext->getQueueSId() == g_randomChosenNextSid)
                        haveChoice = true;
                }
                if (!haveChoice && slot >= 0) {
                    /* candidates: every position except the current song, not in the bag */
                    std::vector<unsigned> cands;
                    for (int pass = 0; pass < 2 && cands.empty(); ++pass) {
                        if (pass == 1) g_randomPlayed.clear();  /* bag exhausted: new round */
                        for (int i = 0; i < queue_len; ++i) {
                            std::optional<Song> s = SQ.getSongByPos((unsigned) i);
                            if (!s) continue;
                            int sid = s->getQueueSId();
                            if (sid < 0 || sid == curSid) continue;
                            if (g_randomPlayed.find((unsigned) sid) != g_randomPlayed.end())
                                continue;
                            cands.push_back((unsigned) i);
                        }
                    }
                    if (!cands.empty()) {
                        unsigned candPos =
                            cands[(size_t) (randomNextU32() % (unsigned int) cands.size())];
                        std::optional<Song> picked = SQ.getSongByPos(candPos);
                        if (picked) {
                            int pickedSid = picked->getQueueSId();
                            /* mpd move(from,to): the moved entry ends at final position
                             * 'to'. queue_random_move_target() encodes "chosen ends at
                             * current+1" for candidates both before and after current
                             * (MPD v0.23.15 queue/Queue.cxx MoveRange). */
                            int intTarget = queue_random_move_target(
                                (int) candPos, song_pos, queue_len, repeat);
                            bool moved = true;
                            if (intTarget < 0) {
                                moved = false;
                            } else if (candPos != (unsigned) intTarget) {
                                moved = mpd_run_move(mpd.conn, candPos, (unsigned) intTarget);
                                if (!moved) {
                                    fprintf(stderr, "RANDOM: move failed from=%u to=%d: %s\n",
                                            candPos, intTarget,
                                            mpd_connection_get_error_message(mpd.conn));
                                    mpd_connection_clear_error(mpd.conn);
                                }
                            }
                            if (moved) {
                                /* keep the current position accurate for the prefetch below */
                                song_pos = queue_random_adjust_song_pos(
                                    (int) candPos, song_pos, queue_len, repeat);
                                g_randomLastChoiceForSong = curSid;
                                g_randomChosenNextSid = pickedSid;
                                /* current + drawn both enter the bag */
                                g_randomPlayed.insert((unsigned) curSid);
                                g_randomPlayed.insert((unsigned) pickedSid);
                                if (intTarget >= 0 && candPos != (unsigned) intTarget) {
                                    /* prefetch below must see the new queue order */
                                    queue_sync_from_mpd();
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    int curPos = -1, nextPos = -1;
    cachePredictNextPos(state, song_pos, queue_len, repeat, &curPos, &nextPos);
    if (nextPos >= 0) {
        std::optional<Song> nx = SQ.getSongByPos((unsigned) nextPos);
        if (nx) {
            std::string url = nx->getURL();
            if (!url.empty() && (isHttpUrl(url) || url[0] == '/')) {
                /* Always enqueue for a remote entry (even when the cached mp3
                 * already exists): the worker swaps the queue entry to local.
                 * enqueueCacheJob() dedups by url, and once swapped the entry
                 * url is the local filename so this branch stops. */
                CacheJob job;
                job.url = url;
                job.title = nx->getTitle();
                job.artist = nx->getArtist();
                job.album = nx->getAlbum();
                job.duration = nx->getDuration();
                job.old_song_id = nx->getQueueSId();
                job.play = false;
                enqueueCacheJob(job);
            } else if (url[0] != '/') {
                /* 2.0.0: local library entries look like "local/.../song.mp3" and
                 * exist directly under the music_directory (the cache dir). Do not
                 * fall through to the basename-only cache lookup for them. */
                if (fileSizeOf(joinPath(cacheDirPath(), url)) > 0) {
                    /* local file already exists: nothing to prefetch */
                } else {
                std::string base = cacheBaseName(url);
                if (fileSizeOf(joinPath(cacheDirPath(), base)) <= 0) {
                    CacheEntry ent;
                    bool have = false;
                    {
                        DlLock lock;
                        cacheIndexEnsureLoadedLocked();
                        std::map<std::string, CacheEntry>::iterator it = g_cacheIndex.find(base);
                        if (it != g_cacheIndex.end()) { ent = it->second; have = true; }
                    }
                    if (have && !ent.url.empty() &&
                        (isHttpUrl(ent.url) || ent.url[0] == '/')) {
                        CacheJob job;
                        job.url = ent.url;
                        job.title = ent.title.empty() ? nx->getTitle() : ent.title;
                        job.artist = ent.artist.empty() ? nx->getArtist() : ent.artist;
                        job.album = ent.album.empty() ? nx->getAlbum() : ent.album;
                        job.duration = ent.duration > 0 ? ent.duration : nx->getDuration();
                        job.old_song_id = nx->getQueueSId();
                        job.play = false;
                        enqueueCacheJob(job);
                    } else if (!have) {
                        fprintf(stderr, "CACHE: next local missing without index: %s\n",
                                url.c_str());
                    }
                }
                }
            }
        }
    }
    /* runtime limit: a limit lowered via POST /api/settings/cache takes effect on
     * the very next tick, no restart needed */
    if (cacheCountMp3Files() > cacheLimitGet()) cacheEvictIfNeededLocked();
    mpd_unlock();
}

/* ---------------- play interception: cache remote entry first, then play ---------------- */

extern "C" bool cache_request_play_by_sid(unsigned int song_id) {
    mpd_lock();
    if (!mpd_conn_ready()) {
        mpd_unlock();
        return false;
    }
    std::string url;
    std::string title, artist, album;
    int duration = 0;
    bool found = false;
    std::optional<Song> s = SQ.getSongBySId(song_id);
    if (s) {
        url = s->getURL();
        title = s->getTitle();
        artist = s->getArtist();
        album = s->getAlbum();
        duration = s->getDuration();
        found = true;
    } else {
        /* SQ mirror may lag behind addid; ask mpd for the uri and saved meta */
        std::string uri;
        unsigned pos = 0;
        if (queueFindEntryById((int) song_id, uri, pos)) {
            url = uri;
            found = true;
            queueMetaLookupFields(url, title, artist, album, duration);
        }
    }
    if (!found || url.empty()) {
        mpd_unlock();
        return false;
    }
    /* http(s) urls AND same-origin /api/proxy urls are remote entries: mpd must
     * not play them directly. (Previously a leading '/' fell through to the
     * "local file missing without index" path and was not intercepted.) */
    if (isHttpUrl(url) || url[0] == '/') {
        CacheJob job;
        job.url = url;
        job.title = title;
        job.artist = artist;
        job.album = album;
        job.duration = duration;
        job.old_song_id = (int) song_id;
        job.play = true;
        enqueueCacheJob(job);
        mpd_unlock();
        return true;
    }
    if (url[0] != '/' && cacheLocalFileExists(url)) {
        mpd_unlock();
        return false;  /* local file exists: let the caller play it directly */
    }
    if (url[0] != '/') {
        std::string key = cacheBaseName(url);
        CacheEntry ent;
        bool have = false;
        {
            DlLock lock;
            cacheIndexEnsureLoadedLocked();
            std::map<std::string, CacheEntry>::iterator it = g_cacheIndex.find(key);
            if (it != g_cacheIndex.end()) { ent = it->second; have = true; }
        }
        if (have && !ent.url.empty() && (isHttpUrl(ent.url) || ent.url[0] == '/')) {
            CacheJob job;
            job.url = ent.url;
            job.title = ent.title.empty() ? title : ent.title;
            job.artist = ent.artist.empty() ? artist : ent.artist;
            job.album = ent.album.empty() ? album : ent.album;
            job.duration = ent.duration > 0 ? ent.duration : duration;
            job.old_song_id = (int) song_id;
            job.play = true;
            enqueueCacheJob(job);
            mpd_unlock();
            return true;
        }
        fprintf(stderr, "CACHE: local file missing without index: %s\n", url.c_str());
    }
    mpd_unlock();
    return false;
}

/* Resolve a queue position to its mpd song id and run the play interception.
 * Used by SET_PLAY (mpd current = -1 -> position 0), SET_NEXT and SET_PREV. */
extern "C" bool cache_request_play_by_pos(unsigned int pos) {
    mpd_lock();
    if (!mpd_conn_ready()) {
        mpd_unlock();
        return false;
    }
    int id = -1;
    std::string uri;
    if (!queueFindEntryByPos(pos, id, uri) || id < 0) {
        mpd_unlock();
        return false;
    }
    bool ok = cache_request_play_by_sid((unsigned int) id);
    mpd_unlock();
    return ok;
}

/* ---------------- MPD_API_UPDATE_URL (2027-01-02, client-fed chain refresh) ----------
 * mpd has no "set uri" command, so replacing an entry's chain is the same swap the
 * cache layer already uses (addid the new uri, delete the old id, move the new id
 * back to the old position):
 *   1. look the entry up in the queue mirror by queue_sid (0 = not found => error line),
 *   2. add the new url, delete the old entry, move the new one to the old position,
 *   3. clear the stale marker - queueMetaSaveFields + syncFromMpd rebuild the mirror
 *      entry with stale = 0 and the new url,
 *   4. ask the worker to prefetch the new chain through the SAME entry point the
 *      prediction tick uses (enqueueCacheJob, play=false: swap in when ready).
 * The server never goes and fetches a new chain by itself; the url arrives from the
 * client. Refuses mpd's current song (deleting the playing id makes mpd jump).
 * Returns: 1 swapped / 0 no such queue_sid / -1 bad args / -2 entry is playing /
 * -3 mpd refused the swap.
 */
extern "C" int cache_update_url_by_sid(int queue_sid, const char *url) {
    if (url == NULL || queue_sid < 0) return -1;
    std::string newUrl(url);
    while (!newUrl.empty() && (newUrl[newUrl.size() - 1] == ' ' || newUrl[newUrl.size() - 1] == '\t'))
        newUrl.erase(newUrl.size() - 1);
    if (newUrl.empty() || hasUrlCtrl(newUrl) || !(isHttpUrl(newUrl) || newUrl[0] == '/')) return -1;

    mpd_lock();
    if (!mpd_conn_ready()) {
        mpd_unlock();
        return -1;
    }
    std::optional<Song> s = SQ.getSongBySId((unsigned int) queue_sid);
    if (!s) {
        mpd_unlock();
        return 0;
    }
    std::string title = s->getTitle();
    std::string artist = s->getArtist();
    std::string album = s->getAlbum();
    int duration = s->getDuration();

    std::string oldUri;
    unsigned pos = 0;
    if (!queueFindEntryById(queue_sid, oldUri, pos)) {
        mpd_unlock();
        return 0;
    }
    if (oldUri == newUrl) {
        /* same chain, fresh attempt: clear stale and prefetch, nothing to swap */
        s->setStale(0);
        SQ.updateSonge(*s);
        mpd_unlock();
        return 1;
    }
    int curBefore = -1;
    struct mpd_status *stBefore = mpd_run_status(mpd.conn);
    if (stBefore != NULL) {
        curBefore = (int) mpd_status_get_song_id(stBefore);
        mpd_status_free(stBefore);
    } else {
        mpd_connection_clear_error(mpd.conn);
    }
    if (curBefore == queue_sid) {
        mpd_unlock();
        return -2;
    }
    int newId = mpd_run_add_id(mpd.conn, newUrl.c_str());
    if (newId < 0) {
        fprintf(stderr, "UPDATE_URL: addid failed sid=%d url=%.80s: %s\n", queue_sid,
                newUrl.c_str(), mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        mpd_unlock();
        return -3;
    }
    int curAfter = -1;
    struct mpd_status *stAfter = mpd_run_status(mpd.conn);
    if (stAfter != NULL) {
        curAfter = (int) mpd_status_get_song_id(stAfter);
        mpd_status_free(stAfter);
    } else {
        mpd_connection_clear_error(mpd.conn);
    }
    if (curAfter == queue_sid) {
        fprintf(stderr, "UPDATE_URL: sid=%d became current during addid; declined\n", queue_sid);
        if (!mpd_run_delete_id(mpd.conn, (unsigned int) newId))
            mpd_connection_clear_error(mpd.conn);
        mpd_unlock();
        return -2;
    }
    if (!mpd_run_delete_id(mpd.conn, (unsigned int) queue_sid)) {
        fprintf(stderr, "UPDATE_URL: delete id=%d failed: %s\n", queue_sid,
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
        if (!mpd_run_delete_id(mpd.conn, (unsigned int) newId))
            mpd_connection_clear_error(mpd.conn);
        mpd_unlock();
        return -3;
    }
    if (!mpd_run_move_id(mpd.conn, (unsigned int) newId, pos)) {
        fprintf(stderr, "UPDATE_URL: move id=%d to pos=%u failed: %s\n", newId, pos,
                mpd_connection_get_error_message(mpd.conn));
        mpd_connection_clear_error(mpd.conn);
    }
    randomNoteQueueIdChanged(queue_sid, newId);
    /* stale is cleared by construction: the mirror entry for the new id is rebuilt
     * from this record with the default (0) and the new url. */
    queueMetaSaveFields(newUrl, title, artist, album, duration);
    SQ.syncFromMpd();
    CacheJob job;
    job.url = newUrl;
    job.title = title;
    job.artist = artist;
    job.album = album;
    job.duration = duration;
    job.old_song_id = newId;
    job.play = false;
    enqueueCacheJob(job);      /* the prefetch entry point the tick uses */
    fprintf(stderr, "UPDATE_URL: sid=%d -> id=%d pos=%u url=%.80s (stale cleared, prefetch queued)\n",
            queue_sid, newId, pos, newUrl.c_str());
    mpd_unlock();
    return 1;
}

static void handleQueueCachePost(struct mg_connection *c, struct mg_http_message *hm) {
    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    json in;
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in)) {
        replyBadRequest(c);
        return;
    }
    std::string action = safeJsonString(in, "action");
    if (action != "play" && action != "add") {
        json err;
        err["error"] = "action must be play or add";
        replyJsonObj(c, 400, err);
        return;
    }
    if (!in.contains("tracks") || !in["tracks"].is_array()) {
        json err;
        err["error"] = "tracks must be an array";
        replyJsonObj(c, 400, err);
        return;
    }
    const json &tracks = in["tracks"];
    for (const auto &t : tracks) {
        if (!t.is_object() || !t.contains("url") || !t["url"].is_string() ||
            t["url"].get<std::string>().empty()) {
            json err;
            err["error"] = "each track needs a non-empty url";
            replyJsonObj(c, 400, err);
            return;
        }
    }
    std::vector<int> sids;
    mpd_lock();
    addTracksArray(tracks, &sids);
    std::string qj = SQ.toJson();
    /* action=play caches/plays only tracks[0]; action=add starts no download here.
     * Every other entry is fetched later by the prediction tick (or by play interception). */
    if (action == "play" && !sids.empty() && sids[0] >= 0) {
        unsigned int sid = (unsigned int) sids[0];
        if (!cache_request_play_by_sid(sid)) {
            if (mpd_conn_ready()) {
                if (!mpd_run_play_id(mpd.conn, sid)) {
                    fprintf(stderr, "CACHE: play id=%u failed: %s\n", sid,
                            mpd_connection_get_error_message(mpd.conn));
                    mpd_connection_clear_error(mpd.conn);
                }
            }
        }
    }
    mpd_unlock();
    mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", qj.c_str());
}

static void replyCacheStats(struct mg_connection *c) {
    std::vector<CacheFileInfo> files;
    cacheListFiles(files);
    long long bytes = 0;
    for (size_t i = 0; i < files.size(); ++i) bytes += files[i].size;
    json out;
    out["files"] = (int) files.size();
    out["bytes"] = bytes;
    out["dir"] = cacheDirPath();
    out["max"] = cacheLimitGet();   /* 2027-01-02: runtime limit, not a constant */
    replyJsonObj(c, 200, out);
}

void callback_http(struct mg_connection *c,struct mg_http_message *hm,const char *s_root_dir)
{
    int queue_sid;

    /* 已知 /api/* 路由的方法校验：方法不匹配时必须**明确回包**。
       原先这些分支直接 return 不回包，调用方随后会在日志里读空的响应缓冲
       （main.cpp 的 c->send.buf + 9）→ 越界读 → SIGSEGV。
       局域网内任何一次错误方法的请求（甚至浏览器预取）都能把服务打崩。 */
    {
        bool is_post_route = mg_match(hm->uri, mg_str(API_QUEUE_ADD_STAR), NULL) ||
                             mg_match(hm->uri, mg_str(API_QUEUE_REPLACE_STAR), NULL) ||
                             mg_match(hm->uri, mg_str(API_QUEUE_DEL), NULL) ||
                             mg_match(hm->uri, mg_str(API_LIBRARY), NULL) ||
                             mg_match(hm->uri, mg_str(API_SOURCES), NULL) ||
                             mg_match(hm->uri, mg_str(API_DOWNLOAD_DIRS), NULL) ||
                             mg_match(hm->uri, mg_str(API_FAVORITES), NULL) ||
                             mg_match(hm->uri, mg_str(API_DOWNLOAD), NULL) ||
                             mg_match(hm->uri, mg_str(API_QUEUE_CACHE), NULL) ||
                             mg_match(hm->uri, mg_str(API_SETTINGS_PORT), NULL) ||
                             mg_match(hm->uri, mg_str(API_SETTINGS_CACHE), NULL) ||   /* 2027-01-02: cache limit POST */
                             mg_match(hm->uri, mg_str(API_SETTINGS_LOCAL_LIBRARY), NULL) || /* 2.0.0: local library dir POST */
                             mg_match(hm->uri, mg_str(API_MINT_BOOK), NULL) || /* 2.0.0: mint book upsert */
                             mg_match(hm->uri, mg_str(API_BOOKMARK), NULL);   /* B6: POST add/delete */
        bool is_get_route  = mg_match(hm->uri, mg_str(API_HELLO), NULL) ||
                             mg_match(hm->uri, mg_str(API_QUEUE), NULL) ||
                             mg_match(hm->uri, mg_str(API_LIBRARY), NULL) ||
                             mg_match(hm->uri, mg_str(API_SOURCES), NULL) ||
                             mg_match(hm->uri, mg_str(API_DOWNLOAD_DIRS), NULL) ||
                             mg_match(hm->uri, mg_str(API_FAVORITES), NULL) ||
                             mg_match(hm->uri, mg_str(API_DOWNLOAD_STATUS), NULL) ||
                             mg_match(hm->uri, mg_str(API_CACHE_STATS), NULL) ||
                             mg_match(hm->uri, mg_str(API_PROXY), NULL) ||
                             mg_match(hm->uri, mg_str(API_SETTINGS_PORT), NULL) ||
                             mg_match(hm->uri, mg_str(API_SETTINGS_CACHE), NULL) ||   /* 2027-01-02: cache limit GET */
                             mg_match(hm->uri, mg_str(API_SETTINGS_LOCAL_LIBRARY), NULL) || /* 2.0.0: local library dir GET */
                             mg_match(hm->uri, mg_str(API_FS_DIRS), NULL) ||             /* 2.0.0: directory picker GET */
                             mg_match(hm->uri, mg_str(API_MINT_BOOK), NULL) ||           /* 2.0.0: mint book lookup/list */
                             mg_match(hm->uri, mg_str(API_CAPABILITIES), NULL) ||   /* B8 */
                             mg_match(hm->uri, mg_str(API_LYRICS_LOCAL), NULL) ||   /* B5 */
                             mg_match(hm->uri, mg_str(API_BOOKMARK), NULL) ||       /* B6: list */
                             mg_match(hm->uri, mg_str("/stream"), NULL);  // G7-S3b：/stream 为同源转发的兼容别名（同语义）
        bool method_ok = (is_post_route && mg_match(hm->method, mg_str("POST"), NULL)) ||
                         (is_get_route  && mg_match(hm->method, mg_str("GET"), NULL));
        if ((is_post_route || is_get_route) && !method_ok) {
            mg_http_reply(c, 405, "Content-Type: application/json\r\n",
                          "{\"error\":\"method not allowed\"}\n");
            return;
        }
    }

    if (mg_match(hm->uri, mg_str(API_HELLO), NULL)) {              // REST API call?
        mg_http_reply(c, 200, "", "{%m:%d}\n", MG_ESC("status"), 1);    // Yes. Respond JSON
    }else if(mg_match(hm->uri, mg_str(API_QUEUE_ADD_STAR), NULL)) {//将浏览器发送的json转成song并加入mpd queue
        if(mg_match(hm->method, mg_str("POST"),NULL)){
            //printf("POST request body: %.*s\n", (int) hm->body.len, hm->body.buf);
             bool ok = false;
             mpd_lock();//与轮询线程的队列同步串行化
             queue_sid = addTrackTompd(hm, ok);//添加track到queue
            if(!ok){
                mpd_unlock();
                replyBadRequest(c);
                return;
            }
            if(mg_match(hm->uri, mg_str(API_QUEUE_ADD_PLAY), NULL))
               SQ.playSid(queue_sid);//播放
            std::string qj = SQ.toJson();
            mpd_unlock();
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", qj.c_str());
        }
    }else if(mg_match(hm->uri, mg_str(API_QUEUE_REPLACE_STAR), NULL)) {//将浏览器发送的json转成song并替换mpd queue
        if(mg_match(hm->method, mg_str("POST"),NULL)){
            //printf("POST request body: %.*s\n", (int) hm->body.len, hm->body.buf);
            bool ok = false;
            mpd_lock();//与轮询线程的队列同步串行化
            // 只清内存镜像：mpd 侧的清空由 addTrackTompd 在 SQ 为空时分一次 clear 完成，
            // 原来先 SQ.clear()（含 mpd_run_clear）再进 addTrackTompd（又 clear 一次）= 同一请求两次 clear
            SQ.Queue::clear();
            addTrackTompd(hm, ok);
            if(!ok){
                mpd_unlock();
                replyBadRequest(c);
                return;
            }
            if(mg_match(hm->uri, mg_str(API_QUEUE_REPLACE_PLAY), NULL))
                SQ.playPos(0);
            std::string qj = SQ.toJson();
            mpd_unlock();
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", qj.c_str());
        }
    }else if(mg_match(hm->uri, mg_str(API_QUEUE_DEL), NULL)) { //删除某歌曲
        if(mg_match(hm->method, mg_str("POST"),NULL)){
            //printf("POST request body: %.*s\n", (int) hm->body.len, hm->body.buf);
            mpd_lock();//与轮询线程的队列同步串行化
            bool ok = rmTrackBySid(hm);
            std::string qj = SQ.toJson();
            mpd_unlock();
            if(!ok){
                replyBadRequest(c);
                return;
            }
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", qj.c_str());
        }                      
    }else if(mg_match(hm->uri, mg_str(API_QUEUE_CACHE), NULL)) {
        if(mg_match(hm->method, mg_str("POST"), NULL)){
            handleQueueCachePost(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_CACHE_STATS), NULL)) {
        if(mg_match(hm->method, mg_str("GET"), NULL)){
            replyCacheStats(c);
        }
    }else if(mg_match(hm->uri, mg_str(API_QUEUE), NULL)) { //查询队列
        if(mg_match(hm->method, mg_str("GET"),NULL)){
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", queueJson().c_str());
        }
    }else if(mg_match(hm->uri, mg_str(API_LIBRARY), NULL)) { //查询专辑列表
        if(mg_match(hm->method, mg_str("GET"),NULL)){
            // 2.0.0: if the local library link was just applied, ask MPD to rescan once.
            localLibraryFlushPendingRescan();
            // 只回快照并置刷新（下一 tick 由 mpd 轮询线程扫全库）；不再在事件线程里持锁 list_all_meta
            s_libDirty.store(true);
            // 与 library_refresh_if_needed() 的写侧同一把 mpd_lock：锁内拷贝快照，锁外回复
            std::string libJson;
            mpd_lock();
            libJson = s_libJson;
            mpd_unlock();
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", libJson.c_str());
        }
        if(mg_match(hm->method, mg_str("POST"),NULL)){//查询某专辑，查询id在post中
            std::string albumJson;
            if(!queryAlbum(hm, albumJson)){
                replyBadRequest(c);
                return;
            }
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", albumJson.c_str());
        }
    }else if(mg_match(hm->uri, mg_str(API_SOURCES), NULL)) {
        // 2026-12-31：音源（lx 自定义源脚本 + 点歌来源偏好）存这台机器上，跨设备共享。
        // 文件与队列元数据同目录：.mpd/aurmpd-sources.json；GET 取原文，POST 覆盖写。
        const char *sfile = ".mpd/aurmpd-sources.json";
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            FILE *f = fopen(sfile, "rb");
            if (f == NULL) {
                mg_http_reply(c, 200, "Content-Type: application/json\r\n", "{\"records\":[],\"playSource\":\"\"}\n");
            } else {
                std::string body;
                char buf[4096];
                size_t n = 0;
                while ((n = fread(buf, 1, sizeof(buf), f)) > 0) {
                    if (body.size() + n > (3UL * 1024UL * 1024UL)) break;
                    body.append(buf, n);
                }
                fclose(f);
                if (body.empty()) body = "{\"records\":[],\"playSource\":\"\"}";
                /* Validate before replying: a corrupt/NUL-containing file must not
                 * be echoed with %s (which truncates at NUL). */
                json inCheck;
                if (!parseJsonObjectText(body, inCheck))
                    body = "{\"records\":[],\"playSource\":\"\"}\n";
                mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", body.c_str());
            }
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            if (hm->body.len == 0 || hm->body.buf[0] != '{') {
                replyBadRequest(c);
                return;
            }
            std::string body(hm->body.buf, (size_t) hm->body.len);
            json inCheck;
            if (!parseJsonObjectText(body, inCheck)) {
                replyBadRequest(c);
                return;
            }
            if (!writeTextFileAtomic(sfile, body)) {
                mg_http_reply(c, 500, "Content-Type: application/json\r\n", "{\"error\":\"cannot write sources file\"}\n");
                return;
            }
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "{\"status\":1}\n");
        }
    }else if(mg_match(hm->uri, mg_str(API_DOWNLOAD_DIRS), NULL)) {
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyDownloadDirs(c);
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            saveDownloadDirs(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_SETTINGS_PORT), NULL)) {
        /* 端口设置：GET 读形状，POST 写文件（写 + 重启生效，不改本机任何监听） */
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replySettingsPort(c);
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            saveSettingsPort(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_SETTINGS_CACHE), NULL)) {
        /* 2027-01-02 缓存上限：GET 读运行值，POST 写文件 + 立刻改运行值（不需重启） */
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replySettingsCache(c);
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            saveSettingsCache(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_SETTINGS_LOCAL_LIBRARY), NULL)) {
        /* 2.0.0 本地曲库目录：GET 读当前设置，POST 写文件 + 重建 junction + 让 MPD 重扫 */
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replySettingsLocalLibrary(c);
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            saveSettingsLocalLibrary(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_FS_DIRS), NULL)) {
        /* 2.0.0 目录选择器：列一层子目录 + 盘符/根 */
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyFsDirs(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_MINT_BOOK), NULL)) {
        /* 2.0.0 服务端记账本：在线队列条目的来源与取链参数（跨浏览器/重启共用） */
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyMintBook(c, hm);
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            saveMintBook(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_FAVORITES), NULL)) {
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyFavorites(c);
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            saveFavorites(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_BOOKMARK), NULL)) {
        /* B6 书签：与收藏同一存储方式（.mpd/ + 原子替换），GET 列、POST 增删 */
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyBookmarks(c);
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            saveBookmark(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_CAPABILITIES), NULL)) {
        /* B8 能力自报：只由代码事实导出（版本常量 + 已实现端点 + 已实现 WS 命令） */
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyCapabilities(c);
        }
    }else if(mg_match(hm->uri, mg_str(API_LYRICS_LOCAL), NULL)) {
        /* B5 本地歌词：?path= 相对 mpd music_directory，同名 .lrc，纯文本返回 */
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyLocalLyric(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_DOWNLOAD_STATUS), NULL)) {
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyDownloadStatus(c);
        }
    }else if(mg_match(hm->uri, mg_str(API_DOWNLOAD), NULL)) {
        if (mg_match(hm->method, mg_str("POST"), NULL)) {
            handleDownloadPost(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str(API_PROXY), NULL)
             || mg_match(hm->uri, mg_str("/stream"), NULL)) { // G7-S3b 同源转发（GET）；/stream 为兼容别名，同一调用点
        if(mg_match(hm->method, mg_str("GET"),NULL)){
            proxy_handle(c, hm);   // 全部回包（含 400/403/502/504 拒绝）在 proxy.cpp 里做
        }
    }else{
        struct mg_http_serve_opts opts = {.root_dir = s_root_dir};  // For all other URLs,
        mg_http_serve_dir(c, hm, &opts);                     // Serve static files
    }
    //mg_send_status(c, 404);
    //mg_printf_data(c, "Not Found");
}