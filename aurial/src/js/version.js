/*
 * 项目来源与版本信息（集中一处，便于升级与署名）
 *
 * UPSTREAM_* ：上游原仓库（本项目的来源）
 * REPO_*     ：本仓库（本项目当前的发布位置）
 * 界面上两者必须同时呈现并明确区分，让人一眼看出"基于哪个仓库修改、又在哪个仓库"。
 *
 * APP_VERSION 不在这里写死：唯一来源是仓库根 `VERSION` 文件，
 * 由 webpack 的 DefinePlugin 注入成全局常量 __APP_VERSION__（见 webpack.*.config.js）。
 * 直接 node 跑（单测）时没有打包注入 ⇒ 落到 v0.0.0-unknown，好让「没注入」一眼可见，
 * 绝不留一个能骗人的版本号。
 */
/* global __APP_VERSION__ */
const INJECTED = (typeof __APP_VERSION__ === 'string' && __APP_VERSION__) ? __APP_VERSION__ : null;
export const APP_VERSION = INJECTED ? ('v' + INJECTED) : 'v0.0.0-unknown';

export const APP_NAME = '点歌机';
export const APP_NAME_EN = 'Jukebox';
export const ICON_PATH = 'aurial/src/css/aurial_200.png';

export const UPSTREAM_URL = 'https://github.com/breezecloud/aurmpd';
export const UPSTREAM_LABEL = 'breezecloud/aurmpd';

export const REPO_URL = 'https://github.com/DragonTTDream/aurmpd-jukebox';
export const REPO_LABEL = 'DragonTTDream/aurmpd-jukebox';
// 简短项目名，用于页脚显示
export const UPSTREAM_NAME = 'aurmpd';
export const REPO_NAME = '点歌机';

export const LICENSE_NAME = 'GPL-2.0';
