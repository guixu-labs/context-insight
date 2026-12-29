// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

// 「导入到 insight」深链的参数契约——消费侧（设计稿 §6.2：导入归 insight，viewer 只给
// 跳转链接）。地址形态由 contextbay-viewer 的 apps/viewer/src/lib/insight-link.ts 生成：
//   会话：  <insightUrl>/import?sid=<sid>&recording=<capture|native>
//   运行包：<insightUrl>/import?runId=<runId>[&paradigm=<范式>]
// 记录类以 lake 的目录布局表达（capture = 裸 <sid>/、native = <sid>.native/）；
// paradigm = 运行包所在顶层目录（位置即身份），缺省全仓搜索。纯函数、客户端/服务端
// 通用：/import 页（服务端）解析后交给 ImportDeepLink 走既有动作。

export type ImportTarget =
  | { kind: 'session'; sid: string; recording: 'capture' | 'native' }
  | { kind: 'bundle'; runId: string; paradigm: string | null };

/** 查询参数 → 导入目标；sid 与 runId 都没有返回 null（页面提示缺参数）。
 *  同带两者（viewer 不会这样发）按会话优先。 */
export function parseImportTarget(params: Record<string, string | string[] | undefined>): ImportTarget | null {
  const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[0] ?? '' : v ?? '').trim();
  const sid = one(params.sid);
  if (sid) {
    return { kind: 'session', sid, recording: one(params.recording) === 'native' ? 'native' : 'capture' };
  }
  const runId = one(params.runId);
  if (runId) {
    return { kind: 'bundle', runId, paradigm: one(params.paradigm) || null };
  }
  return null;
}

/** 导入完成后的运行页地址（运行包 = /run/<runId>；会话的权威深链由导入响应回传，
 *  不在这里预拼——见 lib/shared/session-link 的契约说明） */
export function runHrefOf(runId: string): string {
  return `/run/${encodeURIComponent(runId)}`;
}
