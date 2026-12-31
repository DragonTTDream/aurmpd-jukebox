/*
 * Pure queue/playback planning helpers (2026-12-31).
 *
 * Shared by src/mpd_client.c (C) and src/http_server.cpp (C++). No mpd calls
 * and no global state here, so the rules below can be unit-tested directly.
 * Comments stay ASCII-only (mingw).
 *
 * MPD semantics verified against MPD v0.23.15 sources:
 *   - queue/Queue.cxx MoveRange(): a single-song move ends at final position TO
 *     (the range is removed first, then inserted at TO).
 *   - queue/PlaylistControl.cxx PlayPosition(-1): when not playing it picks the
 *     current song (current >= 0) else position 0.
 *   - queue/PlaylistControl.cxx PlayNext(): next = current + 1, wrap to 0 only
 *     with repeat; single is ignored for user-requested next.
 *   - queue/PlaylistControl.cxx PlayPrevious(): current - 1, wrap to last with
 *     repeat, otherwise restart current at position 0.
 *   - queue/PlaylistEdit.cxx DeleteInternal(): deleting the current playing song
 *     immediately starts the next song (this is the "song skips" trap).
 */
#ifndef QUEUE_PLAY_LOGIC_H
#define QUEUE_PLAY_LOGIC_H

#include <string.h>

/* libmpdclient enum mpd_state values (kept local so C tests do not need mpd). */
#define QPL_STATE_UNKNOWN 0
#define QPL_STATE_STOP    1
#define QPL_STATE_PLAY    2
#define QPL_STATE_PAUSE   3

/*
 * Target TO argument for moving a randomly drawn next song so that, after the
 * move, it sits at queue position (current + 1). Returns -1 when there is no
 * slot (last entry with repeat off) or inputs are invalid.
 *
 * If cand_pos < song_pos the current entry shifts to song_pos-1, so the drawn
 * entry must end at song_pos to be "current + 1" after the move.
 */
static inline int queue_random_move_target(int cand_pos, int song_pos, int qlen, int repeat)
{
    int slot;
    if (cand_pos < 0 || song_pos < 0 || qlen <= 0) return -1;
    if (cand_pos >= qlen || song_pos >= qlen) return -1;
    if (cand_pos == song_pos) return -1;
    if (song_pos + 1 < qlen) {
        slot = song_pos + 1;
    } else if (repeat) {
        slot = 0;
    } else {
        return -1;
    }
    if (slot == 0) return 0;                    /* wrap to queue head */
    if (cand_pos < song_pos) return song_pos;   /* current shifts, cand ends at current+1 */
    return slot;                                /* cand ends at song_pos+1 */
}

/* Current song position after the random move (song_pos is the pre-move pos). */
static inline int queue_random_adjust_song_pos(int cand_pos, int song_pos, int qlen, int repeat)
{
    int target = queue_random_move_target(cand_pos, song_pos, qlen, repeat);
    if (target < 0) return song_pos;
    if (song_pos + 1 >= qlen && repeat) return song_pos; /* wrap: current unchanged */
    if (cand_pos < song_pos) return song_pos - 1;
    return song_pos;
}

/* Target position for MPD_API_SET_PLAY when mpd reports no current song id
 * (current = -1): mpd_run_play() would start position 0. */
static inline int queue_play_start_pos(int song_pos)
{
    return (song_pos >= 0) ? song_pos : 0;
}

/* Target position for MPD_API_SET_NEXT while playing/paused.
 * -1 means "let mpd_run_next() handle it" (stops at end / not playing). */
static inline int queue_next_target_pos(int state, int song_pos, int qlen, int repeat)
{
    if (state != QPL_STATE_PLAY && state != QPL_STATE_PAUSE) return -1;
    if (song_pos < 0 || qlen <= 0 || song_pos >= qlen) return -1;
    if (song_pos + 1 < qlen) return song_pos + 1;
    if (repeat) return 0;
    return -1;
}

/* Target position for MPD_API_SET_PREV while playing/paused.
 * -1 means "let mpd_run_previous() handle it" (not playing). */
static inline int queue_prev_target_pos(int state, int song_pos, int qlen, int repeat)
{
    if (state != QPL_STATE_PLAY && state != QPL_STATE_PAUSE) return -1;
    if (song_pos < 0 || qlen <= 0 || song_pos >= qlen) return -1;
    if (song_pos > 0) return song_pos - 1;
    if (repeat) return qlen - 1;
    return song_pos; /* mpd restarts the first song */
}

/* How to replace a queue entry (old remote id -> new local id) safely.
 *   QPL_SWAP_PLAIN           : old id is not the current song: delete old, move new.
 *   QPL_SWAP_PLAY_NEW_FIRST  : old id IS the current song: play the new local id
 *                              first (same song), then delete old, then move new.
 *                              Deleting the current id directly would make mpd
 *                              jump to the next queue entry (sub-second skips).
 */
#define QPL_SWAP_PLAIN          0
#define QPL_SWAP_PLAY_NEW_FIRST 2

static inline int queue_swap_plan_for(int old_id, int current_id, int current_state)
{
    (void) current_state;
    if (old_id < 0 || current_id < 0) return QPL_SWAP_PLAIN;
    if (old_id == current_id) return QPL_SWAP_PLAY_NEW_FIRST;
    return QPL_SWAP_PLAIN;
}

/* True when the queue entry still points at a remote (http(s) or same-origin
 * /api/proxy) URL that must be cached to a local file before mpd plays it. */
static inline int queue_url_is_remote(const char *url)
{
    if (url == NULL || url[0] == '\0') return 0;
    if (url[0] == '/') return 1; /* /api/proxy or /api/stream: not a cache basename */
    if (strncmp(url, "http://", 7) == 0) return 1;
    if (strncmp(url, "https://", 8) == 0) return 1;
    return 0;
}

#endif /* QUEUE_PLAY_LOGIC_H */
