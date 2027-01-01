/*
 * REST API path constants (C-11, 2026-12-31): the single source of truth for
 * every /api/... path this server matches in src/http_server.cpp.
 *
 * Hard rule: every value below is byte-identical to the literal it replaced.
 * Routes are matched through mongoose's mg_match(hm->uri, mg_str(X), NULL);
 * mg_str() is mg_str_s() (src/mongoose.c), which takes a const char * and
 * computes strlen() at runtime, so a constant produces exactly the same
 * struct mg_str {buf, len} as the old inline literal. Patterns containing
 * '*' are kept whole inside the constant (API_QUEUE_ADD_STAR and
 * API_QUEUE_REPLACE_STAR) - the wildcard is never split out.
 *
 * Frontend counterpart: aurial/src/js/api.js (C-12). Keep both lists in sync;
 * the backend list is what this server actually accepts.
 *
 * C++ only (these are compile-time constants). Comments stay ASCII-only (mingw).
 * Not a translation unit, so it is not in the CMake SOURCES list.
 */
#ifndef API_PATHS_H
#define API_PATHS_H

/* --- queue: writes (POST) --- */
constexpr const char *API_QUEUE_ADD_STAR = "/api/queue/add/*";        /* pattern: add one, suffix is free */
constexpr const char *API_QUEUE_ADD_PLAY = "/api/queue/add/play";     /* add + play */
constexpr const char *API_QUEUE_REPLACE_STAR = "/api/queue/replace/*"; /* pattern: replace queue, suffix is free */
constexpr const char *API_QUEUE_REPLACE_PLAY = "/api/queue/replace/play"; /* replace + play */
constexpr const char *API_QUEUE_DEL = "/api/queue/del";
constexpr const char *API_QUEUE_CACHE = "/api/queue/cache";
constexpr const char *API_DOWNLOAD = "/api/download";

/* --- library / sources / favorites / settings (GET + POST) --- */
constexpr const char *API_LIBRARY = "/api/library";
constexpr const char *API_SOURCES = "/api/sources";
constexpr const char *API_FAVORITES = "/api/favorites";
constexpr const char *API_DOWNLOAD_DIRS = "/api/download/dirs";
constexpr const char *API_SETTINGS_PORT = "/api/settings/port";
constexpr const char *API_SETTINGS_CACHE = "/api/settings/cache";   /* 2027-01-02: queue cache file limit (GET read + POST write, runtime effect) */
constexpr const char *API_SETTINGS_LOCAL_LIBRARY = "/api/settings/local-library"; /* 2.0.0: local library directory (GET read + POST write, junction + MPD rescan) */
constexpr const char *API_FS_DIRS = "/api/fs/dirs"; /* 2.0.0: directory picker for the local library folder (GET ?path=abs, one level of subdirs + roots) */
constexpr const char *API_MINT_BOOK = "/api/mint-book"; /* 2.0.0: server-side source book for online queue entries (GET ?fp= lookup / GET all / POST upsert) */

/* --- reads (GET) --- */
constexpr const char *API_HELLO = "/api/hello";
constexpr const char *API_QUEUE = "/api/queue";
constexpr const char *API_DOWNLOAD_STATUS = "/api/download/status";
constexpr const char *API_CACHE_STATS = "/api/cache/stats";

/* --- same-origin relay (GET); /stream is the compatibility alias in http_server.cpp --- */
constexpr const char *API_PROXY = "/api/proxy";

/* --- B8 / B5 / B6 (2027-01-01, approved scope) ---
 * API_CAPABILITIES  GET  only : self-report built from code facts (see kApiRoutes in http_server.cpp)
 * API_LYRICS_LOCAL  GET  only : ?path=<relative path inside mpd music_directory>, .lrc sidecar
 * API_BOOKMARK      GET  list + POST add/delete, stored like favorites under .mpd/
 */
constexpr const char *API_CAPABILITIES = "/api/capabilities";
constexpr const char *API_LYRICS_LOCAL = "/api/lyrics/local";
constexpr const char *API_BOOKMARK = "/api/bookmark";

#endif /* API_PATHS_H */
