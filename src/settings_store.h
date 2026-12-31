/*
 * aurmpd settings store (2026-12-31, port setting).
 *
 * The HTTP listening port is stored next to the other jukebox metadata:
 *     .mpd/aurmpd-settings.json      {"version":1,"port":8600}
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

/* 1 when port is 1024..65535 and not 6600, else 0. */
int settings_port_valid(int port);

/* Read {"..,"port":N,..} from `path`.
 * Missing file -> return `fallback` with errbuf left EMPTY (not an error).
 * File exists but content is unusable -> return `fallback` and write a short
 * reason into errbuf. */
int settings_read_port(const char *path, int fallback, char *errbuf, size_t errlen);

/* Write {"version":1,"port":N} via temp file + rename (atomic replace).
 * Returns 0 on success, -1 on invalid arguments, -2 on I/O failure. */
int settings_write_port(const char *path, int port);

/* -p wins, then the saved value, then the default. */
int settings_effective_port(int cmdline_port, int saved_port, int default_port);

#ifdef __cplusplus
}
#endif

#endif /* AURMPD_SETTINGS_STORE_H */
