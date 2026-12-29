#pragma once
// G7-S3 同源转发（GET /api/proxy）对外接口。
// 证据：spec/g7s3.md §一.4（插入点 src/http_server.cpp:244/245 之间）、简报 §2 函数形状。
struct mg_connection;
struct mg_http_message;

// 命中 /api/proxy 且方法为 GET 时调用；本函数自己负责全部回包（含拒绝对拍 400/403/502/504）。
void proxy_handle(struct mg_connection *c, struct mg_http_message *hm);
