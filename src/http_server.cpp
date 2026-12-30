#include <iostream>
#include <atomic>
#include <string>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <vector>
#include <map>
#include <algorithm>
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <process.h>
#else
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#include <pthread.h>
#endif
#include "http_server.hpp"
#include "json.hpp"
#include "song.hpp"
//#include "queue.hpp"
#include "mpdqueue.hpp"
#include "library.hpp"
#include "proxy.hpp"   // G7-S3 同源转发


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

    out = LQ.AlbumToJson(j["album"].get<std::string>());
    return true;
}
//根据post内容加入track到mpd的queue，并且返回第一个加入的queue_sid；body 不合法时 ok=false
int addTrackTompd(struct mg_http_message *hm, bool &ok){
    json jsonArray;
    int queue_sid = -1;
    int queue_sid_t = -1;

    ok = false;
    if(!parseBody(hm, jsonArray))
        return -1;
    // 检查解析结果是否为数组
    if (!jsonArray.is_array()) {
        std::cerr << "jsonArray not is_array" <<std::endl;
        return -1;
    }
    ok = true;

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
            if((queue_sid != -1) && (queue_sid_t == -1))//记住第一个加入queue的id，作为返回值
                queue_sid_t = queue_sid;
        }
    }
    //根据当前queue补全song position信息
    SQ.makeupPos();
    return  queue_sid_t;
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
 *   .mpd/aurmpd-favorites.json      {"items":[{id,name,artist,album,duration,rid,source}]}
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

/* ---------------- favorites ---------------- */

static void replyFavorites(struct mg_connection *c) {
    std::string text;
    if (!readTextFile(kFavoritesFile, text)) {
        mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", "{\"items\":[]}\n");
        return;
    }
    mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", text.c_str());
}

static void saveFavorites(struct mg_connection *c, struct mg_http_message *hm) {
    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    json in;
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in)) { replyBadRequest(c); return; }
    if (!in.contains("items") || !in["items"].is_array()) in["items"] = json::array();
    if (!writeTextFileFull(kFavoritesFile, in.dump())) {
        json err;
        err["error"] = "cannot write favorites file";
        replyJsonObj(c, 500, err);
        return;
    }
    json ok;
    ok["status"] = 1;
    replyJsonObj(c, 200, ok);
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

static std::string sanitizeFilename(const std::string &in) {
    std::string s = in;
    size_t slash = s.find_last_of("/\\");
    if (slash != std::string::npos) s = s.substr(slash + 1);
    std::string out;
    for (size_t i = 0; i < s.size(); ++i) {
        unsigned char ch = (unsigned char) s[i];
        if (ch < 0x20) continue;
        if (ch == '/' || ch == '\\' || ch == ':' || ch == '*' || ch == '?' ||
            ch == '"' || ch == '<' || ch == '>' || ch == '|') continue;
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
    for (size_t i = 0; i < a.size(); ++i) {
        if (a[i] == L'"') out.push_back(L'\\');
        out.push_back(a[i]);
    }
    out.push_back(L'"');
    return out;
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

static void runDownloadTask(std::string id, std::string url, std::string dir, std::string filename) {
    std::string fullPath = joinPath(dir, filename);
    int rc = -1;
#ifdef _WIN32
    ensureDirW(utf8ToWide(dir));
    std::wstring cmd = L"curl.exe -L --fail --silent --show-error -o " +
        quoteW(utf8ToWide(fullPath)) + L" " + quoteW(utf8ToWide(url));
    rc = _wsystem(cmd.c_str());
#else
    ensureDirPosix(dir);
    std::string cmd = "curl -L --fail --silent --show-error -o '" + fullPath + "' '" + url + "'";
    rc = std::system(cmd.c_str());
#endif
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
};

static void runDownloadJob(DownloadJob *job) {
    if (job == NULL) return;
    runDownloadTask(job->id, job->url, job->dir, job->filename);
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

static void launchDownloadTask(const std::string &id, const std::string &url,
                               const std::string &dir, const std::string &filename) {
    DownloadJob *job = new DownloadJob();
    job->id = id;
    job->url = url;
    job->dir = dir;
    job->filename = filename;
#ifdef _WIN32
    _beginthread(downloadThreadEntry, 0, job);
#else
    pthread_t tid;
    if (pthread_create(&tid, NULL, downloadThreadEntry, job) == 0) {
        pthread_detach(tid);
    } else {
        delete job;
    }
#endif
}

static void handleDownloadPost(struct mg_connection *c, struct mg_http_message *hm) {
    if (hm->body.len == 0 || hm->body.buf[0] != '{') { replyBadRequest(c); return; }
    json in;
    if (!parseJsonObjectText(std::string(hm->body.buf, (size_t) hm->body.len), in)) { replyBadRequest(c); return; }
    std::string url = safeJsonString(in, "url");
    std::string dir = safeJsonString(in, "dir");
    std::string filename = sanitizeFilename(safeJsonString(in, "filename"));
    if (url.empty()) {
        json err;
        err["error"] = "missing url";
        replyJsonObj(c, 400, err);
        return;
    }
    if (url[0] == '/') {
        // Same-origin relative URL: only ever rewrite to loopback with our own port.
        url = "http://127.0.0.1:" + std::to_string(http_local_port()) + url;
    }
    if (!isHttpUrl(url)) {
        json err;
        err["error"] = "only http/https url allowed";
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
    launchDownloadTask(id, url, dir, filename);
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

void callback_http(struct mg_connection *c,struct mg_http_message *hm,const char *s_root_dir)
{
    int queue_sid;

    /* 已知 /api/* 路由的方法校验：方法不匹配时必须**明确回包**。
       原先这些分支直接 return 不回包，调用方随后会在日志里读空的响应缓冲
       （main.cpp 的 c->send.buf + 9）→ 越界读 → SIGSEGV。
       局域网内任何一次错误方法的请求（甚至浏览器预取）都能把服务打崩。 */
    {
        bool is_post_route = mg_match(hm->uri, mg_str("/api/queue/add/*"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/queue/replace/*"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/queue/del"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/library"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/sources"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/download/dirs"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/favorites"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/download"), NULL);
        bool is_get_route  = mg_match(hm->uri, mg_str("/api/hello"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/queue"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/library"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/sources"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/download/dirs"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/favorites"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/download/status"), NULL) ||
                             mg_match(hm->uri, mg_str("/api/proxy"), NULL) ||
                             mg_match(hm->uri, mg_str("/stream"), NULL);  // G7-S3b：/stream 为同源转发的兼容别名（同语义）
        bool method_ok = (is_post_route && mg_match(hm->method, mg_str("POST"), NULL)) ||
                         (is_get_route  && mg_match(hm->method, mg_str("GET"), NULL));
        if ((is_post_route || is_get_route) && !method_ok) {
            mg_http_reply(c, 405, "Content-Type: application/json\r\n",
                          "{\"error\":\"method not allowed\"}\n");
            return;
        }
    }

    if (mg_match(hm->uri, mg_str("/api/hello"), NULL)) {              // REST API call?
        mg_http_reply(c, 200, "", "{%m:%d}\n", MG_ESC("status"), 1);    // Yes. Respond JSON
    }else if(mg_match(hm->uri, mg_str("/api/queue/add/*"), NULL)) {//将浏览器发送的json转成song并加入mpd queue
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
            if(mg_match(hm->uri, mg_str("/api/queue/add/play"), NULL))
               SQ.playSid(queue_sid);//播放
            std::string qj = SQ.toJson();
            mpd_unlock();
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", qj.c_str());
        }
    }else if(mg_match(hm->uri, mg_str("/api/queue/replace/*"), NULL)) {//将浏览器发送的json转成song并替换mpd queue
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
            if(mg_match(hm->uri, mg_str("/api/queue/replace/play"), NULL))
                SQ.playPos(0);
            std::string qj = SQ.toJson();
            mpd_unlock();
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", qj.c_str());
        }
    }else if(mg_match(hm->uri, mg_str("/api/queue/del"), NULL)) { //删除某歌曲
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
    }else if(mg_match(hm->uri, mg_str("/api/queue"), NULL)) { //查询队列
        if(mg_match(hm->method, mg_str("GET"),NULL)){
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", queueJson().c_str());
        }
    }else if(mg_match(hm->uri, mg_str("/api/library"), NULL)) { //查询专辑列表
        if(mg_match(hm->method, mg_str("GET"),NULL)){
            // 只回快照并置刷新（下一 tick 由 mpd 轮询线程扫全库）；不再在事件线程里持锁 list_all_meta
            s_libDirty.store(true);
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", s_libJson.c_str());
        }
        if(mg_match(hm->method, mg_str("POST"),NULL)){//查询某专辑，查询id在post中
            std::string albumJson;
            if(!queryAlbum(hm, albumJson)){
                replyBadRequest(c);
                return;
            }
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", albumJson.c_str());
        }
    }else if(mg_match(hm->uri, mg_str("/api/sources"), NULL)) {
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
                mg_http_reply(c, 200, "Content-Type: application/json\r\n", "%s", body.c_str());
            }
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            if (hm->body.len == 0 || hm->body.buf[0] != '{') {
                replyBadRequest(c);
                return;
            }
            FILE *f = fopen(sfile, "wb");
            if (f == NULL) {
                mg_http_reply(c, 500, "Content-Type: application/json\r\n", "{\"error\":\"cannot write sources file\"}\n");
                return;
            }
            size_t wr = fwrite(hm->body.buf, 1, hm->body.len, f);
            fclose(f);
            if (wr != (size_t) hm->body.len) {
                mg_http_reply(c, 500, "Content-Type: application/json\r\n", "{\"error\":\"write incomplete\"}\n");
                return;
            }
            mg_http_reply(c, 200, "Content-Type: application/json\r\n", "{\"status\":1}\n");
        }
    }else if(mg_match(hm->uri, mg_str("/api/download/dirs"), NULL)) {
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyDownloadDirs(c);
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            saveDownloadDirs(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str("/api/favorites"), NULL)) {
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyFavorites(c);
        } else if (mg_match(hm->method, mg_str("POST"), NULL)) {
            saveFavorites(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str("/api/download/status"), NULL)) {
        if (mg_match(hm->method, mg_str("GET"), NULL)) {
            replyDownloadStatus(c);
        }
    }else if(mg_match(hm->uri, mg_str("/api/download"), NULL)) {
        if (mg_match(hm->method, mg_str("POST"), NULL)) {
            handleDownloadPost(c, hm);
        }
    }else if(mg_match(hm->uri, mg_str("/api/proxy"), NULL)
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