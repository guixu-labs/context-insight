// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 评分卡上按维度记录的评审结论。只依赖类型，页面（浏览器端）和服务端共用。
import type { Scorecard } from './types';

/** 上一次评审没有评成的维度（有子项没拿到结论），按维度 id 排序。卡没有评审过、或者评审时
 *  没有按维度记下结论（旧卡）时返回空数组——这种情况不知道是哪几个维度，只能整次重评 */
export function incompleteDimensionsOf(card: Scorecard | null | undefined): string[] {
  const recorded = card?.review?.dimensions;
  if (!recorded) return [];
  return Object.entries(recorded).filter(([, v]) => v.outcome !== 'completed').map(([id]) => id).sort();
}
