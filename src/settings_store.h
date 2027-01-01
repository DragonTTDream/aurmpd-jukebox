/*
 * aurmpd settings store (2026-12-31, port setting).
 *
 * The HTTP listening port is stored next to the other jukebox metadata:
 *     .mpd/aurmpd-settings.json      {"version":1,"port":8600}
 * Since 2027-01-02 the same document carries a second key, the queue cache file
 * limit: {"version":1,"port":8600,"cache-max-files":10}. A writer always emits
 * both keys it knows a valid value for, so saving one never drops the other.
 *
 * Semantics are "write + restart to take effect": this repo has no code that
 * swaps a listening socket at runtime (the only mg_http_listen() call site is
 * src/main.cpp), so a saved port becomes effective on the next aurmpd start.
 *
 * Precedence is -p command line > settings file > default 8600.
 * Legal ports are 1024..65535 and must not be 6600 (mpd's own port).
 *
 * Plain C99, zero third-party dependency, does NOT include mongoose: this
 * unit is shared by src/main.cpp and src/http_server.cpp (C++) and by
 * src/winmain.c (C).
 */
#ifndef AURMPD_SETTINGS_STORE_H
#define AURMPD_SETTINGS_STORE_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SETTINGS_PORT_DEFAULT 8600
#define SETTINGS_PORT_MIN 1024
#define SETTINGS_PORT_MAX 65535
#define SETTINGS_PORT_MPD 6600
#define SETTINGS_FILE_PATH ".mpd/aurmpd-settings.json"

/* 2027-01-02: second key of the SAME document, the queue cache file limit.
 *     .mpd/aurmpd-settings.json  {"version":1,"port":8600,"cache-max-files":10}
 * Unlike the port, this one takes effect immediately (no restart): the cache
 * scheduler reads the runtime variable. Legal values are 10..200. */
#define SETTINGS_CACHE_KEY "cache-max-files"
#define SETTINGS_CACHE_DEFAULT 10
#define SETTINGS_CACHE_MIN 10
#define SETTINGS_CACHE_MAX 200

/* 1 when port is 1024..65535 and not 6600, else 0. */
int settings_port_valid(int port);

/* 1 when the cache file limit is 10..200, else 0. */
int settings_cache_max_valid(int value);

/* Read {"..,"port":N,..} from `path`.
 * Missing file -> return `fallback` with errbuf left EMPTY (not an error).
 * File exists but content is unusable -> return `fallback` and write a short
 * reason into errbuf. */
int settings_read_port(const char *path, int fallback, char *errbuf, size_t errlen);

/* Read the integer key "cache-max-files" from `path` with the same
 * missing-file / unusable-content rules as settings_read_port(). */
int settings_read_cache_max(const char *path, int fallback, char *errbuf, size_t errlen);

/* Write {"version":1,"port":N} via temp file + rename (atomic replace).
 * The other known key (cache-max-files) is kept when the file has a valid one.
 * Returns 0 on success, -1 on invalid arguments, -2 on I/O failure. */
int settings_write_port(const char *path, int port);

/* Write the cache-max-files key the same atomic way, keeping a valid "port".
 * Returns 0 on success, -1 on invalid arguments, -2 on I/O failure. */
int settings_write_cache_max(const char *path, int value);

/* -p wins, then the saved value, then the default. */
int settings_effective_port(int cmdline_port, int saved_port, int default_port);

#ifdef __cplusplus
}
#endif

#endif /* AURMPD_SETTINGS_STORE_H */
