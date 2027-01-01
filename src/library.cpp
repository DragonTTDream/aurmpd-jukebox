#include "library.hpp"

#include <cerrno>
#include <climits>
#include <cstdlib>
#include <cstring>
#include <iostream>

using json = nlohmann::json;

/*
 * Parse an integer tag without ever throwing. Audio tags are user data: they
 * can be missing, empty, or non-numeric ("", "live", "-", ...), which used to
 * make std::stoi throw std::invalid_argument and terminate the process.
 * Parses the leading digits (so "1/12" -> 1) and falls back to `fallback`
 * when there are none. Keeps the previous field semantics.
 */
static int parseIntOr(const std::string& value, int fallback)
{
    const char *begin = value.c_str();
    char *end = nullptr;

    if (begin == nullptr || *begin == '\0')
        return fallback;

    errno = 0;
    long parsed = std::strtol(begin, &end, 10);
    if (end == begin || errno == ERANGE ||
        parsed < static_cast<long>(INT_MIN) || parsed > static_cast<long>(INT_MAX))
        return fallback;

    return static_cast<int>(parsed);
}

/*
 * 2.0.0: the cache dir is MPD's music_directory (so cached online tracks stay
 * playable). Its own files are 16 hex chars + ".mp3" directly in the cache root;
 * they are NOT the user's local music. Local music comes through the "local"
 * junction (see http_server.cpp). Skip cache-hash songs so the local library
 * view only lists the user's own music.
 */
static bool isCacheHashSongUri(const std::string& uri)
{
    if (uri.size() != 20) return false;
    if (uri.compare(16, 4, ".mp3") != 0) return false;
    for (size_t i = 0; i < 16; ++i) {
        char c = uri[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    }
    return true;
}

// 定义 Library 类来管理本地歌曲库
//清除历史记录
void Library::clear(){
    for(auto& album : m_albumQueue){
        album.clear();
    } 
    m_albumQueue.clear();
}
// 初始化函数
bool Library::getMpdDB() {
    if (!mpd_conn_ready()) return false;   /* 2026-12-30：conn 空时不调 mpd_send_* */
    // The shared mpd connection is also used by the poll thread and by the WS
    // command handler: serialise all libmpdclient access.
    mpd_lock();
    //clear();
    if (!mpd_send_list_all_meta(mpd.conn, nullptr)) {
        std::cerr << "Failed to send list all meta request: " << mpd_connection_get_error_message(mpd.conn) << std::endl;
        mpd_unlock();
        return false;
    }      
    struct mpd_entity* entity;
    while ((entity = mpd_recv_entity(mpd.conn)) != nullptr) {
        if (mpd_entity_get_type(entity) == MPD_ENTITY_TYPE_SONG) {
            const struct mpd_song* song = mpd_entity_get_song(entity);
            const char* title_cstr = mpd_song_get_tag(song, MPD_TAG_TITLE, 0);
            const char* track_cstr = mpd_song_get_tag(song, MPD_TAG_TRACK, 0);
            const char* artist_cstr = mpd_song_get_tag(song, MPD_TAG_ARTIST, 0);
            const char* album_cstr = mpd_song_get_tag(song, MPD_TAG_ALBUM, 0);
            const char* genre_cstr = mpd_song_get_tag(song, MPD_TAG_GENRE, 0);//音乐的风格类别
            unsigned duration = mpd_song_get_duration(song);
            const char* url_cstr = mpd_song_get_uri(song);
            if (url_cstr != nullptr && isCacheHashSongUri(std::string(url_cstr))) {
                mpd_entity_free(entity);
                continue;
            }
            const char* date_cstr = mpd_song_get_tag(song, MPD_TAG_DATE, 0);
            std::string title = title_cstr ? title_cstr : url_cstr;
            std::string track = track_cstr ? track_cstr : "0";
            std::string artist = artist_cstr ? artist_cstr : "unknown";
            std::string album = album_cstr ? album_cstr : "unknown";
            std::string genre = genre_cstr ? genre_cstr : "unknown";
            std::string url = url_cstr ? url_cstr : "unknown";
            std::string date = date_cstr ? date_cstr : "";
            int year = parseIntOr(date.substr(0, date.size() < 4 ? date.size() : 4), 1900);//取前4位，空/非数字回退 1900
            Song newSong(url,artist,title,album,url);
            newSong.setDuration(duration);
            newSong.setTrack(parseIntOr(track, 0));//空/非数字回退 0
            newSong.setYear(year);
            if(!findAlbum(album)){//找不到专辑，新增专辑
                Album newAlbum(album,artist,album,year);
                addAlbum(newAlbum);
            }
            addSong(album,newSong);
        }
        mpd_entity_free(entity);
    }
    // 同 mpdqueue.cpp makeupPos：响应必须读完收尾，否则共享连接的协议流会错位
    if (mpd_connection_get_error(mpd.conn) != MPD_ERROR_SUCCESS ||
        !mpd_response_finish(mpd.conn)) {
        std::cerr << "getMpdDB: recv all failed: " << mpd_connection_get_error_message(mpd.conn) << std::endl;
        mpd_connection_clear_error(mpd.conn);
        mpd_unlock();
        return false;
    }
    mpd_unlock();
    return true;
}

//是否存在某专辑
bool Library::findAlbum(std::string id){
    for (const auto& album : m_albumQueue) {       
        if (album.getId() == id) {
            return true;
        }
    }
    return false;
}
//新增加专辑
bool Library::addAlbum(Album &myalbum){
    /*
    for (const auto& album : m_albumQueue) {
        if (album.getId() == myalbum.getId()) {
            return false;//专辑已经存在
        }
    }
    */
    m_albumQueue.push_back(myalbum);
    return true;
}
//某专辑新增歌曲
bool Library::addSong(std::string id,const Song &song){
    for (auto& album : m_albumQueue) {
        if (album.getId() == id) {
            album.addSong(song);
            return true;
        }
    }
    return false;
}

//所有专辑转json（不包括song）
std::string Library::allAlbumToJson() const{
    json j;
    if(m_albumQueue.size()){
        for (auto& album : m_albumQueue){
            j.push_back(json::parse(album.albumToJson()));
        }
        return j.dump();
    }
    return std::string("[]");//return empty not return null
}

//某专辑的song转json
std::string  Library::AlbumToJson(std::string id) const{
    for (auto& album : m_albumQueue) {
        if (album.getId() == id) {
            return album.toJson();
        }
    }
    return std::string("[]");//return empty not return null
}
// 迭代器相关方法实现
Library::iterator Library::begin() {
    return m_albumQueue.begin();
}

Library::iterator Library::end() {
    return m_albumQueue.end();
}

Library::const_iterator Library::begin() const {
    return m_albumQueue.begin();
}

Library::const_iterator Library::end() const {
    return m_albumQueue.end();
}

/* ---------------- 2027-01-02: library snapshot search (server-side half) -------
 * The snapshot is what library_refresh_if_needed() last loaded into LQ (mpd
 * list_all_meta). Reading it never touches the mpd connection, so it also finds
 * files the mpd any-tag search cannot see: a file without tags has no TITLE/ARTIST/
 * ALBUM field for mpd's search to match, while the snapshot has its file name.
 * Matching rule: case-insensitive (ASCII) containment of the term in title, artist,
 * album, or the file name (basename of the uri). Non-ASCII bytes compare as-is, so
 * a UTF-8 substring matches exactly. An empty term matches nothing.
 * Locking: LQ is written under mpd_lock, so it is read under mpd_lock too (recursive,
 * the search command handler already holds it).
 */

/* Read-only flat view of every song the snapshot holds (album order). */
std::vector<Song> Library::getSongs() const {
    std::vector<Song> out;
    for (std::vector<Album>::const_iterator it = m_albumQueue.begin(); it != m_albumQueue.end(); ++it) {
        const Queue &q = static_cast<const Queue &>(*it);
        for (Queue::const_iterator s = q.begin(); s != q.end(); ++s)
            out.push_back(*s);
    }
    return out;
}

static char asciiLowerChar(char c) {
    return (c >= 'A' && c <= 'Z') ? (char) (c - 'A' + 'a') : c;
}

/* ASCII-case-insensitive containment; byte-wise, so multi-byte UTF-8 stays intact. */
static int containsCiAscii(const char *hay, const char *needle) {
    if (hay == nullptr || needle == nullptr || needle[0] == '\0') return 0;
    for (const char *p = hay; *p != '\0'; ++p) {
        const char *h = p, *n = needle;
        while (*n != '\0' && *h != '\0' && asciiLowerChar(*h) == asciiLowerChar(*n)) { h++; n++; }
        if (*n == '\0') return 1;
    }
    return 0;
}

static std::string baseNameOf(const std::string &uri) {
    size_t pos = uri.find_last_of("/\\");
    return (pos == std::string::npos) ? uri : uri.substr(pos + 1);
}

static void copyCut(char *dst, size_t cap, const std::string &src) {
    if (cap == 0) return;
    size_t n = src.size();
    if (n > cap - 1) n = cap - 1;
    memcpy(dst, src.data(), n);
    dst[n] = '\0';
}

/* C entry point for the search branch in src/mpd_client.c (declared in mpd_client.h).
 * Returns the number of hits written into out (<= max_hits). */
extern "C" int lib_search_snapshot(const char *term, struct lib_search_hit *out, int max_hits) {
    if (term == nullptr || out == nullptr || max_hits <= 0) return 0;
    if (term[0] == '\0') return 0;                       /* 空词不搜 */

    std::vector<Song> all;
    mpd_lock();                                          /* same lock the writer uses */
    all = LQ.getSongs();
    mpd_unlock();

    int n = 0;
    for (size_t i = 0; i < all.size() && n < max_hits; ++i) {
        std::string uri = all[i].getURL();
        if (uri.empty()) continue;
        std::string title = all[i].getTitle();
        std::string artist = all[i].getArtist();
        std::string album = all[i].getAlbum();
        std::string fname = baseNameOf(uri);
        /* getMpdDB() stores the uri as the title when the file has no TITLE tag;
         * the search shape shows the file name there, like mpd_get_title() does. */
        if (title.empty() || title == uri) title = fname;
        if (!containsCiAscii(title.c_str(), term) &&
            !containsCiAscii(artist.c_str(), term) &&
            !containsCiAscii(album.c_str(), term) &&
            !containsCiAscii(fname.c_str(), term))
            continue;
        copyCut(out[n].uri, sizeof out[n].uri, uri);
        copyCut(out[n].title, sizeof out[n].title, title);
        copyCut(out[n].artist, sizeof out[n].artist, artist);
        copyCut(out[n].album, sizeof out[n].album, album);
        out[n].duration = all[i].getDuration();
        n++;
    }
    return n;
}
