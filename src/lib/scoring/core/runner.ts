// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 评分执行器（角色⑥）：装配 run → 执行循环 → 聚合 → 写入存储。
// 评分对象只有一个种类：run。只有一个会话的 run（solo）与有上百个会话的 run 走同一条路。
// 执行循环本体在 execute.ts；本文件只负责 IO：会话装配（assembleRunInput）、LLM 客户端 /
// 过程日志的搭建、卡的上下文摘要。
// 1. 发起会话被截断 → status:'aborted' 的卡直接返回，不写盘（也不进基线语料）
// 2. withSemantic=false 时 LLM 评分器整体 skip（不报 error，标 not-applicable）
// 3. 评审模型没有答上时：少数子项没评出来，卡照常出、记为 partial；多数没评出来这次评审判失败，
//    不出卡、不写盘（盘上原有的卡不动），把原因带回给调用方

import type { PrismaClient } from '@prisma/client';
import type { AIProviderConfig } from '@/lib/ai/analyzer';
import type { StoredRun } from '@/lib/run/run-store';
import { assembleRunInput, type RunInput } from './run-assembler';
import type { LlmClient } from './assembler/types';
import { aggregateCard, profileMatches } from './aggregator';
import { executeScorecard } from './execute';
import { JudgeJournal } from './judge-log';
import { TrackedLlmClient } from './llm';
import { CachedLlmClient, llmCacheDir } from './llm-cache';
import { scorecardStore, fileIdOfSubject, type ScorecardStore } from './store';
import type { ReviewStatus } from './review-status';
import { SCORECARD_SCHEMA, type CardOutdated, type Scorecard } from './types';
import { loadRegistry, type Registry } from '../registry';

export const SCORER_VERSION = 'v3.0';
/** LLM 评审的提示词版本（进缓存键；改提示词时升版） */
export const LLM_PROMPT_VERSION = 'run-judge-v6';
/**
 * 判定规则的版本，记在卡上。改了规则评分器（证据怎么列、怎么判）时升这一位：按旧版本算的卡
 * 打开时提示重新计算或重新评审（outdatedOf），卡本身不改写。
 */
export const RULE_ITEM_VERSION = 10;
const LLM_CONCURRENCY = 3;

export interface RunScorecardOptions {
  withSemantic?: boolean;
  provider?: AIProviderConfig;
  /** 测试注入：直接给 LLM 客户端（优先于 provider） */
  llmClient?: LlmClient;
  store?: ScorecardStore;
  registry?: Registry;
  /** 并行评审路数（子项互不依赖），默认 3 */
  llmConcurrency?: number;
  /** 进度回调（语义层逐子项推送；总数只含 LLM 子项，不必精确到秒） */
  onProgress?: (info: { done: number; total: number; current: string }) => void;
  /** 调用方已读好的 run 清单（省一次读盘）；null = 已确认不存在 */
  preloaded?: StoredRun | null;
  /** 测试注入：LLM 缓存目录 */
  cacheDir?: string;
  /** 单会话 run：同一个 taskId 有两行（捕获 / 原生）时限定评哪一行 */
  framework?: string;
  /** 调用方已经装配好的评分输入（Mate 评审与规则层共用一次装配） */
  assembled?: RunInput;
}

export type ScoreReason = 'run-not-found' | 'no-sessions' | 'review-failed' | null;

export interface ScorecardResult {
  card: Scorecard | null;
  reason: ScoreReason;
  /** 评审没有完成（reason 为 review-failed）时的说明：哪些子项没拿到结论、原因是什么 */
  reviewStatus?: ReviewStatus;
}

function contextOf(run: RunInput): NonNullable<Scorecard['context']> {
  return {
    models: [...new Set(run.sessions.flatMap(s => s.input.turns.map(t => t.model)).filter((m): m is string => m != null))].sort(),
    tools: [...new Set(run.merged.toolCalls.map(tc => tc.toolName))].sort(),
    frameworkVersion: run.sessions[0].version,
    turns: run.merged.turns.filter(t => !t.isSubagent).length,
    totalTokens: run.merged.measures.totalTokens,
  };
}

function baseCard(runId: string, run: RunInput, registry: Registry, dimensions: Scorecard['dimensions']): Scorecard {
  return {
    schemaVersion: SCORECARD_SCHEMA,
    subject: { kind: 'run', id: runId },
    taskType: run.merged.taskType,
    computedAt: new Date().toISOString(),
    status: 'completed',
    framework: { ...aggregateCard(dimensions, registry.defs), profile: registry.profile ?? null },
    dimensions,
    judgeCost: null,
    context: contextOf(run),
    meta: {
      semanticUsed: false,
      scorerVersion: SCORER_VERSION,
      rootTaskId: run.rootTaskId,
      sessionCount: run.sessions.length,
      ruleItemVersion: RULE_ITEM_VERSION,
      framework: run.sessions[0].framework,
    },
  };
}

/**
 * 缓存卡是不是按旧定义算的；null = 与现行定义一致。
 * 读缓存卡时只做判断、不改写卡：按旧定义算的卡原样展示，由页面引导用户重新计算或重新评审。
 */
export function outdatedOf(card: Scorecard, registry: Pick<Registry, 'defs' | 'scorerOf' | 'profile'>): CardOutdated | null {
  if (!profileMatches(card, registry.profile)) return 'profile';
  if (card.meta?.ruleItemVersion !== RULE_ITEM_VERSION) return 'rules';
  // 现行清单 = 定义里有评分器的子项（执行循环只算这些，卡上也只应有这些）
  const current = new Set(registry.defs.flatMap(d => d.items.filter(i => registry.scorerOf.has(i.id)).map(i => i.id)));
  const onCard = card.dimensions.flatMap(d => d.items.map(i => i.itemId));
  return onCard.length === current.size && onCard.every(id => current.has(id)) ? null : 'items';
}

/** 规则层评分：随时可重算，不调 LLM */
export async function runScorecard(
  runId: string,
  prisma: PrismaClient,
  options: RunScorecardOptions = {},
): Promise<ScorecardResult> {
  const registry = options.registry ?? (await loadRegistry());
  const assembled = options.assembled
    ? { input: options.assembled }
    : await assembleRunInput(runId, prisma, options.preloaded, options.framework);
  if ('reason' in assembled) return { card: null, reason: assembled.reason };
  const { input: run } = assembled;

  // 前置门：发起会话被截断 → 整卡出局（中止的卡不写盘、不进基线语料）
  if (run.sessions[0].input.finishReason === 'truncated') {
    const card = baseCard(runId, run, registry, []);
    return {
      card: { ...card, status: 'aborted', abortReason: 'truncated', framework: { totalScore: null, veto: null, coverage: 0, weightsUsed: {} } },
      reason: null,
    };
  }

  const executed = await executeScorecard({
    subject: { kind: 'run', id: runId }, defs: registry.defs, scorerOf: registry.scorerOf, run,
  });
  const card = baseCard(runId, run, registry, executed.dimensions);
  await (options.store ?? scorecardStore()).put(card);
  return { card, reason: null };
}

/** 完整评审：规则层之外把 LLM 子项也评了（整个 run 评审一次） */
export async function runScorecardWithLlm(
  runId: string,
  prisma: PrismaClient,
  provider: AIProviderConfig,
  options: RunScorecardOptions = {},
): Promise<ScorecardResult> {
  const registry = options.registry ?? (await loadRegistry());
  const assembled = await assembleRunInput(runId, prisma, options.preloaded, options.framework);
  if ('reason' in assembled) return { card: null, reason: assembled.reason };
  const { input: run } = assembled;
  if (run.sessions[0].input.finishReason === 'truncated') return runScorecard(runId, prisma, { ...options, registry });

  // 过程日志（可维护性）：真实 provider 路径逐 attempt 落盘请求/响应（claude-jsonl
  // 格式，可导入分析）；注入 client 的测试路径不落盘。创建失败返回 null，绝不阻断评分
  const journal = options.llmClient
    ? null
    // 日志目录名用落盘文件名同款的转义（run id 里的冒号不能进目录名）
    : JudgeJournal.create(fileIdOfSubject({ kind: 'run', id: runId }), { model: provider.model, concurrency: options.llmConcurrency ?? LLM_CONCURRENCY, scorerVersion: SCORER_VERSION, withSemantic: true });
  const llm: LlmClient = options.llmClient ?? new TrackedLlmClient(provider, journal ?? undefined, runId);
  const cached = new CachedLlmClient(llm, options.cacheDir ?? llmCacheDir(), LLM_PROMPT_VERSION);

  const executed = await executeScorecard({
    subject: { kind: 'run', id: runId }, defs: registry.defs, scorerOf: registry.scorerOf, run,
    llm: cached, journal: journal ?? undefined, concurrency: options.llmConcurrency ?? LLM_CONCURRENCY, onProgress: options.onProgress,
  });
  // 评审模型没有答上：盘上原有的卡不动，这次评审不出卡
  if (executed.review.outcome === 'failed') {
    return { card: null, reason: 'review-failed', reviewStatus: executed.review };
  }
  const completedAt = new Date().toISOString();
  const card = baseCard(runId, run, registry, executed.dimensions);
  card.computedAt = completedAt;
  card.judgeCost = { calls: executed.judgeCalls, tokens: executed.judgeTokens };
  card.review = { reviewer: 'llm', tool: llm.model, completedAt, durationMs: executed.durationMs, outcome: executed.review.outcome };
  card.meta = {
    ...card.meta!, semanticUsed: true,
    ...(journal ? { judgeLogFile: journal.file } : {}),
    llmReview: { promptVersion: LLM_PROMPT_VERSION, cacheHits: cached.hits },
  };
  await (options.store ?? scorecardStore()).put(card);
  return { card, reason: null, reviewStatus: executed.review };
}
