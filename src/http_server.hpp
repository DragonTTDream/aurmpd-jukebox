/* ympd
   (c) 2013-2014 Andrew Karpow <andy@ndyk.de>
   This project's homepage is: http://www.ympd.org
   
   This program is free software; you can redistribute it and/or modify
   it under the terms of the GNU General Public License as published by
   the Free Software Foundation; version 2 of the License.

   This program is distributed in the hope that it will be useful,
   but WITHOUT ANY WARRANTY; without even the implied warranty of
   MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
   GNU General Public License for more details.

   You should have received a copy of the GNU General Public License along
   with this program; if not, write to the Free Software Foundation, Inc.,
   Franklin Street, Fifth Floor, Boston, MA 02110-1301 USA.
*/

#ifndef __HTTP_SERVER_HPP__
#define __HTTP_SERVER_HPP__

#include "mongoose.h"
#include "mpd_client.h"

/* C-01 死代码清理：原 embedded_file 结构体 + find_embedded_file() 声明已删除——
   全仓只有这两处声明、零定义、零调用（产物走 htdocs 目录，不走编译期嵌入）。 */
void callback_http(struct mg_connection *c,struct mg_http_message *hm,const char *s_root_dir);
/* local listening port after -p parsing; used to rewrite same-origin relative URLs for downloads */
int http_local_port(void);
/* 2.0.0: apply the saved local-library directory link at startup (see http_server.cpp). */
void local_library_startup_apply(void);
#endif

