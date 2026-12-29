// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 旧路由兼容：lake 浏览 UI 已移到 contextbay-viewer（context-bay 仓 apps/viewer，设计稿
// §6.3 / V2），这里只做重定向，防外链/书签断裂。
// - 目标 = VIEWER_URL（缺省 http://127.0.0.1:21027，lib/viewer-url）；
// - 临时重定向（redirect() 缺省 307）而非永久：viewer 地址可经环境变量改，永久
//   重定向会被浏览器缓存、改了配置也不生效；
// - force-dynamic：读运行期环境变量的重定向必须在请求时算，不能在构建期烘进静态页。
import { redirect } from 'next/navigation';
import { viewerUrl } from '@/lib/viewer-url';

export const dynamic = 'force-dynamic';

export default function LegacyViewerPage(): never {
  redirect(viewerUrl());
}
