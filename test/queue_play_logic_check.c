/*
 * Local verification for src/queue_play_logic.h (2026-12-31).
 *   gcc -std=c99 -Wall -Wextra -o /tmp/qpl_check test/queue_play_logic_check.c && /tmp/qpl_check
 * Last line: QUEUE-PLAY-LOGIC passed=<N> failed=0
 */
#include <stdio.h>
#include <string.h>
#include "../src/queue_play_logic.h"

static int passed = 0;
static int failed = 0;

static void step(const char *name, int cond, const char *detail) {
    if (cond) { passed++; printf("ok %s\n", name); }
    else { failed++; printf("FAIL %s%s%s\n", name, detail ? ": " : "", detail ? detail : ""); }
}

/* Simulates MPD queue/Queue.cxx MoveRange() for a single entry: the moved
 * entry ends at final position 'to'. */
static void mpd_move(int *arr, int from, int to) {
    int v, i;
    if (from == to) return;
    v = arr[from];
    if (from < to) {
        for (i = from; i < to; i++) arr[i] = arr[i + 1];
    } else {
        for (i = from; i > to; i--) arr[i] = arr[i - 1];
    }
    arr[to] = v;
}

static void test_random(void) {
    int qlen, song_pos, cand, repeat;
    int all_ok = 1, pos_ok = 1, checked = 0;
    for (qlen = 2; qlen <= 10; qlen++) {
        for (repeat = 0; repeat <= 1; repeat++) {
            for (song_pos = 0; song_pos < qlen; song_pos++) {
                for (cand = 0; cand < qlen; cand++) {
                    int arr[16], i, target, want, adjust, sim_cur;
                    if (cand == song_pos) continue;
                    for (i = 0; i < qlen; i++) arr[i] = i; /* value = original position (song id) */
                    target = queue_random_move_target(cand, song_pos, qlen, repeat);
                    want = (song_pos + 1 < qlen) ? (song_pos + 1) : (repeat ? 0 : -1);
                    if (want < 0) {
                        if (target != -1) all_ok = 0;
                        continue;
                    }
                    if (target < 0) { all_ok = 0; continue; }
                    mpd_move(arr, cand, target);
                    adjust = queue_random_adjust_song_pos(cand, song_pos, qlen, repeat);
                    sim_cur = song_pos;
                    if (want != 0 && cand < song_pos) sim_cur = song_pos - 1;
                    if (adjust != sim_cur) pos_ok = 0;
                    if (arr[sim_cur] != song_pos) all_ok = 0; /* current song keeps playing */
                    if (want == 0) {
                        if (arr[0] != cand) all_ok = 0;
                    } else {
                        if (sim_cur + 1 >= qlen || arr[sim_cur + 1] != cand) all_ok = 0;
                    }
                    checked++;
                }
            }
        }
    }
    step("random-move-lands-at-current+1", all_ok && checked > 100, NULL);
    step("random-current-pos-adjust", pos_ok, NULL);
    step("random-last-entry-repeat-off-no-slot",
         queue_random_move_target(0, 4, 5, 0) == -1, NULL);
    step("random-last-entry-repeat-on-wraps-to-0",
         queue_random_move_target(2, 4, 5, 1) == 0 &&
         queue_random_adjust_song_pos(2, 4, 5, 1) == 4, NULL);
}

static void test_play_targets(void) {
    int ok = 1;
    if (queue_play_start_pos(-1) != 0) ok = 0;
    if (queue_play_start_pos(3) != 3) ok = 0;
    /* next: only while playing/paused; wrapping only with repeat */
    if (queue_next_target_pos(QPL_STATE_STOP, 0, 5, 1) != -1) ok = 0;
    if (queue_next_target_pos(QPL_STATE_PLAY, 0, 5, 0) != 1) ok = 0;
    if (queue_next_target_pos(QPL_STATE_PAUSE, 1, 5, 0) != 2) ok = 0;
    if (queue_next_target_pos(QPL_STATE_PLAY, 4, 5, 0) != -1) ok = 0;
    if (queue_next_target_pos(QPL_STATE_PLAY, 4, 5, 1) != 0) ok = 0;
    if (queue_next_target_pos(QPL_STATE_PLAY, 5, 5, 1) != -1) ok = 0;
    /* previous: previous entry, wrap with repeat, restart first otherwise */
    if (queue_prev_target_pos(QPL_STATE_STOP, 0, 5, 1) != -1) ok = 0;
    if (queue_prev_target_pos(QPL_STATE_PLAY, 2, 5, 0) != 1) ok = 0;
    if (queue_prev_target_pos(QPL_STATE_PLAY, 0, 5, 0) != 0) ok = 0;
    if (queue_prev_target_pos(QPL_STATE_PAUSE, 0, 5, 1) != 4) ok = 0;
    if (queue_prev_target_pos(QPL_STATE_PLAY, 0, 3, 0) != 0) ok = 0;
    step("play-next-prev-targets", ok, NULL);
}

static void test_swap_plan(void) {
    int ok = 1;
    /* old id == current id: must switch to the new local id first */
    if (queue_swap_plan_for(68, 68, QPL_STATE_PLAY) != QPL_SWAP_PLAY_NEW_FIRST) ok = 0;
    if (queue_swap_plan_for(68, 68, QPL_STATE_PAUSE) != QPL_SWAP_PLAY_NEW_FIRST) ok = 0;
    if (queue_swap_plan_for(68, 68, QPL_STATE_STOP) != QPL_SWAP_PLAY_NEW_FIRST) ok = 0;
    /* different id or no current song: plain delete old + move new */
    if (queue_swap_plan_for(68, 69, QPL_STATE_PLAY) != QPL_SWAP_PLAIN) ok = 0;
    if (queue_swap_plan_for(68, -1, QPL_STATE_STOP) != QPL_SWAP_PLAIN) ok = 0;
    if (queue_swap_plan_for(-1, 68, QPL_STATE_PLAY) != QPL_SWAP_PLAIN) ok = 0;
    step("swap-plan-never-deletes-current-directly", ok, NULL);
}

static void test_remote_url(void) {
    int ok = 1;
    if (!queue_url_is_remote("http://192.168.1.12:8600/api/proxy?u=x")) ok = 0;
    if (!queue_url_is_remote("https://kw.example/a.mp3")) ok = 0;
    if (!queue_url_is_remote("/api/proxy?u=x&h=y")) ok = 0;
    if (queue_url_is_remote("404aa9d3c8ded2fd.mp3")) ok = 0;
    if (queue_url_is_remote("")) ok = 0;
    if (queue_url_is_remote(NULL)) ok = 0;
    if (queue_url_is_remote("h")) ok = 0;
    if (queue_url_is_remote("httpx")) ok = 0;
    step("remote-url-detection", ok, NULL);
}

int main(void) {
    test_random();
    test_play_targets();
    test_swap_plan();
    test_remote_url();
    printf("QUEUE-PLAY-LOGIC passed=%d failed=%d\n", passed, failed);
    return failed > 0 ? 1 : 0;
}
