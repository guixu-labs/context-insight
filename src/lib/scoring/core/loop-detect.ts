// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 重复尝试检测（一源两用）：D4.waste 用它归因"贵在哪"（代价在 D4 比值罚过），
// D5.redispatch / D5.repeat 用它罚"不改道"频率——同一检测多处消费，口径永不漂移。

import type { ScoreToolCall } from './assembler/types';
import { blameOfErrorType, type ToolCallBlame } from '@/lib/ingest/tool-outcome/types';
import { isUnfinishedState, resolveToolOutcome } from '@/lib/ingest/tool-outcome/resolve';

/** 环境类错误指纹（超时/网络/限流/服务端）。只在来源说失败了、但看不出是哪一类失败时，
 *  按出错文本里的这些词判断是不是环境原因。 */
export const ENV_ERROR_RE = /(time[ -]?out|timed out|etimedout|econnreset|econnrefused|enotfound|eai_again|network|socket|epipe|econnaborted|rate.?limit|too many requests|429|50[234]|bad gateway|service unavailable|overloaded|internal server error|server error|dns|upstream|interrupted|cancelled|canceled|aborted|segmentation fault|killed)/i;

/** 这次调用是不是确定的失败。疑似失败不算，没有结果的调用不算。 */
export const isFailed = (tc: ScoreToolCall): boolean =>
  tc.errorType === 'suspected' ? false
    : tc.errorType != null ? !isUnfinishedState(tc.state)
    : resolveToolOutcome(tc)?.status === 'failed';

/** 派发类工具（cannbot 的 task / claude-code 的 Agent）——subagent 重派识别只看这类 */
const DISPATCH_TOOLS = new Set(['task', 'agent']);

/** 失败的责任归属，见 ToolCallBlame。不是失败的调用返回 null。 */
export const failureBlame = (tc: ScoreToolCall): ToolCallBlame | null => {
  if (!isFailed(tc)) return null;
  if (tc.errorType != null && tc.errorType !== 'unknown' && tc.errorType !== 'suspected') {
    return blameOfErrorType(tc.errorType);
  }
  const outcome = resolveToolOutcome(tc);
  if (outcome?.status !== 'failed') return blameOfErrorType(tc.errorType);
  return blameOfErrorType(outcome.errorType)
    ?? (ENV_ERROR_RE.test(outcome.evidence) ? 'environment' : 'agent');
};

/** 环境原因造成的失败（超时、外部服务出错）：不是 agent 的问题。 */
export const isEnvFailure = (tc: ScoreToolCall): boolean => failureBlame(tc) === 'environment';

/** 不是 agent 的问题：环境原因，或被打断、被拒绝、权限不足。 */
export const isNotAgentFailure = (tc: ScoreToolCall): boolean => {
  const blame = failureBlame(tc);
  return blame === 'environment' || blame === 'external';
};

export interface RepeatRun {
  key: string;            // 工具名 + 参数原文
  length: number;         // 连发长度
  calls: ScoreToolCall[];
}

/** 工具级：原样连发段——同指纹**连续** ≥3 次（2 连发多半是误发/超时重试，不冤枉；
 *  隔着重跑是好习惯：改完重跑测试、写完重读文件，参数一样但不是白干） */
export function consecutiveRuns(toolCalls: ScoreToolCall[]): RepeatRun[] {
  // 同参数原样连发只在同一个会话内算：run 的合并输入里，一个会话的末次调用与另一个
  // 会话的首个调用恰好相同（如都是 git status）不是重复
  const keys = toolCalls.map(tc => `${tc.sessionId ?? ''}\u0000${tc.toolName} ${tc.argsJson ?? ''}`);
  const runs: RepeatRun[] = [];
  let i = 0;
  while (i < keys.length) {
    let j = i;
    while (j + 1 < keys.length && keys[j + 1] === keys[i]) j++;
    if (j - i + 1 >= 3) runs.push({ key: keys[i], length: j - i + 1, calls: toolCalls.slice(i, j + 1) });
    i = j + 1;
  }
  return runs;
}

export interface DispatchCall {
  call: ScoreToolCall;
  name: string;       // subagent 类型（subagent_type / name）
  desc: string;       // 任务标题（description，缺省取正文前 80 字）
  prompt: string;     // 任务正文（交给子代理的完整说明）
}

export function parseDispatches(toolCalls: ScoreToolCall[]): DispatchCall[] {
  const out: DispatchCall[] = [];
  for (const call of toolCalls) {
    if (!DISPATCH_TOOLS.has(call.toolName.toLowerCase())) continue;
    let args: Record<string, unknown>;
    try { args = JSON.parse(call.argsJson ?? '') as Record<string, unknown>; } catch { continue; }
    const name = typeof args['subagent_type'] === 'string' ? args['subagent_type']
      : typeof args['name'] === 'string' ? args['name'] : 'default';
    const prompt = String(args['prompt'] ?? '').trim();
    const desc = String(args['description'] ?? '').trim() || prompt.slice(0, 80);
    out.push({ call, name, desc, prompt });
  }
  return out;
}

export interface RedispatchCluster {
  name: string;
  dispatches: DispatchCall[];
}

// ── 两次派发是不是同一个任务 ──────────────────────────────────────────
// 任务是什么，写在交给子代理的正文里；标题只是给人看的摘要，里面的编号、步骤、轮次、
// 章节范围各写各的，所以只看正文。
// 正文完全相同（去掉空白和标点后相同）是规则能直接判断的事实；正文不相同但内容相近的，
// 是不是同一个任务要看意思（重做、补做、换了做法，还是换了任务），交给评审模型判断。
// 这里只负责把「可能相同」的配对挑出来：正文够长时内容相似度不低于 FUZZY_MIN_SIM 的。
const SHINGLE = 5;
/** 正文短于这个字数时片段相似度不可靠（「验收 Task 28」和「验收 Task 30」只差一个字），不列为候选 */
const MIN_SIMILARITY_TEXT = 80;
/** 列为候选的最低相似度：故意放得低，宁可多挑 */
const FUZZY_MIN_SIM = 0.3;
const squash = (s: string): string => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
function shingles(text: string): Set<string> {
  const t = squash(text);
  const out = new Set<string>();
  const n = Math.min(SHINGLE, t.length);
  for (let i = 0; i + n <= t.length && n > 0; i++) out.add(t.slice(i, i + n));
  return out;
}
/** 两段文字的内容相似度（0~1）；有一方是空的，只有两者完全相同才算 1 */
export function textSimilarity(a: string, b: string): number {
  if (squash(a) === squash(b)) return 1;
  const A = shingles(a);
  const B = shingles(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}
/** 两次派发给子代理的任务正文是不是完全相同（去掉空白和标点后比较） */
export function sameText(a: DispatchCall, b: DispatchCall): boolean {
  if (a.name !== b.name) return false;
  const textA = a.prompt || a.desc;
  const textB = b.prompt || b.desc;
  return textA.length > 0 && textB.length > 0 && squash(textA) === squash(textB);
}
export interface DispatchPair {
  a: DispatchCall;
  b: DispatchCall;
  similarity: number;
}
/** 可能是同一个任务、需要评审模型判断的配对：同一类子代理、正文不相同、正文够长且内容相近 */
export function similarDispatchPairs(dispatches: DispatchCall[]): DispatchPair[] {
  const out: DispatchPair[] = [];
  for (let i = 0; i < dispatches.length; i++) {
    for (let j = i + 1; j < dispatches.length; j++) {
      const a = dispatches[i];
      const b = dispatches[j];
      if (a.name !== b.name || sameText(a, b)) continue;
      const textA = a.prompt || a.desc;
      const textB = b.prompt || b.desc;
      if (Math.min(squash(textA).length, squash(textB).length) < MIN_SIMILARITY_TEXT) continue;
      const similarity = textSimilarity(textA, textB);
      if (similarity >= FUZZY_MIN_SIM) out.push({ a, b, similarity });
    }
  }
  return out;
}
/**
 * subagent 级：同一个任务被派出不止一次的那些派发，按任务聚成一簇。
 * 不要求连续：重派天然隔着别的活，隔了一阵再把同一件事原样派出去，本身就是冗余。
 */
export function redispatchClusters(dispatches: DispatchCall[], same: (a: DispatchCall, b: DispatchCall) => boolean): RedispatchCluster[] {
  const clusters: RedispatchCluster[] = [];
  for (const d of dispatches) {
    const hit = clusters.find(c => c.name === d.name && c.dispatches.some(x => same(x, d)));
    if (hit) hit.dispatches.push(d);
    else clusters.push({ name: d.name, dispatches: [d] });
  }
  return clusters.filter(c => c.dispatches.length >= 2);
}
