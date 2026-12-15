// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

export const VERSION = "1.0.11"

// 版本的两档展示形态，按所在位置有没有版面约束取舍：
//   VERSION_DISPLAY          完整——`v1.0.9-beta.20261128.45.2`（发布流水线生成的预发布号带
//                            日期 / 运行号 / 尝试号），首页、设置、CLI -v 等不受版面约束的位置；
//   VERSION_DISPLAY_COMPACT  紧凑——`v1.0.9-beta`，只留核心版本与发布通道，宽度不随流水线
//                            号变；页头这类与导航抢空间的位置用（完整号收在 title）。
export function compactVersion(version: string): string {
  const match = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version)
  if (!match) return `v${version}`
  const channel = match[2]?.split(".")[0]
  return channel ? `v${match[1]}-${channel}` : `v${match[1]}`
}

export const VERSION_DISPLAY = `v${VERSION}`
export const VERSION_DISPLAY_COMPACT = compactVersion(VERSION)
