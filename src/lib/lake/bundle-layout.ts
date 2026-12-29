// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 已原样搬入 context-bay 包（A1）；本文件只剩一行转出，insight 既有的 import 点不动（A4）。
// 走 ./lake/bundle-layout 子路径而不是 ./lake 入口：本模块是 server/client 共用的叶子模块，进浏览器包，不能带 node: 内建模块。
export * from "context-bay/lake/bundle-layout";
