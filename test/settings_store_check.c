/*
 * Local verification for src/settings_store.c (2026-12-31, port setting).
 *   gcc -std=c99 -Wall -Wextra -o /tmp/ss_check test/settings_store_check.c src/settings_store.c && /tmp/ss_check
 * Last line: SETTINGS-STORE passed=<N> failed=<M>
 * Files live in a private /tmp/sschk-<pid> directory; nothing outside it is touched.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "../src/settings_store.h"

static int passed = 0;
static int failed = 0;
static char g_dir[256];

static void step(const char *name, int cond, const char *detail) {
    if (cond) { passed++; printf("ok %s\n", name); }
    else { failed++; printf("FAIL %s%s%s\n", name, detail ? ": " : "", detail ? detail : ""); }
}

static void path_in(char *out, size_t outlen, const char *name) {
    snprintf(out, outlen, "%s/%s", g_dir, name);
}

/* Whole file into buf; returns byte count, -1 when the file cannot be read. */
static long slurp(const char *path, char *buf, size_t cap) {
    FILE *f = fopen(path, "rb");
    size_t n;
    if (f == NULL) return -1;
    n = fread(buf, 1, cap - 1, f);
    buf[n] = '\0';
    fclose(f);
    return (long) n;
}

static int file_exists(const char *path) {
    FILE *f = fopen(path, "rb");
    if (f == NULL) return 0;
    fclose(f);
    return 1;
}

static void write_raw(const char *path, const char *text) {
    FILE *f = fopen(path, "wb");
    if (f == NULL) return;
    fwrite(text, 1, strlen(text), f);
    fclose(f);
}

static void t_valid(void) {
    step("valid-1024", settings_port_valid(1024) == 1, NULL);
    step("valid-65535", settings_port_valid(65535) == 1, NULL);
    step("valid-8600", settings_port_valid(8600) == 1, NULL);
    step("invalid-1023", settings_port_valid(1023) == 0, NULL);
    step("invalid-65536", settings_port_valid(65536) == 0, NULL);
    step("invalid-6600", settings_port_valid(6600) == 0, NULL);
    step("invalid-0", settings_port_valid(0) == 0, NULL);
    step("invalid-negative", settings_port_valid(-5) == 0, NULL);
}

static void t_missing_file(void) {
    char p[512];
    char err[128];
    int port;
    path_in(p, sizeof p, "no-such-file.json");
    remove(p);
    err[0] = 'X'; err[1] = '\0';
    port = settings_read_port(p, 8600, err, sizeof err);
    step("missing-file-returns-fallback", port == 8600, NULL);
    step("missing-file-not-an-error", err[0] == '\0', err);
    (void) file_exists(p);
}

static void t_roundtrip(void) {
    char p[512];
    char buf[2048];
    char err[128];
    long n;
    int port;

    path_in(p, sizeof p, "port.json");
    err[0] = '\0';
    step("write-8600-returns-0", settings_write_port(p, 8600) == 0, NULL);
    port = settings_read_port(p, 1, err, sizeof err);
    n = slurp(p, buf, sizeof buf);
    step("read-back-8600", port == 8600, NULL);
    step("read-back-no-error", err[0] == '\0', err);
    step("file-contains-port-8600",
         strstr(buf, "\"port\":8600") != NULL && n > 0, buf);
    step("file-is-version-plus-port",
         strstr(buf, "{\"version\":1,") == buf && n == (long) strlen("{\"version\":1,\"port\":8600}"),
         buf);
    /* 7. byte count after read equals the written size, no temp leftovers */
    step("write-bytes-equal-read-bytes",
         n == (long) strlen("{\"version\":1,\"port\":8600}"), NULL);
    step("target-file-still-there", file_exists(p) == 1, NULL);
    {
        char tmp[560];
        snprintf(tmp, sizeof tmp, "%s.tmp", p);
        step("no-tmp-file-left-next-to-target", file_exists(tmp) == 0, tmp);
    }

    step("write-1024-returns-0", settings_write_port(p, 1024) == 0, NULL);
    step("read-back-1024", settings_read_port(p, 1, err, sizeof err) == 1024, NULL);
    step("write-65535-returns-0", settings_write_port(p, 65535) == 0, NULL);
    step("read-back-65535", settings_read_port(p, 1, err, sizeof err) == 65535, NULL);
}

static void t_reject_write(void) {
    char p[512];
    char before[2048], after[2048];
    long nb, na;
    int i;
    int bad[5];
    int rc[5];

    path_in(p, sizeof p, "keep.json");
    settings_write_port(p, 8600);
    nb = slurp(p, before, sizeof before);
    bad[0] = 1023; bad[1] = 65536; bad[2] = 6600; bad[3] = 0; bad[4] = -5;
    for (i = 0; i < 5; i++) rc[i] = settings_write_port(p, bad[i]);
    na = slurp(p, after, sizeof after);
    step("reject-1023", rc[0] == -1, NULL);
    step("reject-65536", rc[1] == -1, NULL);
    step("reject-6600", rc[2] == -1, NULL);
    step("reject-0", rc[3] == -1, NULL);
    step("reject-negative", rc[4] == -1, NULL);
    step("rejected-writes-leave-file-untouched",
         nb > 0 && na == nb && strcmp(before, after) == 0 && strstr(after, "\"port\":8600") != NULL,
         after);
    {
        char tmp[560];
        snprintf(tmp, sizeof tmp, "%s.tmp", p);
        step("no-tmp-file-after-rejected-writes", file_exists(tmp) == 0, tmp);
    }
    step("write-null-path-is-arg-error", settings_write_port(NULL, 8600) == -1, NULL);
}

static void t_bad_content(void) {
    char p[512];
    char err[128];

    path_in(p, sizeof p, "bad.json");
    write_raw(p, "{\"version\":1,\"port\":abc}");
    err[0] = '\0';
    step("non-numeric-port-falls-back",
         settings_read_port(p, 8600, err, sizeof err) == 8600, NULL);
    step("non-numeric-port-explains-itself", err[0] != '\0', err);

    write_raw(p, "");
    err[0] = '\0';
    step("empty-file-falls-back",
         settings_read_port(p, 8600, err, sizeof err) == 8600, NULL);
    step("empty-file-explains-itself", err[0] != '\0', err);

    write_raw(p, "{\"version\":1,\"port\":");
    err[0] = '\0';
    step("truncated-file-falls-back",
         settings_read_port(p, 8600, err, sizeof err) == 8600, NULL);
    step("truncated-file-explains-itself", err[0] != '\0', err);

    write_raw(p, "not json at all");
    step("garbage-file-falls-back",
         settings_read_port(p, 8600, err, sizeof err) == 8600, NULL);
    step("garbage-file-explains-itself", err[0] != '\0', err);

    write_raw(p, "{\"version\":1}");
    step("no-port-field-falls-back",
         settings_read_port(p, 8600, err, sizeof err) == 8600, NULL);

    write_raw(p, "{\"version\":1,\"port\":6600}");
    step("saved-6600-falls-back",
         settings_read_port(p, 8600, err, sizeof err) == 8600, NULL);
    step("saved-6600-explains-itself", err[0] != '\0', err);

    write_raw(p, "{\"version\":1,\"port\":1023}");
    step("saved-1023-falls-back",
         settings_read_port(p, 8600, err, sizeof err) == 8600, NULL);

    /* other fields are skipped, spaces around our field are accepted */
    write_raw(p, "{ \"theme\" : {\"a\": [1,2,{\"b\":\"}\"}] } , \"port\" : 9000 , \"version\" : 1 }");
    step("spaces-and-nested-fields-tolerated",
         settings_read_port(p, 8600, err, sizeof err) == 9000, err);
    write_raw(p, "{\"port\":9000,\"version\":1}");
    step("port-field-first-accepted",
         settings_read_port(p, 8600, err, sizeof err) == 9000, err);
    step("null-path-returns-fallback",
         settings_read_port(NULL, 8600, err, sizeof err) == 8600, NULL);
}

static void t_effective(void) {
    step("effective-cmdline-wins",
         settings_effective_port(18600, 8600, 8600) == 18600, NULL);
    step("effective-file-then-default",
         settings_effective_port(0, 9000, 8600) == 9000, NULL);
    step("effective-default",
         settings_effective_port(0, 0, 8600) == 8600, NULL);
}

int main(void) {
    snprintf(g_dir, sizeof g_dir, "/tmp/sschk-%lu", (unsigned long) getpid());
    if (mkdir(g_dir, 0755) != 0 && mkdir(g_dir, 0755) != 0) {
        printf("cannot create %s\n", g_dir);
        printf("SETTINGS-STORE passed=0 failed=1\n");
        return 1;
    }

    t_valid();
    t_missing_file();
    t_roundtrip();
    t_reject_write();
    t_bad_content();
    t_effective();

    printf("SETTINGS-STORE passed=%d failed=%d\n", passed, failed);
    return failed > 0 ? 1 : 0;
}
