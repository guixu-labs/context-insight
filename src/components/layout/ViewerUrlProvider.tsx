// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

"use client"

// contextbay-viewer 地址的客户端读取口（V2）。VIEWER_URL 只在服务端进程环境里：
// 根布局（恒为服务端组件）用 viewerUrl() 读出后经本 Provider 注入，客户端组件用
// useViewerUrl() 取——浏览器包里没有非 NEXT_PUBLIC 的 env，客户端直接读会在
// 水合时回落缺省、与服务端渲染出的链接不一致。

import { createContext, useContext, type ReactNode } from "react"
import { DEFAULT_VIEWER_URL } from "@/lib/viewer-url"

const ViewerUrlContext = createContext<string>(DEFAULT_VIEWER_URL)

export function ViewerUrlProvider({ url, children }: { url: string; children: ReactNode }) {
  return <ViewerUrlContext.Provider value={url}>{children}</ViewerUrlContext.Provider>
}

/** 当前生效的 viewer 地址（没有 Provider 时 = 缺省本机地址） */
export function useViewerUrl(): string {
  return useContext(ViewerUrlContext)
}
