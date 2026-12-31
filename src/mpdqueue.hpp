#ifndef MPDQUEUE_HPP
#define MPDQUEUE_HPP
#include <iostream>
#include <optional>
#include <vector>
#include <string>
extern "C" {
    #include <mpd/client.h>
    #include "mpd_client.h"
}
#include "queue.hpp"
#include "json.hpp"

// 2026-12-31: append queue metadata for an arbitrary URI (used by the background
// cache worker after swapping a remote URL entry for a local cached file).
void queueMetaSaveFields(const std::string &url, const std::string &title,
                         const std::string &artist, const std::string &album, int duration);

// 2026-12-31: look up saved queue metadata by URI (cache play interception fallback).
bool queueMetaLookupFields(const std::string &url, std::string &title,
                           std::string &artist, std::string &album, int &duration);

// 定义 Queue 类来管理mpd歌曲队列
class Mpdqueue : public Queue {
public:
    // 添加歌曲到队列末尾
    int addSong(Song& song);
    // 通过查询mpd根据id补全queue队列的pos信息
    void makeupPos();
    // 清空歌曲队列
    void clear();
    //播放pos位置的歌曲
    void playPos(int pos);
    //根据queue_sid播放歌曲
    void playSid(int queue_sid);
    // 删除指定 queue_sid 的歌曲
    bool removeSongBySid(const int queue_sid);
    // 用 mpd 当前队列重建内部队列（启动/重连/外部改动后调用），
    // queue_sid 直接采用 mpd song id，保证与 mpd 一致。
    void syncFromMpd();
};

#endif