# 开发与发布速查

> **目的**：下一次改动不必重新探索仓库，读这一页就够。所有命令均已实测。
> 功能与接口清单见 [FEATURES.md](FEATURES.md)；已修复问题见 [FIXES.md](FIXES.md)。

## 仓库结构（只需要记这些）

| 路径 | 作用 |
| --- | --- |
| `src/mpd_client.c/.h` | WS 命令表（`MPD_CMDS(X)` 宏）、mpd 连接与轮询线程、互斥锁 |
| `src/audio_devices.c/.h` | 音频输出设备枚举（winmm / ALSA）、`audio_devices` JSON、mpd.conf 的 audio_output 读写（纯函数，可离线单测） |
| `src/http_server.cpp` | REST 路由（`/api/*`）；**已知路由的方法校验在此**（不匹配返回 405） |
| `src/mpdqueue.cpp/.hpp` | 内部队列 = mpd 队列的镜像（`syncFromMpd()`） |
| `src/main.cpp` | 事件循环、退出标志（`volatile sig_atomic_t`）、Windows 管道线程 |
| `src/winmain.c` | Windows 启动器：托盘、开机自启（注册表）、`EnsureDataDirectories()`、子进程 Job |
| `aurial/src/js/**` | 前端（preact + semantic-ui）；`mpdws.js` = 带发送队列的 WS 封装 |
| `aurial/src/js/i18n.js` | 中英词条（两套键名必须一致，缺失回退键名） |
| `aurial/src/js/version.js` | 版本号 + 本仓库/上游地址（**改版本只改这里和 CMakeLists**） |
| `docs/` | 面向用户的文档与截图 |

## 构建

```bash
# 后端（Linux）
cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j$(nproc)
# 后端（Windows 交叉编译）
cmake --build build-win -j2          # 产物 build-win/{aurmpd.exe,winaurmpd.exe}
# 前端（产物直出 build/htdocs，服务从磁盘读，无需重启）
cd aurial && npm ci && npm run dist          # node 12 / npm 6（lockfileVersion 1）
# node 17+ 走这条：NODE_OPTIONS=--openssl-legacy-provider npm run dist
#   （--openssl-legacy-provider 是 node 17+ 的开关，node 12 传了会直接 bad option）
# 无 node 12 时用容器：
#   docker run --rm -u $(id -u):$(id -g) -e HOME=/npmhome -v "$PWD":/w:Z -v /tmp/npmhome:/npmhome:Z \
#     node:12 sh -c 'cd /w/aurial && npm ci && npm run dist'
# 复现基准（v1.0.4，2026-12-29 实测）：npm ci rc=0 → npm run dist rc=0 →
#   build/htdocs/index.js = 975,179 B，sha256 前缀 3d3e76b460bc1848（与 GitHub release 资产逐字节相同）
```

## 测试

- **WS 探针**（不占端口）：`node /tmp/ws.js "MPD_API_GET_QUEUE,0"`；服务状态用 `/tmp/wsstate.js`
- **REST**：`curl -s http://127.0.0.1:8600/api/queue | python3 -m json.tool | head`
  端口不是写死的：`curl -s http://127.0.0.1:8600/api/settings/port` 回 `{"saved":…,"effective":…,"source":"cmdline|config|default"}`，探针一律用其中的 `effective`（默认 8600；`saved != effective` 说明改了端口还没重启）
- **真浏览器**：puppeteer（`/tmp/pptr/probe2.js`）。启动参数 `{args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu']}`；
  **`waitUntil:'networkidle2'` 现在可用**（框架已入库、页面零境外请求）；若测的是旧版 `htdocs`（首页仍指向 cdnjs），才需要退回 `'domcontentloaded'` + 显式等待
- **看不了图片**：模型无图像输入，排版结论必须来自 `getBoundingClientRect()` 几何量测；截图只给用户看
- **不抢 8600**：需要独立实例时用 `unshare -rn sh -c 'ip link set lo up; cd build && ./aurmpd &'`，
  或在共享网络里用命令行端口 `./aurmpd -p 18600`（`-p` **优先于** `.mpd/aurmpd-settings.json`，也优先于默认 8600；
  `-p` 只接受 1024–65535 且不等于 6600，给了非法值会被忽略并回落到配置文件/默认，日志里写原因）
  （真 mpd 集成检查：同一个 `unshare -rn` 里先 `mpd --no-daemon /home/loong/projects/aurmpd-testenv/mpd.conf &`）
- **离线单测**（不需要 mpd / 声卡 / CMake）：`cd /tmp && gcc -I <repo>/src <repo>/test/audio_devices_test.c <repo>/src/audio_devices.c <repo>/src/json_encode.c -o t && ./t`；同一份用例可用 `x86_64-w64-mingw32-gcc ... -lwinmm` 编译后 `wine t.exe` 验证 Windows 代码路径
- **前端断言（真浏览器 + 桩后端）**：`/tmp/pptr/wsstub.py`（静态站点 + 最小 WS，按 `SCENARIO` 回答新命令）+ `/tmp/pptr/check-audio.js`（旧版页面需拦 CDN 并补本地框架；框架入库后无需拦）
- 有 Subsonic 相关改动时：`/tmp/fake-subsonic.py`（本地假服务器，8897，已带 CORS 与 `.view` 兼容）

## 发布流程（vX.Y.Z）

1. 改 `aurial/src/js/version.js` 的 `APP_VERSION` + `CMakeLists.txt` 的 `CPACK_PACKAGE_VERSION_*`
2. 三个构建（见上）
3. 打包：`jukebox-X.Y.Z-win64.zip`、`jukebox-X.Y.Z-linux-x86_64.tar.gz`（zip 用 python 显式写目录项）
4. 更新下载页 `index.html` 里的文件名（旧版包删除，避免混淆）
5. `git add -A && git commit && git push origin main`
6. `git tag -a vX.Y.Z && git push origin vX.Y.Z`
7. `gh release create vX.Y.Z --repo DragonTTDream/aurmpd-jukebox --title "…" --notes-file … <两个包>`

## 省 token 工作法

改本项目时的默认做法（上下文大小比模型单价更影响成本）：

1. **先读本文件**，再看 `FEATURES.md` 的相关章节；不要重新探索仓库树
2. **新任务新会话**；本项目的改动一次一收尾，不要在同一个会话里做一整天
3. **重活派子会话**（`context="isolated"`）；子会话只接一个明确目标 + 验收标准
4. **大输出落文件**：构建日志/压测输出写 `/tmp/*.log`，只在汇报里贴结论与关键数字
5. **机械活可交本地模型**（用户 4070 Ti Super / Ollama `gpt-oss:20b`）；难题用云端模型
6. 汇报格式：改动清单（`file:line`）+ 验证数字 + 未验证项，不贴大段原文

## 踩过的坑（别重复）

| 坑 | 规避 |
| --- | --- |
| zip 里空目录丢失（如 `.mpd/playlists`）→ mpd 起不来 | 打包脚本**显式写入目录项** |
| `pkill -f "<模式>"` 会匹配到自己的命令行并自杀 | 用 `pgrep -x` 或按端口 `ss -ltnp` 找 pid 再 kill |
| 无头浏览器截图中文变方框 | 先确认 `fc-list :lang=zh` 非空（已装 Noto Sans CJK SC） |
| `git push` 偶发 `HTTP2 framing layer` 错误 | `git -c http.version=HTTP/1.1 push` |
| `gh release` 默认可能解析到 `upstream` 远程 | 始终显式 `--repo DragonTTDream/aurmpd-jukebox` |
| 加锁时提前 `return` 未解锁 → 退出时死锁 | 锁区间内只用单一出口（`goto out`） |
| 跨线程共享的退出标志被优化掉 | 声明为 `volatile sig_atomic_t` |
