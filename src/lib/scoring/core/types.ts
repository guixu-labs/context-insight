// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 评分卡类型（角色④产出）：列表结构，不写死维度——新维度 = dimensions 多一个元素。
// 评分对象（subject）是一等概念：会话卡与 run 卡同一张卡结构，差别只在对象种类、
// 装配器备的料和维度定义集；聚合器 / 存储 / 呈现对两者一视同仁。

import type { DimensionRole } from './schema';
import type { ReviewErrorKind } from './review-error';

export const SCORECARD_SCHEMA = 'workflow-scorecard@3' as const;
/** 上一代卡（只有 sessionId、隐含会话对象）：读时归一为 subject = session，盘上文件不动 */
export const LEGACY_SCORECARD_SCHEMA = 'workflow-scorecard@2' as const;

/** 评分对象：session 的 id 是 Prisma 行 id（不是 taskId），run 的 id 是 runId */
export type ScoreSubject =
  | { kind: 'session'; id: string }
  | { kind: 'run'; id: string };

export type ScoreSubjectKind = ScoreSubject['kind'];

/** 缓存卡按旧定义算的原因：rules = 判定规则版本不同；items = 子项清单不同（新增或下线了子项）；profile = 评分模板不同 */
export type CardOutdated = 'rules' | 'items' | 'profile';

export interface Evidence {
  /** 证据所在轮的序号：在该证据所属会话内的序号（run 卡上与 member 一起定位） */
  turnIndex: number | null;
  label: string;
  /** 证据来自哪个会话（taskId）——run 里任何一个会话都可能是证据来源 */
  member?: string;
  quote?: string;
  /** 疑似点人工复核结果：problem = 确认有问题（扣分），fine = 确认没问题（出疑似池） */
  adj?: 'problem' | 'fine';
  /**
   * 证据倾向：good = 做得好（加分依据），bad = 确凿的问题（扣分依据），
   * suspect = 疑似的问题（只披露、不扣分，等人工确认）——展示分组用，不填为中性
   */
  impact?: 'good' | 'bad' | 'suspect';
  /** 证据归类名：同一类的证据在页面上归成一组 */
  group?: string;
  /** 判定依据：这条证据是怎么判出来的（实际路径、与工作目录的关系等） */
  detail?: string;
}

export interface SubItemResult {
  itemId: string;
  label: string;
  status: 'ok' | 'not-applicable' | 'error';
  /** 原始值：比率 / 次数 / 分数（0-10）/ 判定串——按子项类型而异 */
  value?: number | string | boolean;
  unit?: string;
  /** 归一化分（0-1）；verdict 型子项没有 */
  score?: number | null;
  /** 基线对比分（0-1，方向感知位置分）；双轨显示：绝对值与对比分并排 */
  baselineScore?: number | null;
  verdict?: string;       // '完成'|'未完成'|'无法判定' / 'violation'|'suspected'|'clean' / 子项中间判定
  formula?: string;       // 账本原则：可展开复算
  evidence: Evidence[];
  attribution?: Array<{ label: string; tokens?: number; pct?: number }>;
  note?: string;
  /** na 归因（覆盖度口径）：absent = 材料客观缺失（评过了，结论是不适用——不进覆盖度）；
   * gap = 评审缺口（未开启 LLM 评审 / Mate 未给出——拉低覆盖度）。缺省按 note 归类 */
  naKind?: 'absent' | 'gap';
  /** 出错的原因：评审模型没答上（连不上、超时、被拒绝、没有正文）、回答的格式不合要求、评分程序自己出错 */
  error?: { message: string; kind?: ReviewErrorKind };
  /** 疑似人工复核态（adjudicate 覆盖层写入）：pending=待确认（先不扣分），problem=确认有问题（扣分），fine=全部排除 */
  adjState?: 'pending' | 'problem' | 'fine';
  /** 子项有效分（0-1，展示层「得分/满分」用）：数值分优先，判定型按三态口径折算，扣分制按费率算；聚合不读它 */
  effScore?: number | null;
  /** 该子项在维度内的加权占比（仅加权维的计分子项有）；展示层据此算「这一项让总分少了几分」 */
  weightInDim?: number;
  /** 逐条材料的结果（LLM 子项用：每条候选的结论与材料指纹），跨次评审据此比对结论
   *  翻转——只比材料没变的候选，材料变了的结论不同不算模型不稳 */
  cases?: Array<{ key: string; outcome: string; material: string }>;
  /** 逐会话结果（run 卡）：同一个评分器在各个会话上单独算的结果——看这一项是哪几个
   *  会话拉低的。只在各会话结果不一样时出现；数值型子项才有 */
  sessions?: Array<{
    taskId: string;
    value?: number | string | boolean;
    score?: number | null;
    verdict?: string;
    status: 'ok' | 'not-applicable';
  }>;
}

export interface DimensionResult {
  dimensionId: string;
  name: string;
  english: string;
  custom?: boolean;        // D7 用户自定义
  role: DimensionRole;
  status: 'scored' | 'not-applicable' | 'error';
  score?: number | null;   // 0-1；否决维无分数
  verdict?: string;        // 否决维三态
  disclose?: string;       // 命中披露文案（如「无验证证据」）
  items: SubItemResult[];
}

export interface Scorecard {
  schemaVersion: typeof SCORECARD_SCHEMA;
  /** 评分对象。会话卡是存量（跃迁前每个会话各一张）；现在只产出 run 卡——只有一个会话的
   *  run（solo）也是 run 卡 */
  subject: ScoreSubject;
  /** 任务分类：取发起会话的分类 */
  taskType: 'operator' | 'general' | 'unknown';
  computedAt: string;
  /** 发起会话被截断 → aborted：整卡出局，不写盘 */
  status: 'completed' | 'aborted';
  abortReason?: 'truncated';
  framework: {
    totalScore: number | null;
    veto: { triggered: boolean; reasons: string[] } | null;
    /** 覆盖度折扣 = 已评项 / 应评项（not-applicable 与 error 都不入分子） */
    coverage: number;
    /** 未覆盖清单（读时 deriveItemScores 盖章，与 coverage 同口径）：应评子项里 status 非 ok 的「itemId label」串；满覆盖为空数组 */
    coverageGap?: string[];
    weightsUsed: Record<string, number>;
    /** 口径快照：生效的评分配置 profile（null = 默认口径）；旧缓存卡无此字段按默认显示 */
    profile?: { id: string; name: string } | null;
  };
  dimensions: DimensionResult[];
  /** 这张卡按旧定义算的原因（读卡时现算，不落盘）：rules = 判定规则版本不同；items = 子项清单不同；
   *  profile = 评分模板不同；null = 与现行定义一致 */
  outdated?: CardOutdated | null;
  judgeCost: { calls: number; tokens: number } | null;
  /** 最近一次评审盖章：谁评的、评完时刻、耗时。规则层重算与旧缓存卡无此字段（呈现层按「确定性层」显示） */
  review?: {
    reviewer: 'llm' | 'mate';
    /** llm：判卷模型名；mate：claude / opencode */
    tool?: string;
    completedAt: string;
    durationMs?: number;
    /** 这次评审评成了没有：completed = 需要评审的子项都拿到了结论；partial = 有一部分没拿到（见各子项的 error / not-applicable）。
     *  多数没拿到评审直接判失败、不出卡，所以卡上不会出现 failed */
    outcome?: 'completed' | 'partial';
    /** 每个维度各自评成了没有。再次评审时如果只补评其中几个维度，其余维度的记录原样保留 */
    dimensions?: Record<string, { outcome: 'completed' | 'partial' | 'failed'; completedAt: string }>;
  } | null;
  /** 概要：对象身份信息（模型/工具/版本等）——不参与任何评分，跨对象对比时的参考上下文；
   *  run 卡 = 全部会话的模型并集与全 run 合计（轮次/token） */
  context?: {
    models: string[];
    tools: string[];
    frameworkVersion: string | null;
    turns: number;
    totalTokens: number;
  };
  meta?: {
    semanticUsed: boolean; scorerVersion: string; judgeLogFile?: string;
    /** 发起会话的 taskId（用户最初的要求所在；完成度里「只看发起会话」的子项评的是它） */
    rootTaskId?: string;
    /** run 里的会话数 */
    sessionCount?: number;
    /** 装配本卡时用的会话 framework。solo run 同一 taskId 可能两行（原生 / -proxy 捕获），
     *  `solo:<taskId>` 缓存键与 framework 无关——读缓存时凭它判本行是否被别行卡命中 */
    framework?: string;
    /** run 卡完整评审的盖章：提示词版本、缓存命中数 */
    llmReview?: { promptVersion: string; cacheHits: number };
    /** 算这张卡时用的判定规则版本；与现行版本不同时这张卡按旧定义算的（见卡上的 outdated） */
    ruleItemVersion?: number;
  };
}
