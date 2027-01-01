extern "C" {
    #include <stdlib.h>
    #include <stdio.h>
    #include <signal.h>
    #include "mongoose.h"
    #include "mpd_client.h"   
}

#include <iostream>
#include "http_server.hpp"
#include "settings_store.h"   /* C 单元（extern "C" 已包好）：.mpd/aurmpd-settings.json 端口 */


#ifdef _WIN32
    #include <windows.h>
    #include "winpipe.hpp"
    HANDLE hClientPipe;
#else
    #define closesocket(x) close(x)
    #include <pthread.h>
#endif

static const char *s_listen_on = "0.0.0.0:8600";
static int s_debug_level = MG_LL_INFO; //MG_LL_NONE, MG_LL_ERROR, MG_LL_INFO, MG_LL_DEBUG, MG_LL_VERBOSE
static const char *s_root_dir = "./htdocs";

/* Local listening port (-p parsed value, default 8600). The download handler rewrites
 * same-origin relative URLs to http://127.0.0.1:<port><path> with this value. */
int http_local_port(void) {
    const char *listen = s_listen_on;
    const char *colon = NULL;
    for (const char *p = listen; *p != '\0'; ++p) {
        if (*p == ':') colon = p;
    }
    int port = 0;
    if (colon != NULL) {
        for (const char *p = colon + 1; *p >= '0' && *p <= '9'; ++p)
            port = port * 10 + (*p - '0');
    }
    return port > 0 ? port : 8600;
}

// 退出标志：被信号处理器、主循环和多个工作线程读写。
// 必须是 volatile，否则 -O3 下编译器会把读取优化到寄存器里，
// 导致其它线程写的 1 永远读不到 —— 实测表现为「收到 CLOSE 却不退出，
// 托盘退出后进程残留、占着安装目录删不掉」。
volatile sig_atomic_t force_exit = 0;

void bye(){
    force_exit = 1;
}

// 信号处理函数
void signal_handler(int signum) {
    if (signum == SIGINT) {
        fprintf(stderr,"Interrupted by user. Exiting...\n");
        bye();
    }
}

static bool start_thread(void *(*f)(void *), void *p) {
    #ifdef _WIN32
      uintptr_t th = _beginthread((void(__cdecl *)(void *)) f, 0, p);
      return th != 0 && th != (uintptr_t) -1;
    #else   
      pthread_t thread_id = (pthread_t) 0;
      pthread_attr_t attr;
      (void) pthread_attr_init(&attr);
      (void) pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
      int rc = pthread_create(&thread_id, &attr, f, p);
      pthread_attr_destroy(&attr);
      return rc == 0;
    #endif
}
    
    static void *thread_poll_function(void *param) {
      struct thread_data *p = (struct thread_data *) param;
      MG_INFO(("mpd poll thread started: "));
      for (;;) {
        if(force_exit)
            break;
        sleep(1);
        mpd_poll(p);

      }
      // Free all resources that were passed to us
      free(p);
      return NULL;
    }

    #ifdef _WIN32
        static void *thread_pipe_function(void *param){
            struct thread_data *p = (struct thread_data *) param;
            MG_INFO(("pipe thread started: "));
            for (;;) {
                sleep(1);
                if(pipe_poll(p)){
                    bye();
                    // 兜底：给主循环一点时间完成清理（mpd_clear_all 等），
                    // 然后确保进程真的结束。否则一旦主循环没能及时退出，
                    // aurmpd.exe 会残留在后台，占着安装目录导致无法删除。
                    sleep(2);
                    ExitProcess(0);
                    break;
                }
            }        
            // Free all resources that were passed to us
            free(p);
            return NULL;    
        }
    #endif

static void server_callback(struct mg_connection *c, int ev, void *ev_data) {
    struct mg_http_message *hm;
    struct mg_ws_message *wm = (struct mg_ws_message *) ev_data;
    switch(ev) {
        case MG_EV_OPEN:
            if(c->is_listening){
                // Start worker thread
                struct thread_data *data = ( thread_data *)calloc(1, sizeof(*data));  // Worker owns it
                if (data == NULL) {
                    MG_ERROR(("Failed to allocate mpd poll thread data"));
                    break;
                }
                data->conn_id = c->id;
                data->mgr = c->mgr;
                c->fn_data = data;
                if (!start_thread(thread_poll_function, data)) {
                    MG_ERROR(("Failed to start mpd poll thread"));
                    c->fn_data = NULL;
                    free(data);
                }
            }
            break;
        case MG_EV_HTTP_MSG:
            hm = (struct mg_http_message *) ev_data;
            if (mg_match(hm->uri, mg_str("/ws"), NULL)){ 
            // Upgrade to websocket. From now on, a connection is a full-duplex
            // Websocket connection, which will receive MG_EV_WS_MSG events.
                mg_ws_upgrade(c, hm, NULL);
                c->data[0] = 'W';    // Set some unique mark on a connection
            }else{
                callback_http(c,hm,s_root_dir);
            }
            // 日志里的响应预览必须防空：某些路径（方法不匹配、升级 WS 等）
            // 不会写 c->send，直接读 c->send.buf + 9 是越界读，实测会 SIGSEGV
            if (c->send.buf != NULL && c->send.len > 9) {
                MG_INFO(("%.*s %.*s %lu -> %.*s %lu", hm->method.len, hm->method.buf,
                        hm->uri.len, hm->uri.buf, hm->body.len, 3, c->send.buf + 9,
                        c->send.len));
            } else {
                MG_INFO(("%.*s %.*s %lu -> (no reply body)", hm->method.len, hm->method.buf,
                        hm->uri.len, hm->uri.buf, hm->body.len));
            }  
            break;
        case MG_EV_CLOSE:
            break;
        case MG_EV_WS_MSG:
            MG_INFO(("mg_ws_message : %s len:%d", wm->data.buf,wm->data.len));
            callback_mpd(c,wm);
            //mg_ws_send(c, wm->data.buf, wm->data.len, WEBSOCKET_OP_TEXT); 返回客户端，做测试时使用
            break;
        case MG_EV_WAKEUP:
            struct mg_str *data = (struct mg_str *) ev_data;
            // Broadcast message to all connected websocket clients.
            // Traverse over all connections
            for (struct mg_connection *wc = c->mgr->conns; wc != NULL; wc = wc->next) {
              // Send only to marked connections
              if (wc->data[0] == 'W')
                mg_ws_send(wc, data->buf, data->len, WEBSOCKET_OP_TEXT);
            }
            break;      
    }
}

static char s_listen_arg[64];   // -p 解析后的监听串（默认值 main.cpp:22 逐字不动）
static int s_cmdline_port = 0;  // -p 命中的合法端口，0 = 命令行没给

/* /api/settings/port 回复里的 "source" 用它区分 cmdline / config / default。
 * 声明写在 http_server.cpp 里（本轮不许动 http_server.hpp）。 */
extern "C" int http_cmdline_port(void) { return s_cmdline_port; }

int main(int argc, char **argv)
{
    #ifdef _WIN32
        // 修改控制台代码页为 UTF-8
        system("chcp 65001");
    #endif

    // G7-S3：闸门用 `aurmpd -p 18600` 起临时实例（规格 §五.5「不许碰生产 8600」），
    // 原来 argv 完全没解析 ⇒ -p 被无视、直接占 8600。这里只补 -p 的端口解析，
    // 监听地址（main.cpp:22 的 "0.0.0.0:8600"）与默认行为逐字不变：不给 -p 就照旧。
    //
    // 2026-12-31（端口设置卡）：端口来源优先级 = -p 命令行 > .mpd/aurmpd-settings.json > 默认 8600。
    // 生效语义 = 写入 + 重启生效（全仓只有下面这一个 mg_http_listen 调用点，没有运行时换监听）。
    // 合法端口 = 1024..65535 且 != 6600（mpd 自己的口）；-p 给了非法值时忽略 -p 并记录原因。
    for (int i = 1; i + 1 < argc; i++) {
        if (argv[i][0] == '-' && argv[i][1] == 'p' && argv[i][2] == '\0') {
            const char *p = argv[i + 1];
            bool digits = (p[0] != '\0');
            for (const char *q = p; *q != '\0'; q++)
                if (*q < '0' || *q > '9') digits = false;
            if (digits) {
                int parsed = atoi(p);
                if (settings_port_valid(parsed) == 0) {
                    MG_ERROR(("-p %s is not a valid HTTP port (need 1024-65535 and not 6600); ignoring it", p));
                } else {
                    snprintf(s_listen_arg, sizeof(s_listen_arg), "0.0.0.0:%s", p);
                    s_listen_on = s_listen_arg;
                    s_cmdline_port = parsed;
                }
            }
        }
    }

    /* 无 -p 时用配置文件里的保存值（settings_read_port 的 fallback 传 0 ⇒ 返回 0 就是「文件里没有可用值」），
     * 两者都没有就用默认 8600。s_listen_on 是指针，指常量还是指 s_listen_arg 都合法。 */
    char port_err[160];
    port_err[0] = '\0';
    int saved_port = settings_read_port(SETTINGS_FILE_PATH, 0, port_err, sizeof(port_err));
    int effective_port = settings_effective_port(s_cmdline_port, saved_port, SETTINGS_PORT_DEFAULT);
    const char *port_source = (s_cmdline_port > 0) ? "cmdline"
                            : ((saved_port > 0) ? "config" : "default");
    if (effective_port != 0 && (s_cmdline_port > 0 || saved_port > 0)) {
        snprintf(s_listen_arg, sizeof(s_listen_arg), "0.0.0.0:%d", effective_port);
        s_listen_on = s_listen_arg;
    }
    if (port_err[0] != '\0') {
        MG_ERROR(("Settings file %s ignored: %s", SETTINGS_FILE_PATH, port_err));
    }
    /* 2027-01-02: queue cache file limit (settings key "cache-max-files", 10..200).
     * Read before any thread starts: the cache worker and the 1 Hz poll tick both
     * read the runtime value. Declared in mpd_client.h (extern "C"). */
    cache_limit_load_from_store();
    /* 2.0.0: expose the local music directory inside the MPD music_directory
     * (cache/local junction) and queue one rescan for the first library read. */
    local_library_startup_apply();
    struct mg_mgr mgr;  // Mongoose 事件管理器
    struct mg_connection *c;  

    mg_log_set(s_debug_level);  

    mpd.port = 6600;
    strcpy(mpd.host, "127.0.0.1");

    mpd_lock_init(); // must run before any thread touches mpd.conn
    
    mg_mgr_init(&mgr);  // 初始化事件管理器
    /* 2.0.0: create the wakeup socketpair BEFORE mg_http_listen starts the mpd
     * poll thread (MG_EV_OPEN on the listening connection). Previously the poll
     * thread could run first and mg_wakeup() was a no-op until init finished.
     * Every WS reply and the 1 Hz state broadcast goes through mg_wakeup; with
     * mgr->pipe invalid the UI freezes on "loading this folder" while HTTP
     * keeps working (seen on the 12 host after the 2.0.0 deploy). */
    if (!mg_wakeup_init(&mgr)) {
        MG_ERROR(("wakeup socketpair init failed"));
    }
    #ifdef _WIN32
        if (!start_thread(thread_pipe_function, NULL)) {
            MG_ERROR(("Failed to start pipe thread"));
        }
    #endif

    // 注册信号处理函数
    signal(SIGINT, signal_handler);    

    MG_INFO(("Port source    : %s (cmdline=%d, saved=%d, default=%d, listen=%s)",
             port_source, s_cmdline_port, saved_port, SETTINGS_PORT_DEFAULT, s_listen_on));

    if ((c = mg_http_listen(&mgr, s_listen_on, server_callback, &mgr)) == NULL) {
        MG_ERROR(("Cannot listen on %s. Use http://ADDR:PORT or :PORT",
                s_listen_on));
        exit(EXIT_FAILURE);     
    }

    MG_INFO(("Mongoose version : v%s", MG_VERSION));
    MG_INFO(("Listening on     : %s", s_listen_on));
    MG_INFO(("Web root         : [%s]", s_root_dir));    
    /* 处理事件，超时时间为 200 毫秒。
     * 2.0.0 watchdog: if mgr->pipe ever becomes invalid (wufn MG_EV_CLOSE closes
     * both ends), re-create the socketpair so wakeup-driven replies and state
     * broadcasts recover instead of staying dead until the next restart. */
    uint64_t lastWakeupRetry = 0;
    while (!force_exit) {
        if (mgr.pipe == MG_INVALID_SOCKET) {
            uint64_t nowms = mg_millis();
            if (nowms - lastWakeupRetry >= 2000) {
                lastWakeupRetry = nowms;
                if (mg_wakeup_init(&mgr)) {
                    MG_ERROR(("wakeup socketpair re-initialised"));
                }
            }
        }
        mg_mgr_poll(&mgr, 200);
    }    
    // 清理资源
    mpd_clear_all();
    mg_mgr_free(&mgr);
    return EXIT_SUCCESS;
}
