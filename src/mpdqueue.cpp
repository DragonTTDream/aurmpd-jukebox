#include "mpdqueue.hpp"

#include <cerrno>
#include <cstdio>
#include <map>
#include <cstdlib>
#include <cstring>
#include <vector>

/*
 * 2026-12-30：队列元数据持久化。
 * mpd 对 URL 流没有 TITLE/ARTIST 标签 —— aurmpd 重启/重连后 syncFromMpd 从 mpd 重建队列时
 * 拿不到标题，只能回退成 URI（用户看到「播放页歌名全是网址」）。
 * 这里把通过 aurmpd 入队的元数据按 URL 存盘（.mpd/aurmpd-queue-meta），重建时补回。
 */
#define QUEUE_META_FILE ".mpd/aurmpd-queue-meta"

static std::string metaEnc(const std::string &v) {
    static const char *hex = "0123456789ABCDEF";
    std::string out;
    for (size_t i = 0; i < v.size(); i++) {
        unsigned char c = (unsigned char) v[i];
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
            c == '-' || c == '_' || c == '.' || c == '~' || c == ':' || c == '/')
            out.push_back((char) c);
        else { out.push_back('%'); out.push_back(hex[c >> 4]); out.push_back(hex[c & 15]); }
    }
    return out;
}

static int metaHex(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

static std::string metaDec(const std::string &v) {
    std::string out;
    for (size_t i = 0; i < v.size(); i++) {
        if (v[i] == '%' && i + 2 < v.size()) {
            int a = metaHex(v[i + 1]), b = metaHex(v[i + 2]);
            if (a >= 0 && b >= 0) { out.push_back((char) ((a << 4) | b)); i += 2; continue; }
        }
        out.push_back(v[i]);
    }
    return out;
}

/* 入队成功时把元数据追加一行：url 	 title 	 artist 	 album 	 duration（全部百分号转义） */
void queueMetaSaveFields(const std::string &url, const std::string &title, const std::string &artist,
                         const std::string &album, int duration) {
    FILE *f = fopen(QUEUE_META_FILE, "ab");
    if (f == NULL) return;
    std::string u = metaEnc(url), ti = metaEnc(title), ar = metaEnc(artist),
                al = metaEnc(album);
    int written = fprintf(f, "%s\t%s\t%s\t%s\t%d\n", u.c_str(), ti.c_str(), ar.c_str(), al.c_str(),
            duration);
    if (written < 0)
        std::cerr << "queueMetaSave: write failed" << std::endl;
    if (fclose(f) != 0)
        std::cerr << "queueMetaSave: close failed" << std::endl;
}

static void queueMetaSave(const Song &s) {
    queueMetaSaveFields(s.getURL(), s.getTitle(), s.getArtist(), s.getAlbum(), s.getDuration());
}

/* 按 URL 查元数据（同一 URL 多行时后写覆盖先写）；文件小，逐行扫描即可 */
static bool queueMetaLookup(const std::string &url, std::string &title, std::string &artist,
                            std::string &album, int &duration) {
    FILE *f = fopen(QUEUE_META_FILE, "rb");
    if (f == NULL) return false;
    char line[8192];
    bool found = false;
    while (fgets(line, sizeof(line), f) != NULL) {
        char *nl = strchr(line, '\n');
        if (nl == NULL && strlen(line) == sizeof(line) - 1) {
            /* 行缓冲读满仍无换行：这条记录超长，丢掉剩余部分，避免拿半条记录去匹配 */
            int ch;
            while ((ch = fgetc(f)) != '\n' && ch != EOF) {}
            std::cerr << "queueMetaLookup: overlong record skipped" << std::endl;
            continue;
        }
        if (nl) *nl = '\0';
        char *p1 = strchr(line, '\t');
        if (p1 == NULL) continue;
        *p1++ = '\0';
        if (metaDec(line) != url) continue;
        char *p2 = strchr(p1, '\t');
        if (p2 == NULL) continue;
        *p2++ = '\0';
        char *p3 = strchr(p2, '\t');
        if (p3 == NULL) continue;
        *p3++ = '\0';
        char *p4 = strchr(p3, '\t');
        if (p4 == NULL) continue;
        *p4++ = '\0';
        title = metaDec(p1);
        artist = metaDec(p2);
        album = metaDec(p3);
        duration = atoi(p4);
        found = true;
    }
    if (ferror(f))
        std::cerr << "queueMetaLookup: read failed" << std::endl;
    if (fclose(f) != 0)
        std::cerr << "queueMetaLookup: close failed" << std::endl;
    return found;
}

bool queueMetaLookupFields(const std::string &url, std::string &title,
                           std::string &artist, std::string &album, int &duration) {
    title = "";
    artist = "";
    album = "";
    duration = 0;
    return queueMetaLookup(url, title, artist, album, duration);
}

using json = nlohmann::json;

// 解析 tag 的前导数字；音频 tag 是用户数据，可能为空或非数字（"live"、"1/12"），
// 用 strtol 而不是 std::stoi，避免抛异常导致进程终止。
static int parseLeadingInt(const char *value, int fallback) {
    if (value == nullptr || *value == '\0')
        return fallback;
    errno = 0;
    char *end = nullptr;
    long parsed = std::strtol(value, &end, 10);
    if (end == value || errno == ERANGE)
        return fallback;
    return static_cast<int>(parsed);
}

// 定义 Mpdqueue 类来管理mpd列表
// 添加歌曲到队列末尾
int Mpdqueue::addSong(Song& song) {
    // 发送addid命令并获取歌曲queue_id
    mpd_lock();
    if (!mpd_conn_ready()) { mpd_unlock(); return -1; }   /* 2026-12-30：conn 空时别调 mpd_run_*（assert→abort） */
    int queue_sid = mpd_run_add_id(mpd.conn, song.getURL().c_str());
    if (queue_sid < 0) {
        std::cerr<<"Failed to add song:"<<mpd_connection_get_error_message(mpd.conn)<<" song.url="<<song.getURL().c_str()<<std::endl;
        mpd_unlock();
        return -1;
    }else{
        mpd_unlock();
        song.setQueueSId(queue_sid);//add queue id
        Queue::addSong(song);
        queueMetaSave(song);  /* 2026-12-30：入队即存元数据，mpd 重启/重连重建队列时靠它补回标题 */
        return queue_sid;
    }
}

// 通过查询queue根据id补全queue队列的pos信息
void Mpdqueue::makeupPos(){
    mpd_lock();
    if (!mpd_conn_ready()) { mpd_unlock(); return; }
    if (!mpd_send_list_queue_meta(mpd.conn)) {
        std::cerr << "Get queue failed: " << mpd_connection_get_error_message(mpd.conn) << std::endl;
        mpd_unlock();
        return;
    }    
    mpd_song *song;
    while ((song = mpd_recv_song(mpd.conn)) != nullptr) {
        unsigned int position = mpd_song_get_pos(song);
        unsigned int sid = mpd_song_get_id(song);
        std::optional<Song> m_song = getSongBySId(sid);
        if(m_song){
            (*m_song).setPos(position);
            updateSonge(*m_song);
        }
        mpd_song_free(song);
    }
    // 必须收尾：mpd_recv_song 返回 nullptr 后响应仍剩 OK 行，不读完会让后续命令在错位的
    // 连接上收发（libmpdclient 协议错位）——2026-12-30 实测 mpd 卡死不 accept 的候选根因。
    if (mpd_connection_get_error(mpd.conn) != MPD_ERROR_SUCCESS ||
        !mpd_response_finish(mpd.conn)) {
        std::cerr << "recive queue failed: " << mpd_connection_get_error_message(mpd.conn) << std::endl;
        mpd_connection_clear_error(mpd.conn);
    }
    mpd_unlock();
}

// 清空歌曲队列
void Mpdqueue::clear() {
    mpd_lock();
    if (mpd_conn_ready()) mpd_run_clear(mpd.conn);
    mpd_unlock();
    Queue::clear();
}

////播放pos位置的歌曲
void Mpdqueue::playPos(int pos){
    if(getSongByPos(pos)){
        mpd_lock();
        if (mpd_conn_ready()) {
            /* 2026-12-31: remote url entries are cached first (worker plays when done) */
            std::optional<Song> target = getSongByPos(pos);
            bool handled = false;
            if (target)
                handled = cache_request_play_by_sid((unsigned int) target->getQueueSId());
            if (!handled) mpd_run_play_pos(mpd.conn,pos);
        }
        mpd_unlock();
    }
}

//根据queue_sid播放歌曲
void Mpdqueue::playSid(int queue_sid){
    if(getSongBySId(queue_sid)){
        mpd_lock();
        if (mpd_conn_ready()) {
            /* 2026-12-31: remote url entries are cached first (worker plays when done) */
            bool handled = cache_request_play_by_sid((unsigned int) queue_sid);
            if (!handled) mpd_run_play_id(mpd.conn,queue_sid);
        }
        mpd_unlock();
    }
}

// 删除指定 queue_sid 的歌曲
bool Mpdqueue::removeSongBySid(const int queue_sid) {
    mpd_lock();
    if (!mpd_conn_ready()) {
        mpd_unlock();
        return false;   /* conn 空：不删本地镜像，等重连后 syncFromMpd 统一校准 */
    }
    bool ok = mpd_run_delete_id(mpd.conn, queue_sid);
    if (ok) {
        Queue::removeSongBySid(queue_sid);   /* 先删 MPD，成功后再删本地镜像 */
    } else {
        std::cerr << "Failed to delete song from MPD: "
                  << mpd_connection_get_error_message(mpd.conn) << std::endl;
    }
    mpd_unlock();
    return ok;
}

/*
 * 用 mpd 当前播放队列重建内部队列。
 *
 * 这是队列一致性的关键：mpd 是队列/播放状态的唯一真相，内部队列只是它的镜像。
 * 之前内部队列是纯内存态，只在 /api/queue/add|replace|del 时才和 mpd 同步，
 * 因此 aurmpd 一重启（或换一个客户端打开），GET /api/queue 就返回空，前端
 * 看不到队列、queue_sid 也对不上 mpd 的歌曲，用户表现为「失去记录、无法控制」。
 *
 * queue_sid 方案：直接使用 mpd 的 song id（mpd_song_get_id()）。这与
 * addSong() 里 mpd_run_add_id() 的返回值本来就是同一语义，所以不需要任何
 * id 映射；重启、多客户端、外部用 mpc 改动都能天然对上。
 *
 * 锁：调用方（mpd_poll）已持有 mpd_lock；mpd_lock 是递归锁，这里再拿一次
 * 是为了让 HTTP 线程也能安全调用，同时避免与 toJson() 的读并发。
 */
void Mpdqueue::syncFromMpd() {
    mpd_lock();
    if (mpd.conn == nullptr || mpd.conn_state != MPD_CONNECTED) {
        mpd_unlock();
        return;
    }

    if (!mpd_send_list_queue_meta(mpd.conn)) {
        std::cerr << "syncFromMpd: list queue failed: "
                  << mpd_connection_get_error_message(mpd.conn) << std::endl;
        mpd_connection_clear_error(mpd.conn);
        mpd_unlock();
        return;
    }

    std::vector<Song> rebuilt;
    struct mpd_song *song;
    while ((song = mpd_recv_song(mpd.conn)) != nullptr) {
        const char *uri = mpd_song_get_uri(song);
        const char *title = mpd_song_get_tag(song, MPD_TAG_TITLE, 0);
        const char *artist = mpd_song_get_tag(song, MPD_TAG_ARTIST, 0);
        const char *album = mpd_song_get_tag(song, MPD_TAG_ALBUM, 0);
        const char *track = mpd_song_get_tag(song, MPD_TAG_TRACK, 0);
        const char *date = mpd_song_get_tag(song, MPD_TAG_DATE, 0);
        int sid = mpd_song_get_id(song);
        unsigned int pos = mpd_song_get_pos(song);

        // 运行期增量添加过的条目内部已带有前端给的 subsonic id / coverArt 等
        // 字段，mpd 里没有；同 queue_sid 时保留原条目，只刷新 pos。
        std::optional<Song> existing = getSongBySId(sid);
        if (existing) {
            (*existing).setPos(pos);
            rebuilt.push_back(*existing);
        } else {
            std::string uri_str = uri ? uri : "";
            std::string s_id = uri_str;
            std::string s_title = title ? title : uri_str;
            std::string s_artist = artist ? artist : "unknown";
            std::string s_album = album ? album : "unknown";
            std::string s_url = uri_str;
            int s_dur = static_cast<int>(mpd_song_get_duration(song));
            /* mpd 对 URL 流没有标签 ⇒ 用入队时存盘的元数据补回（否则标题退化成代流 URL） */
            if (title == NULL || title[0] == '\0') {
                std::string mt, ma, mal; int md = 0;
                if (queueMetaLookup(uri_str, mt, ma, mal, md)) {
                    if (!mt.empty()) s_title = mt;
                    if (!ma.empty()) s_artist = ma;
                    if (!mal.empty()) s_album = mal;
                    if (md > 0) s_dur = md;
                }
            }
            Song s(s_id, s_artist, s_title, s_album, s_url);
            s.setQueueSId(sid);
            s.setPos(pos);
            s.setDuration(s_dur);
            s.setTrack(parseLeadingInt(track, 0));
            s.setYear(parseLeadingInt(date, 1900));
            rebuilt.push_back(s);
        }
        mpd_song_free(song);
    }

    if (mpd_connection_get_error(mpd.conn) != MPD_ERROR_SUCCESS ||
        !mpd_response_finish(mpd.conn)) {
        std::cerr << "syncFromMpd: recv queue failed: "
                  << mpd_connection_get_error_message(mpd.conn) << std::endl;
        mpd_connection_clear_error(mpd.conn);
        mpd_unlock();
        return; // 保畕旧队列，不用半成品覆盖
    }

    Queue::clear();
    for (auto &s : rebuilt)
        Queue::addSong(s);
    mpd_unlock();
}
