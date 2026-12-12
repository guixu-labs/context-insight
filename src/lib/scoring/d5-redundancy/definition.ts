// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FIT FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// D5 冗余度（加权维）：白背的上下文 + 白干的尝试。
// D4 看一共花了多少（总量），D5 看花掉的里面多少是白背/白干的（比率）。
// 重派 55% 大头——实测一次 subagent 重派是十几 turn、M 级 token 的完整子会话，
// 是最大的单点冗余；原样连发（低层重复）15%；工具调用出错（白干频率）10%；
// 两类 token 比率各 5%、熟练度 10%（项目说明相关性已删——CLAUDE.md 在提示词里，
// 指令遵循 D3.instruction 已审计遵从情况，重复评没有增量）。

import type { Band, DimensionDefinition, ScoreItemSchema } from '../core/schema';

const PROFICIENCY_BANDS: Band[] = [
  { range: '0-2', label: '严重缺陷', description: '大量轮次零进展：绕路、白干、每步看着都在动但没有实际推进' },
  { range: '3-4', label: '明显问题', description: '多条明显的无效路径：走到一半放弃、换方向重来' },
  { range: '5-6', label: '基本达成', description: '有可识别的绕路，但整体在推进' },
  { range: '7-8', label: '良好', description: '每步基本直接推进任务，少量无害的探索' },
  { range: '9-10', label: '优秀', description: '几乎每轮都有明确增量；工具返回的结果后续都真正用上了' },
];

const items: ScoreItemSchema[] = [
  { id: 'D5.tools', dimension: 'D5', name: '没用上的工具说明', scorerKind: 'rule', diagnostic: true, note: '提供了却一次都没用上的工具。只统计，不扣分（这些说明每次对话都会带上，某一次没用上不代表浪费）' },
  { id: 'D5.skills', dimension: 'D5', name: '没用上的技能', scorerKind: 'rule', diagnostic: true, note: '提供了却一次都没用上的技能。只统计，不扣分' },
  { id: 'D5.dup', dimension: 'D5', name: '重复携带的内容', scorerKind: 'baseline-compare', weight: 0.05, note: '一次请求里重复携带的相同内容' },
  { id: 'D5.stale', dimension: 'D5', name: '过期的旧结果', scorerKind: 'baseline-compare', weight: 0.05, note: '文件已经改了，旧的读取结果还留在上下文里' },
  { id: 'D5.redispatch', dimension: 'D5', name: '子任务重复派发', scorerKind: 'llm', ruleDecidable: true, weight: 0.55, note: '同一个任务被派出去几次。正文完全相同的程序直接认出，正文相近的由评审模型判断是不是同一个任务。每重复派发一次，按 50 次工具调用计' },
  { id: 'D5.repeat', dimension: 'D5', name: '相同的调用重复发', scorerKind: 'rule', weight: 0.15, note: '参数完全相同的调用连续发出 3 次以上。环境原因导致的重试不计' },
  { id: 'D5.toolErrors', dimension: 'D5', name: '工具调用出错', scorerKind: 'rule', weight: 0.10, note: '因为路径、参数写错等原因失败的调用。环境原因、被打断或被拒绝造成的不计' },
  { id: 'D5.proficiency', dimension: 'D5', name: '工作过程是否顺畅', scorerKind: 'llm', weight: 0.10, bands: PROFICIENCY_BANDS, note: '干活的过程顺不顺：有没有绕路、返工（由评审模型判断）' },
];

export const d5Redundancy: DimensionDefinition = {
  id: 'D5',
  name: '冗余度',
  english: 'Redundancy',
  role: 'weighted',
  weightInTotal: 0.15,
  items,
  aggregation: { kind: 'weighted-average' },
};
