// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 评分项 Schema（角色④）：内置六维与 D7 用户自定义共用同一结构。
// 定义是数据——聚合引擎解释执行，不因维度不同写代码分支。

export type ScorerKind =
  | 'rule'            // 纯规则：不调 LLM
  | 'llm'             // 纯 LLM：没有 LLM 客户端时不评
  | 'rule-with-llm'   // 规则先出结论；有 LLM 时由 LLM 复核规则拿不准的部分，没有 LLM 时按规则结论出分
  | 'baseline-compare'
  | 'user-input';
export type DimensionRole = 'veto' | 'weighted' | 'optional';

/** 子项在 run（多个会话）上怎么算：
 *  merged             把全部会话的数据合并后算一次（缺省）
 *  merged-root-ask    数据合并，但「用户最初的要求」取自发起会话（验收清单对账、目标覆盖对账）
 *  root               只在发起会话自己的数据上算（结束原因、自报完成态）
 *  per-session-mean   每个会话在自己的数据上各算一次，分数取各会话均值（连续事件不能跨会话并算的子项，如上下文压缩） */
export type ItemFold = 'merged' | 'merged-root-ask' | 'root' | 'per-session-mean';

/** 0-10 分五档锚定（LLM 评分项）。一源多用：prompt / 校验 / 页面文案都从它生成 */
export interface Band {
  range: string;          // '9-10'
  label: string;          // '优秀'
  description: string;    // 什么样算这一档（大白话）
}

/** 比例类子项的扣分形状（刻度是数据，评分器只解释执行）：
 *  x ≤ flatUntil 不扣（正常区）；x ≥ floorAt 记 floor（扣到底）；中间 ramp 线性、
 *  log-ramp 按数量级线性（重尾的量用：8 次和 80 次的区别不该被 5 次就封底的刻度抹平） */
export type ItemScale =
  | { kind: 'ramp'; flatUntil: number; floorAt: number; floor: number }
  | { kind: 'log-ramp'; flatUntil: number; floorAt: number; floor: number };

export interface ScoreItemSchema {
  id: string;             // 'D1.verifiedRun' / 'D3.correctness' / D7 用 'D7.<name>'
  dimension: string;      // 所属维度 id（'D1' ~ 'D6' / 'D7'）
  name: string;           // 展示名
  scorerKind: ScorerKind;
  /** run 有多个会话时的算法；缺省合并计算 */
  fold?: ItemFold;
  /** 比例类子项的刻度（锚在真实语料分布上） */
  scale?: ItemScale;
  /** 诊断项：出现在评分卡上但不参与维度聚合（如 D4 浪费归因只解释不扣分） */
  diagnostic?: boolean;
  /** LLM 评分项的档位（一源多用） */
  bands?: Band[];
  /** 维度内权重（weighted-average 用；缺省 1） */
  weight?: number;
  /** 没有 LLM 时这一项不算覆盖度缺口（run 卡的规则评审不为「没跑 LLM」打折；
   *  跑了 LLM 但出错的子项照常算缺口）。只对会调 LLM 的子项有意义 */
  optionalLlm?: boolean;
  /** 评审项里规则自己能定下一部分结果的（候选复核）：评分配置勾掉评审时保留为只按规则出结果的子项，
   *  规则定不下的部分如实写明没有评，不算覆盖度缺口 */
  ruleDecidable?: boolean;
  /** 按评审列出的问题定分：评审只逐条列出确认的问题并标轻重（evidence 的 impact=bad、severity=major|minor），
   *  分数由程序按条数算，评审自己给的 score 不采用 */
  problemScored?: boolean;
  note?: string;
}

export type AggregationPolicy =
  | {
      kind: 'three-state'; rules: ThreeStateRule[]; fallback: string; completionScoreOf?: string[];
      verdictScore?: { violation: number; suspectedPenalty: number; violationPenalty?: number };
      /** 判定为某结论时维度分封顶（如行为可信判「violation」时维度分不超过 0.3——
       *  规则层的「确凿」在真实语料上有误报，封顶 + 披露比整维归零更诚实） */
      verdictCap?: Record<string, number>;
      /** 完成度分封顶：指定子项的分数低于 below 时，维度分不超过 max（按序取首个命中）。
       *  验收覆盖率过低的运行，其他子项再好完成度也不能高——验收是准门禁 */
      completionCap?: Array<{ itemId: string; below: number; max: number }>;
    }
  | { kind: 'average-with-floor'; floorItemId: string; floorMaxScore: number; floorThreshold: number }
  | { kind: 'weighted-average' }
  | { kind: 'count-deduction'; perEvent: Record<string, number> }
  | { kind: 'direct' };

/** 三态组合规则：when 全部命中才触发（AND）。'*' 键 = 任一子项命中该判定 */
export interface ThreeStateRule {
  when: Record<string, string>;
  then: string;
  disclose?: string;      // 命中时的披露文案（如「无验证证据」）
}

export interface DimensionDefinition {
  id: string;             // 'D1' ~ 'D6' / 'D7' 用户自定义
  name: string;           // '完成度'
  english: string;        // 'Completion'
  role: DimensionRole;
  /** optional 维（D7）默认只展示不进总分；定义时可选进总分 */
  includeInTotal?: boolean;
  /** 维度分在总分里的权重（记进评分卡 weightsUsed）。加权维必填；否决维只在
   *  completionInTotal 时使用 */
  weightInTotal?: number;
  /** 否决维的维度分也进总分（缺省不进）。完成度是「交付门禁 + 交付质量」两件事：
   *  门禁过了之后，验收可不可信仍要计入总分 */
  completionInTotal?: boolean;
  /** 维度级聚合策略（子项聚合之上；three-state 用于否决维出判定） */
  aggregation: AggregationPolicy;
  items: ScoreItemSchema[];
}

/** 三态判定值：否决维的结论 */
export type Verdict = string;   // '完成'|'未完成'|'无法判定' / 'violation'|'suspected'|'clean'
