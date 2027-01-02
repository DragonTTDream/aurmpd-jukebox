# LICENSES-ICONS.md — 默认封面黑胶图的许可留档

范围：`aurial/src/css/default.css` 的 `.ui6-vinyl-fig` 背景图（`aurial/src/css/vinyl-record.svg`）。
本文件只记录这一件图形，不涉及仓库其他授权（仓库自身授权见同目录 `LICENSE`）。

> 2.0.0 变更：1.x 用的 Pinhead 图标（内联 SVG 盘 + 唱臂）已全部移除。当前只用下面这一张社区图；
> 图形由 `aurial/src/css/vinyl-record.svg` 提供，webpack 的 CopyWebpackPlugin 把 `src/css`
> 整目录拷到 `build/htdocs/css/`，页面按 `css/vinyl-record.svg` 加载（无外链、无运行时 fetch）。

## 用了什么

| 图形 | 用在哪 | 取用形式 |
| --- | --- | --- |
| "LP vinyl record"（黑胶盘，带中心红标签与沟槽） | `.ui6-vinyl-fig`（播放中的盘，唯一转动层） | 原样拷入 `aurial/src/css/vinyl-record.svg`，仅压掉换行与重复空白（见下） |

## 许可（页面原文实测取到，2027-01-01）

- 页面：`https://freesvg.org/lp-vinyl-record`（页面标注 **Public Domain (CC0)**、SVG ID: **#77328**）
- 下载：`https://freesvg.org/download/77328`（响应头 `content-disposition: attachment; filename=...svg`）
- 说明原文：`Description: Simple record with red label.`
- 许可：**Public Domain / CC0**（页面同时链到 `https://creativecommons.org/publicdomain/zero/1.0/`）
- 取用日期：**2027-01-01**

CC0 的后果：**免署名、可商用、可修改、可本地打包**；本仓库把这张图随构建产物分发属 CC0 允许的
"复制、分发"，**无署名要求**（保留本文件是自愿留档，不是许可义务）。CC0 不含任何担保。

## 文件与 sha256（可复算）

| 文件 | 字节 | sha256 |
| --- | --- | --- |
| 下载原件（本地临时路径 `/tmp/vinylsvg/r77328.svg`，未改内容） | 443175 | `883abfcd421b644c2f9136eba7c557c219ea2baaf728b40b0f4927c9ed99f27d` |
| 仓库内正本 `aurial/src/css/vinyl-record.svg`（仅压空白，几何未动） | 443140 | `1a41ed26ef6c2fdbc18df45af00bfc6f2ac0482e3163778f029d49cf45d089f6` |

压缩方式：把标签之间的空白压掉、把连续空白压成一个空格（SVG path 数据里的空格仍起分隔作用，几何不变；
用 `rsvg-convert -w 300 -h 300` 重渲染确认可正常出图）。

复算：
```
sha256sum 新版v2.0.0/aurial/src/css/vinyl-record.svg
```

## 渲染与动画（不在许可范围，供维护者看）

- `default.css`：`.ui6-vinyl-fig { background: url(vinyl-record.svg) center / contain no-repeat; }`
- 转动：`animation: ui6-vinyl-spin 20s linear infinite`（网易云黑胶式慢转，20s/圈）；
  暂停/停止 = `data-spin="0"` ⇒ `animation-play-state: paused`（停在当前角度，不回零）；
  `prefers-reduced-motion: reduce` ⇒ `animation: none; transform: rotate(45deg)`。
- 布局：`.ui6-np-cover[data-cover="0"]` 为纵向 flex——角标文字在上、黑胶盘在下；
  盘尺寸 220px 盒内 170px，手机（≤767px）84px。**没有唱臂**。
