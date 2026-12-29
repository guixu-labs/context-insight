// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

// /settings 按需渲染（V2）：侧栏「数据仓」入口的地址（VIEWER_URL）由根布局的服务端 Provider
// 注入，静态预渲染会把它烘成构建期的值——与首页（动态渲染、请求时读 env）不一致。设置页本就
// 在客户端取数，预渲染没有收益，这里强制动态，让 VIEWER_URL 在运行期改了也即时生效
// （与首页 / /import / /lake_viewer 同口径）。页面自身是客户端组件，段配置只能放在这层。
export const dynamic = 'force-dynamic';

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
