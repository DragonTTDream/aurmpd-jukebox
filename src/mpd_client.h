/* ympd
   (c) 2013-2014 Andrew Karpow <andy@ndyk.de>
   This project's homepage is: http://www.ympd.org
   
   This program is free software; you can redistribute it and/or modify
   it under the terms of the GNU General Public License as published by
   the Free Software Foundation; version 2 of the License.

   This program is distributed in the hope that it will be useful,
   but WITHOUT ANY WARRANTY; without even the implied warranty of
   MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
   GNU General Public License for more details.

   You should have received a copy of the GNU General Public License along
   with this program; if not, write to the Free Software Foundation, Inc.,
   Franklin Street, Fifth Floor, Boston, MA 02110-1301 USA.
*/
   
#ifndef __MPD_CLIENT_H__
#define __MPD_CLIENT_H__

#include "mongoose.h"
#ifndef __cplusplus
#include <stdbool.h>
#endif

/* 错误回包走有界写入（jb_error_json 定义在 mpd_client.c 顶部）：长度恒 <= MAX_SIZE */
#define RETURN_ERROR_AND_RECOVER(X) do { \
    int _mpd_err_len; \
    fprintf(stderr, "MPD X: %s\n", mpd_connection_get_error_message(mpd.conn)); \
    _mpd_err_len = jb_error_json(buffer, mpd_connection_get_error_message(mpd.conn)); \
    if (!mpd_connection_clear_error(mpd.conn)) \
        mpd.conn_state = MPD_FAILURE; \
    return _mpd_err_len; \
} while(0)


#define MAX_SIZE 1024 * 100
/* 2.0.0: 100 entries per browse page. 512 entries of Chinese-named tracks produced a
 * ~50-100KB JSON reply that was dropped by the old UDP wakeup path (UI stuck on
 * "loading this folder"); 100 entries stay well under MAX_SIZE and the frontend
 * asks for the next page with the wrap count as offset. */
#define MAX_ELEMENTS_PER_PAGE 100

#define GEN_ENUM(X) X,
#define GEN_STR(X) #X,
#define MPD_CMDS(X) \
    X(MPD_API_GET_QUEUE) \
    X(MPD_API_GET_BROWSE) \
    X(MPD_API_GET_MPDHOST) \
    X(MPD_API_ADD_TRACK) \
    X(MPD_API_ADD_PLAY_TRACK) \
    X(MPD_API_ADD_PLAYLIST) \
    X(MPD_API_PLAY_TRACK) \
    X(MPD_API_SAVE_QUEUE) \
    X(MPD_API_RM_TRACK) \
    X(MPD_API_RM_RANGE) \
    X(MPD_API_RM_ALL) \
    X(MPD_API_MOVE_TRACK) \
    X(MPD_API_SEARCH) \
    X(MPD_API_SEND_MESSAGE) \
    X(MPD_API_SET_VOLUME) \
    X(MPD_API_SET_PAUSE) \
    X(MPD_API_SET_PLAY) \
    X(MPD_API_SET_STOP) \
    X(MPD_API_SET_SEEK) \
    X(MPD_API_SET_NEXT) \
    X(MPD_API_SET_PREV) \
    X(MPD_API_SET_MPDHOST) \
    X(MPD_API_SET_MPDPASS) \
    X(MPD_API_UPDATE_DB) \
    X(MPD_API_UPDATE_URL) \
    X(MPD_API_GET_OUTPUTS) \
    X(MPD_API_TOGGLE_OUTPUT) \
    X(MPD_API_TOGGLE_RANDOM) \
    X(MPD_API_TOGGLE_CONSUME) \
    X(MPD_API_TOGGLE_SINGLE) \
    X(MPD_API_TOGGLE_CROSSFADE) \
    X(MPD_API_TOGGLE_REPEAT) \
    X(MPD_API_GET_PLAYLISTS) \
    X(MPD_API_GET_PLAYLIST_SONGS) \
    X(MPD_API_RM_PLAYLIST) \
    X(MPD_API_GET_AUTOSTART) \
    X(MPD_API_SET_AUTOSTART) \
    X(MPD_API_GET_AUDIO_DEVICES) \
    X(MPD_API_SET_AUDIO_DEVICE)

enum mpd_cmd_ids {
    MPD_CMDS(GEN_ENUM)
};

enum mpd_conn_states {
    MPD_DISCONNECTED,
    MPD_FAILURE,
    MPD_CONNECTED,
    MPD_RECONNECT,
    MPD_DISCONNECT
};

struct t_mpd {
    int port;
    char host[128];
    char *password;

    struct mpd_connection *conn;
    enum mpd_conn_states conn_state;

    /* Reponse Buffer */
    char buf[MAX_SIZE];
    size_t buf_size;

    int song_id;
    unsigned queue_version;
} ;
extern struct t_mpd mpd;

/* 2026-12-30: unified guard for the shared mpd connection.
 * When the mpd connection times out / drops, mpd.conn is set to NULL;
 * libmpdclient asserts connection != NULL (run.c:15) and aborts
 * (Windows Event 1000 / msvcrt 0x40000015). Check mpd_conn_ready()
 * before every mpd_run_* / mpd_send_* call. */

static inline int mpd_conn_ready(void) {
    return mpd.conn != NULL && mpd.conn_state == MPD_CONNECTED;
}

/* 2026-12-30: helpers shared with C++ units (queue snapshot / uri encode). */
#ifdef __cplusplus
extern "C" {
#endif
void mpd_uri_encode(const char *uri, char *out, size_t outlen);
int queue_write_restart_snapshot(void);
/* 2026-12-31 cache scheduler hooks (defined in http_server.cpp). */
void cache_poll_tick(int state, int song_pos, int queue_len, int repeat,
                     int single, int song_id, int shuffle);
bool cache_request_play_by_sid(unsigned int song_id);
bool cache_request_play_by_pos(unsigned int pos);
/* Reset the random-next draw state (bag + last choice), defined in http_server.cpp. */
void random_state_reset(void);
/* 2027-01-02: load the persisted cache file limit (settings key "cache-max-files")
 * into the runtime scheduler value. Defined in http_server.cpp, called once from
 * main() before any thread starts. */
void cache_limit_load_from_store(void);
/* 2027-01-02 MPD_API_UPDATE_URL: point queue entry `queue_sid` at a fresh remote
 * url, clear its stale marker and prefetch the new chain (all defined in
 * http_server.cpp). Returns 1 = swapped, 0 = no such queue_sid, -1 = bad url/sid,
 * -2 = mpd refused (entry is the playing song), -3 = mpd swap failed. */
int cache_update_url_by_sid(int queue_sid, const char *url);

/* 2027-01-02: library snapshot search, defined in library.cpp. It matches the
 * in-memory library snapshot (title / artist / album / file name, ASCII
 * case-insensitive containment) and fills `out` with up to max_hits entries,
 * returning how many it wrote. Empty term = no hits. The mpd-connection-free
 * half of MPD_API_SEARCH; mpd_search() merges the hits and de-duplicates by uri. */
#define LIB_SEARCH_URI_CAP 1024
#define LIB_SEARCH_TAG_CAP 256
struct lib_search_hit {
    char uri[LIB_SEARCH_URI_CAP];
    char title[LIB_SEARCH_TAG_CAP];
    char artist[LIB_SEARCH_TAG_CAP];
    char album[LIB_SEARCH_TAG_CAP];
    int duration;
};
int lib_search_snapshot(const char *term, struct lib_search_hit *out, int max_hits);
#ifdef __cplusplus
}
#endif

struct t_mpd_client_session {
    int song_id ;
    unsigned queue_version ;
};

struct thread_data {
    struct mg_mgr *mgr;
    unsigned long conn_id;  // Parent connection ID
    struct t_mpd_client_session mpd_cs;

};

/*
 * Coarse-grained recursive mutex protecting the single shared libmpdclient
 * connection (mpd.conn). It is touched by the mongoose event thread
 * (callback_mpd / http_server / library / mpdqueue) and by the 1 Hz poll
 * thread (mpd_poll), which is the root cause of the "already done processing
 * current command"/"disconnected" failures.
 *
 * mpd_lock_init() must be called once, before any thread starts.
 *
 * Wrapped in extern "C" because this header is also included from C++ units
 * that do not wrap it (e.g. http_server.hpp), which would otherwise give these
 * symbols C++ linkage and fail to link against the C definitions.
 */
#ifdef __cplusplus
extern "C" {
#endif
void mpd_lock_init(void);
void mpd_lock(void);
void mpd_unlock(void);
/* 队列同步入口：由 http_server.cpp 定义，mpd_poll() 在连接/重连成功以及
 * mpd queue_version 变化时调用，把 mpd 当前队列同步回内部队列。
 * 放在 extern "C" 块里，保证 C（mpd_client.c）与 C++ 两侧链接一致。 */
void queue_sync_from_mpd(void);
/* 2026-12-30：歌曲库刷新入口（http_server.cpp 定义）。GET /api/library 只回缓存快照并置
 * 「要刷新」标志，真正的全库 list_all_meta 放在 mpd 轮询线程做（不在 mongoose 事件线程持锁扫）。 */
void library_refresh_if_needed(void);
#ifdef __cplusplus
}
#endif

void mpd_poll(struct thread_data *p);
void callback_mpd(struct mg_connection *c,struct mg_ws_message *wm);
int mpd_close_handler(struct mg_connection *c);
int mpd_put_state(char *buffer, int *current_song_id, unsigned *queue_version);
int mpd_put_outputs(char *buffer, int putnames);
int mpd_put_current_song(char *buffer);
int mpd_put_queue(char *buffer, unsigned int offset);
int mpd_put_browse(char *buffer, char *path, unsigned int offset);
int mpd_put_playlists(char *buffer);
int mpd_put_playlist_songs(char *buffer, const char *name);
int mpd_search(char *buffer, char *searchstr);
void mpd_disconnect();
void mpd_clear_all();

#endif

