cmake_minimum_required(VERSION 3.1)

project (aurmpd)
# 设置 C++ 标准
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED True)

set(CMAKE_MODULE_PATH ${CMAKE_MODULE_PATH} "${PROJECT_SOURCE_DIR}/cmake/")

# ── 版本号单一来源：仓库根 VERSION 文件 ──────────────────────────────
# C++(config.h.in)、CPack 包名、前端(webpack DefinePlugin) 全部从这里取值。
file(READ "${PROJECT_SOURCE_DIR}/VERSION" AURMPD_VERSION)
string(STRIP "${AURMPD_VERSION}" AURMPD_VERSION)
if(NOT AURMPD_VERSION MATCHES "^[0-9]+\\.[0-9]+\\.[0-9]+$")
  message(FATAL_ERROR "版本号来源 VERSION 文件缺失或格式非 x.y.z：'${AURMPD_VERSION}'")
endif()
string(REPLACE "." ";" AURMPD_VERSION_PARTS "${AURMPD_VERSION}")
list(GET AURMPD_VERSION_PARTS 0 CPACK_PACKAGE_VERSION_MAJOR)
list(GET AURMPD_VERSION_PARTS 1 CPACK_PACKAGE_VERSION_MINOR)
list(GET AURMPD_VERSION_PARTS 2 CPACK_PACKAGE_VERSION_PATCH)
message(STATUS "aurmpd version ${AURMPD_VERSION} (from VERSION file)")

option(WITH_IPV6 "enable IPv6 support" ON)

find_package(LibMPDClient REQUIRED)
find_package(Threads REQUIRED)

if(WIN32)
    # 手动指定 Windows SDK 路径
    set(WINSDK_DIR "C:/Program Files (x86)/Windows Kits/10" CACHE PATH "Path to Windows SDK")
    set(TARGET_PLATFORM "x64")
    set(WINSDK_LIB_DIR "${WINSDK_DIR}/Lib/10.0.20348.0/um/${TARGET_PLATFORM}" CACHE PATH "Path to Windows SDK libraries")

    # 将 SDK 库路径添加到搜索路径
    list(APPEND CMAKE_LIBRARY_PATH ${WINSDK_LIB_DIR})
    # 查找 ole32 库
    find_library(OLE32_LIBRARY Ole32)
    if(NOT OLE32_LIBRARY)
        message(FATAL_ERROR "ole32 library not found")
    endif()
    # 查找 uuid 库
    find_library(UUID_LIBRARY uuid)
    if(NOT UUID_LIBRARY)
        message(FATAL_ERROR "uuid library not found")
    endif()
    # 设置资源文件路径
    set(RESOURCE_FILE "${CMAKE_SOURCE_DIR}/src/resource.rc")
    # 设置资源编译器为 windres（MinGW）；如果外部工具链已经指定（例如交叉编译）则沿用
    if(NOT CMAKE_RC_COMPILER)
        set(CMAKE_RC_COMPILER windres)
    endif()
    # 定义资源文件的编译命令（生成COFF格式对象文件）
    set(CMAKE_RC_COMPILE_OBJECT
        "<CMAKE_RC_COMPILER> <FLAGS> -O coff <DEFINES> -i <SOURCE> -o <OBJECT>"
    )
    enable_language(RC)  # 启用对资源文件的支持
endif()

# B5 (2027-01-01): mpd 的 music_directory 不是本服务的配置值（归 mpd 所有），唯一通用
# 来源是问在线的 mpd：libmpdclient 把它报成 mpd_audio_info.music_directory（该字段
# 2.11 起才有，本机闸门用 Debian 的 libmpdclient，Windows 侧用 2.28 自 builds）。
# 探测放在 configure_file 之前，探测不到时 GET /api/lyrics/local 回 503，绝不猜根目录。
include(CheckCSourceCompiles)
set(CMAKE_REQUIRED_INCLUDES "${LIBMPDCLIENT_INCLUDE_DIR}")
check_c_source_compiles("
#include <mpd/client.h>
int main(void) { struct mpd_audio_info ai; (void) ai.music_directory; return 0; }
" HAVE_MPD_MUSIC_DIRECTORY)
set(CMAKE_REQUIRED_INCLUDES "")
message(STATUS "libmpdclient mpd_audio_info.music_directory = ${HAVE_MPD_MUSIC_DIRECTORY}")

configure_file(src/config.h.in ${PROJECT_BINARY_DIR}/config.h)
include_directories(${PROJECT_BINARY_DIR} ${PROJECT_SOURCE_DIR}	${LIBMPDCLIENT_INCLUDE_DIR})

include(CheckCSourceCompiles)

set(CMAKE_C_FLAGS "${CMAKE_C_FLAGS} -std=gnu99 -Wall")
set(CMAKE_C_FLAGS_DEBUG "${CMAKE_C_FLAGS_DEBUG} -ggdb -pedantic")

set(SOURCES
    src/main.cpp
    src/mpd_client.c
    src/audio_devices.c
    src/mongoose.c
    src/json_encode.c
    src/settings_store.c
    src/http_server.cpp
    src/song.cpp
    src/queue.cpp
    src/library.cpp
    src/album.cpp
    src/mpdqueue.cpp
    src/proxy.cpp
)

if(WIN32)
    # winmain.c:134-135 calls settings_read_port/settings_port_valid (src/settings_store.c),
    # so the tray target must compile that translation unit too - the link failed without it.
    add_executable(winaurmpd src/winmain.c src/settings_store.c ${RESOURCE_FILE})
    target_link_libraries(winaurmpd PRIVATE ws2_32  ${OLE32_LIBRARY} ${UUID_LIBRARY}) 
    # 2.0.0: GUI subsystem (PE subsystem 2) - a console-subsystem tray exe shows a black
    # cmd window at logon because HKCU Run launches winaurmpd.exe directly.
    set_target_properties(winaurmpd PROPERTIES WIN32_EXECUTABLE TRUE)

    add_executable(aurmpd ${SOURCES} src/winpipe.cpp)
    # winmm：音频输出设备枚举（waveOut*），见 src/audio_devices.c
    target_link_libraries(aurmpd ${LIBMPDCLIENT_LIBRARY} ${CMAKE_THREAD_LIBS_INIT} ${OPENSSL_LIBRARIES} ws2_32 winmm) 
    # 2.0.0: server is started by the tray with CREATE_NO_WINDOW; building it as GUI
    # subsystem too guarantees no console window even when started by hand/scheduler.
    set_target_properties(aurmpd PROPERTIES WIN32_EXECUTABLE TRUE)
elseif(UNIX)
    add_executable(aurmpd ${SOURCES})
    target_link_libraries(aurmpd ${LIBMPDCLIENT_LIBRARY} ${CMAKE_THREAD_LIBS_INIT} ${OPENSSL_LIBRARIES}) 
    # 闸门在宿主上直接跑构建目录里的产物（宿主没有系统级 libmpdclient.so.2）⇒
    # 运行时按「产物同目录」找依赖；不给 -rpath 时产物在容器外跑不起来。
  set_target_properties(aurmpd PROPERTIES BUILD_WITH_INSTALL_RPATH TRUE
        INSTALL_RPATH "$ORIGIN")
endif()

# G7-S3：/api/proxy 要能出 https 站（酷我接口全是 https）。用 mongoose 内置 TLS：
# 不引 OpenSSL、不引需外部运行的 DLL，Windows 与 Linux 两侧同一份定义。
# 取值表见 src/mongoose.h:2321-2330（MG_TLS_BUILTIN=3），实现 src/mongoose.c:11233 起。
target_compile_definitions(aurmpd PRIVATE MG_TLS=MG_TLS_BUILTIN)
