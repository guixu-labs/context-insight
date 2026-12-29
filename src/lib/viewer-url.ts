// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

// contextbay-viewer（context-bay 仓 apps/viewer）地址的单点（设计稿 §6.2/§6.3，V2）：
// insight 不再内嵌 lake 浏览 UI——页头「数据仓」入口、侧栏导航与旧路由 /lake_viewer
// 都跳到 viewer。地址只来自环境变量 VIEWER_URL（缺省本机 viewer 端口），不读
// context-bay 的 config.json：insight → viewer 的链接只靠这一个 env，保持最小耦合
// （viewer → insight 的 insightUrl 在 viewer 一侧配置，两个方向各自独立）。
// 在服务端读（根布局 / 页面 / 路由），经 props 或 ViewerUrlProvider 的 context 交给
// 客户端组件——浏览器包里没有非 NEXT_PUBLIC 的 env，客户端直接读只会回落缺省。

/** 缺省 viewer 地址（apps/viewer 的缺省端口 21027） */
export const DEFAULT_VIEWER_URL = 'http://127.0.0.1:21027';

/** 环境变量名（服务端进程环境） */
export const VIEWER_URL_ENV = 'VIEWER_URL';

/** 配置值 → 可跳转的绝对 http(s) 地址：去首尾空白与尾斜杠；空值或不是合法的
 *  http(s) URL 时回落缺省——配置写错不该让入口变成死链 */
export function normalizeViewerUrl(raw: string | null | undefined): string {
  const value = (raw ?? '').trim();
  if (!value) return DEFAULT_VIEWER_URL;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return DEFAULT_VIEWER_URL;
    return u.toString().replace(/\/+$/, '');
  } catch {
    return DEFAULT_VIEWER_URL;
  }
}

/** 当前生效的 viewer 地址（服务端调用）：进程环境 VIEWER_URL 优先，缺省本机。
 *  env 参数只为一处可测（显式传入）——调用方不必传 */
export function viewerUrl(env: Record<string, string | undefined> = process.env): string {
  return normalizeViewerUrl(env[VIEWER_URL_ENV]);
}
