/*
 * aurmpd settings store (2026-12-31, port setting) — implementation.
 *
 * Hand-written micro JSON reader/writer: the settings document has ONE field
 * we care about, the integer "port". Spaces around the field are accepted,
 * other fields are skipped. The writer emits a fixed shape
 *     {"version":1,"port":8600}
 * and replaces the target atomically (write "<path>.tmp", flush, rename /
 * MoveFileExA over the target) exactly like writeTextFileAtomic() in
 * src/http_server.cpp does for .mpd/aurmpd-favorites.json.
 *
 * No system(), no mongoose, no third-party JSON, every fopen() result is
 * checked, every copy is length-bounded.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>

#include "settings_store.h"

#ifdef _WIN32
#include <windows.h>
#include <direct.h>
#define SS_MKDIR(p) _mkdir(p)
#else
#include <sys/stat.h>
#define SS_MKDIR(p) mkdir((p), 0755)
#endif

/* The settings document is a handful of bytes by design; anything bigger is
 * treated as junk and falls back. */
#define SS_MAX_FILE_BYTES 4096
#define SS_KEY_CAP 32
#define SS_DIR_CAP 512

int settings_port_valid(int port) {
    if (port < SETTINGS_PORT_MIN) return 0;
    if (port > SETTINGS_PORT_MAX) return 0;
    if (port == SETTINGS_PORT_MPD) return 0;   /* mpd listens on 6600 */
    return 1;
}

/* 2027-01-02: validity rule of the cache file limit key. */
int settings_cache_max_valid(int value) {
    if (value < SETTINGS_CACHE_MIN) return 0;
    if (value > SETTINGS_CACHE_MAX) return 0;
    return 1;
}

int settings_effective_port(int cmdline_port, int saved_port, int default_port) {
    if (cmdline_port > 0) return cmdline_port;
    if (saved_port > 0) return saved_port;
    return default_port;
}

static void set_err(char *errbuf, size_t errlen, const char *msg) {
    if (errbuf == NULL || errlen == 0) return;
    errbuf[0] = '\0';
    if (msg == NULL) return;
    strncpy(errbuf, msg, errlen - 1);
    errbuf[errlen - 1] = '\0';
}

static void skip_ws(const char *s, size_t n, size_t *i) {
    while (*i < n && isspace((unsigned char) s[*i]) != 0) (*i)++;
}

/* Read a double-quoted key at *i into key, trimming spaces inside the quotes. */
static int read_key(const char *s, size_t n, size_t *i, char *key, size_t klen) {
    size_t start, end, len;
    skip_ws(s, n, i);
    if (*i >= n || s[*i] != '"') return 0;
    (*i)++;
    start = *i;
    while (*i < n && s[*i] != '"') {
        if (s[*i] == '\\') {
            *i += 2;
            continue;
        }
        (*i)++;
    }
    if (*i >= n) return 0;                 /* unterminated key */
    end = *i;
    (*i)++;
    while (start < end && isspace((unsigned char) s[start]) != 0) start++;
    while (end > start && isspace((unsigned char) s[end - 1]) != 0) end--;
    len = end - start;
    if (len == 0 || len >= klen) return 0;
    memcpy(key, s + start, len);           /* len < klen: bounded */
    key[len] = '\0';
    return 1;
}

/* Skip one JSON value (object / array / string / bare token) at *i. */
static int skip_value(const char *s, size_t n, size_t *i) {
    size_t depth = 0;
    skip_ws(s, n, i);
    if (*i >= n) return 0;

    if (s[*i] == '{' || s[*i] == '[') {
        char close = (s[*i] == '{') ? '}' : ']';
        int in_str = 0;
        for (; *i < n; (*i)++) {
            char c = s[*i];
            if (in_str != 0) {
                if (c == '\\') { (*i)++; continue; }
                if (c == '"') in_str = 0;
                continue;
            }
            if (c == '"') { in_str = 1; continue; }
            if (c == '{' || c == '[') {
                depth++;
            } else if (c == '}' || c == ']') {
                depth--;
                if (depth == 0) {
                    if (c != close) return 0;
                    (*i)++;
                    return 1;
                }
            }
        }
        return 0;                          /* unbalanced */
    }

    if (s[*i] == '"') {
        (*i)++;
        while (*i < n) {
            char c = s[*i];
            if (c == '\\') { *i += 2; continue; }
            if (c == '"') { (*i)++; return 1; }
            (*i)++;
        }
        return 0;                          /* unterminated string */
    }

    while (*i < n && s[*i] != ',' && s[*i] != '}' && s[*i] != ']' &&
           isspace((unsigned char) s[*i]) == 0) (*i)++;
    return 1;
}

/* Read an integer value at *i; *i moves to its terminator. */
static int read_int_value(const char *s, size_t n, size_t *i, long long *out, const char **why) {
    size_t p = *i;
    long long v = 0;
    int neg = 0, digits = 0;
    if (p < n && (s[p] == '-' || s[p] == '+')) {
        if (s[p] == '-') neg = 1;
        p++;
    }
    while (p < n && s[p] >= '0' && s[p] <= '9') {
        int d = (int) (s[p] - '0');
        /* Check before multiplying: long is 32-bit on Windows (LLP64), so the
         * old `v > 4294967295L` guard was always false and huge values wrapped. */
        if (v > (4294967295LL - d) / 10) { *why = "port value is too large"; return 0; }
        v = v * 10 + d;
        digits++;
        p++;
    }
    if (digits == 0) { *why = "port is not a number"; return 0; }
    while (p < n && isspace((unsigned char) s[p]) != 0) p++;
    if (p < n && s[p] != ',' && s[p] != '}') { *why = "port is not a number"; return 0; }
    *out = (neg != 0) ? -v : v;
    *i = p;
    return 1;
}

/* Find the integer "port" field in a JSON object; 0 = no value, *why says why. */
static int parse_port_field(const char *s, size_t n, int *port_out, const char **why) {
    size_t i = 0;
    *why = NULL;
    skip_ws(s, n, &i);
    if (i >= n) { *why = "settings file is empty"; return 0; }
    if (s[i] != '{') { *why = "settings file is not a JSON object"; return 0; }
    i++;
    for (;;) {
        char key[SS_KEY_CAP];
        skip_ws(s, n, &i);
        if (i >= n) { *why = "settings file is truncated"; return 0; }
        if (s[i] == '}') { *why = "settings file has no port field"; return 0; }
        if (s[i] == ',') { i++; continue; }
        if (read_key(s, n, &i, key, sizeof key) == 0) { *why = "settings file has a bad key"; return 0; }
        skip_ws(s, n, &i);
        if (i >= n || s[i] != ':') { *why = "settings file is missing a colon"; return 0; }
        i++;
        skip_ws(s, n, &i);
        if (strcmp(key, "port") == 0) {
            long long v = 0;
            if (read_int_value(s, n, &i, &v, why) == 0) return 0;
            *port_out = (int) v;
            return 1;
        }
        if (skip_value(s, n, &i) == 0) { *why = "settings file is truncated"; return 0; }
    }
}

int settings_read_port(const char *path, int fallback, char *errbuf, size_t errlen) {
    FILE *f;
    char buf[SS_MAX_FILE_BYTES + 1];
    size_t got;
    int port = 0;
    const char *why = NULL;

    if (errbuf != NULL && errlen > 0) errbuf[0] = '\0';
    if (path == NULL) {
        set_err(errbuf, errlen, "no settings path");
        return fallback;
    }

    f = fopen(path, "rb");
    if (f == NULL) return fallback;        /* no file yet: not an error */

    got = fread(buf, 1, (size_t) SS_MAX_FILE_BYTES, f);
    fclose(f);
    if (got == 0) {
        set_err(errbuf, errlen, "settings file is empty");
        return fallback;
    }
    buf[got] = '\0';

    if (parse_port_field(buf, got, &port, &why) == 0) {
        set_err(errbuf, errlen, (why != NULL) ? why : "cannot parse settings file");
        return fallback;
    }
    if (settings_port_valid(port) == 0) {
        set_err(errbuf, errlen, "saved port is out of range");
        return fallback;
    }
    return port;
}

/* Read an integer value at *i for the generic field parser (same rules as
 * read_int_value, with key-neutral messages). 2027-01-02, cache-max-files. */
static int read_int_generic(const char *s, size_t n, size_t *i, long long *out, const char **why) {
    size_t p = *i;
    long long v = 0;
    int neg = 0, digits = 0;
    if (p < n && (s[p] == '-' || s[p] == '+')) {
        if (s[p] == '-') neg = 1;
        p++;
    }
    while (p < n && s[p] >= '0' && s[p] <= '9') {
        int d = (int) (s[p] - '0');
        if (v > (4294967295LL - d) / 10) { *why = "value is too large"; return 0; }
        v = v * 10 + d;
        digits++;
        p++;
    }
    if (digits == 0) { *why = "value is not a number"; return 0; }
    while (p < n && isspace((unsigned char) s[p]) != 0) p++;
    if (p < n && s[p] != ',' && s[p] != '}') { *why = "value is not a number"; return 0; }
    *out = (neg != 0) ? -v : v;
    *i = p;
    return 1;
}

/* Find one integer key in a JSON object. 1 = found (*value set), 0 = not found
 * or the document is unusable (*why explains). Same walker as parse_port_field,
 * only the key is a parameter. */
static int parse_int_field(const char *s, size_t n, const char *key, long long *value, const char **why) {
    size_t i = 0;
    *why = NULL;
    skip_ws(s, n, &i);
    if (i >= n) { *why = "settings file is empty"; return 0; }
    if (s[i] != '{') { *why = "settings file is not a JSON object"; return 0; }
    i++;
    for (;;) {
        char kbuf[SS_KEY_CAP];
        skip_ws(s, n, &i);
        if (i >= n) { *why = "settings file is truncated"; return 0; }
        if (s[i] == '}') { *why = NULL; return 0; }             /* key absent: not an error */
        if (s[i] == ',') { i++; continue; }
        if (read_key(s, n, &i, kbuf, sizeof kbuf) == 0) { *why = "settings file has a bad key"; return 0; }
        skip_ws(s, n, &i);
        if (i >= n || s[i] != ':') { *why = "settings file is missing a colon"; return 0; }
        i++;
        skip_ws(s, n, &i);
        if (strcmp(kbuf, key) == 0) {
            if (read_int_generic(s, n, &i, value, why) == 0) return 0;
            return 1;
        }
        if (skip_value(s, n, &i) == 0) { *why = "settings file is truncated"; return 0; }
    }
}

/* Read the whole document once; returns the byte count (0 = nothing usable). */
static size_t read_document(const char *path, char *buf, size_t cap, const char **why,
                            int *missing) {
    FILE *f;
    size_t got;

    *missing = 0;
    *why = NULL;
    f = fopen(path, "rb");
    if (f == NULL) {
        *missing = 1;                                        /* no file yet: not an error */
        return 0;
    }
    got = fread(buf, 1, cap - 1, f);
    fclose(f);
    buf[got] = '\0';
    if (got == 0) {
        *why = "settings file is empty";
        return 0;
    }
    return got;
}

int settings_read_cache_max(const char *path, int fallback, char *errbuf, size_t errlen) {
    char buf[SS_MAX_FILE_BYTES + 1];
    const char *why = NULL;
    long long v = 0;
    int missing = 0;
    size_t got;

    if (errbuf != NULL && errlen > 0) errbuf[0] = '\0';
    if (path == NULL) {
        set_err(errbuf, errlen, "no settings path");
        return fallback;
    }
    got = read_document(path, buf, sizeof buf, &why, &missing);
    if (missing) return fallback;                            /* no file yet: not an error */
    if (got == 0) {
        set_err(errbuf, errlen, (why != NULL) ? why : "cannot read settings file");
        return fallback;
    }
    if (parse_int_field(buf, got, SETTINGS_CACHE_KEY, &v, &why) == 0) {
        set_err(errbuf, errlen, (why != NULL) ? why : "cannot parse settings file");
        return fallback;
    }
    if (settings_cache_max_valid((int) v) == 0) {
        set_err(errbuf, errlen, "saved cache-max-files is out of range");
        return fallback;
    }
    return (int) v;
}

/* Best effort: create the directory part of `path` (single level, same
 * fallback the rest of the repo uses for .mpd). */
static void ensure_parent_dir(const char *path) {
    const char *sep = NULL;
    const char *p;
    size_t len;
    char dir[SS_DIR_CAP + 1];

    for (p = path; *p != '\0'; p++)
        if (*p == '/' || *p == '\\') sep = p;
    if (sep == NULL) return;               /* no directory part */
    len = (size_t) (sep - path);
    if (len == 0 || len > SS_DIR_CAP) return;
    memcpy(dir, path, len);                /* len <= SS_DIR_CAP: bounded */
    dir[len] = '\0';
    SS_MKDIR(dir);
}

/* Emit the document and replace `path` atomically. A key with value 0 is
 * omitted (0 is never a legal port/cache-limit). 2027-01-02: both public
 * writers go through here, so saving one key never drops the other. */
static int write_document(const char *path, int port, int cache_max) {
    char body[96];
    char *tmp;
    FILE *f;
    size_t len, wr;
    int ok;

    if (port > 0 && cache_max > 0)
        snprintf(body, sizeof body, "{\"version\":1,\"port\":%d,\"%s\":%d}", port, SETTINGS_CACHE_KEY, cache_max);
    else if (port > 0)
        snprintf(body, sizeof body, "{\"version\":1,\"port\":%d}", port);
    else if (cache_max > 0)
        snprintf(body, sizeof body, "{\"version\":1,\"%s\":%d}", SETTINGS_CACHE_KEY, cache_max);
    else
        snprintf(body, sizeof body, "{\"version\":1}");
    len = strlen(body);

    tmp = (char *) malloc(strlen(path) + 6);
    if (tmp == NULL) return -2;
    sprintf(tmp, "%s%s", path, ".tmp");

    f = fopen(tmp, "wb");
    if (f == NULL) {
        ensure_parent_dir(path);
        f = fopen(tmp, "wb");
        if (f == NULL) { free(tmp); return -2; }
    }
    wr = fwrite(body, 1, len, f);
    ok = (wr == len) ? 1 : 0;
    if (fflush(f) != 0) ok = 0;
    fclose(f);
    if (ok == 0) {
        remove(tmp);
        free(tmp);
        return -2;
    }
#ifdef _WIN32
    if (!MoveFileExA(tmp, path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        remove(tmp);
        free(tmp);
        return -2;
    }
#else
    if (rename(tmp, path) != 0) {
        remove(tmp);
        free(tmp);
        return -2;
    }
#endif
    free(tmp);
    return 0;
}

int settings_write_port(const char *path, int port) {
    char err[96];

    if (path == NULL) return -1;
    if (settings_port_valid(port) == 0) return -1;
    /* keep a previously saved cache limit: read it, 0 = none saved */
    return write_document(path, port, settings_read_cache_max(path, 0, err, sizeof err));
}

int settings_write_cache_max(const char *path, int value) {
    char err[96];

    if (path == NULL) return -1;
    if (settings_cache_max_valid(value) == 0) return -1;
    /* keep a previously saved port: read it, 0 = none saved */
    return write_document(path, settings_read_port(path, 0, err, sizeof err), value);
}
