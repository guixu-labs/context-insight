// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

"use client";

// 侧栏「数据仓」入口：lake 浏览 UI 已移到 contextbay-viewer（设计稿 §6.3，V2），
// 这里是新标签页打开的站外链接。地址由根布局的 ViewerUrlProvider 注入（服务端读
// VIEWER_URL）；AppShell 既在服务端页面也在客户端页面里渲染，读 context 的钩子
// 收在这个客户端组件里，AppShell 自身不必变成客户端组件。

import { NavItem } from "./NavItem";
import { useViewerUrl } from "@/components/layout/ViewerUrlProvider";

export function LakeViewerNavItem() {
  const url = useViewerUrl();
  return <NavItem icon="lake" label="数据仓" href={url} external />;
}
