// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.


// 工具调用的错误：轮级摘要、逐会话计数、消息速览、查询条件。
// 成败的判断和错误类别的定义在 ingest/tool-outcome 里，这里只做汇总，不自己判断。

import { codexExecFailureEvidenceOf } from '@/lib/tool-conventions';
import { CLEARED_RESULT_PREFIX, isUnfinishedState } from '@/lib/ingest/tool-outcome/resolve';
import { exitHeadCodeOf, terminalErrorReasonOf } from '@/lib/ingest/tool-outcome/evidence';
import { TOOL_OUTCOME_QUERY_OR, type ToolCallErrorQueryItem } from '@/lib/ingest/tool-outcome/harness-markers';
import { SHELL_SIGNAL_QUERY_TERMS } from '@/lib/ingest/tool-outcome/shell-signals';
import { isFailureState, outcomeOfStoredCall } from '@/lib/ingest/tool-outcome/resolve';

export type { ToolCallErrorType } from '@/lib/ingest/tool-outcome/types';
export { blameOfErrorType } from '@/lib/ingest/tool-outcome/types';
export type { ToolCallBlame, ToolCallOutcome, ToolCallOutcomeBasis, ToolCallOutcomeStatus } from '@/lib/ingest/tool-outcome/types';
export { isFailureState, isUnfinishedState, resolveToolOutcome, outcomeOfStoredCall, CLEARED_RESULT_PREFIX } from '@/lib/ingest/tool-outcome/resolve';

/** 轮级摘要明细类型（闭集）：cancelled / failed / interrupted 为工具调用没做成；
 *  skill_fail 为技能调用失败；model_truncated 为模型输出截断。工具输出截断不是错误，
 *  不进本摘要——它由 tool-output-truncation 单点在工具行与 Skills 逐次调用上单独承载。
 *  疑似失败的调用不算错误，也不进本摘要。 */
export type ToolCallDigestDetailType =
  | 'cancelled' | 'failed' | 'interrupted' | 'skill_fail' | 'model_truncated';

export interface ToolCallErrorItem {
  toolName: string
  argsJson?: string | null | undefined
  resultJson?: string | null | undefined
  state: string
  errorType?: string | null | undefined
  errorMessage?: string | null | undefined
  turn?: { sessionId: string; turnIndex: number }
}

export interface SkillEventErrorItem {
  skillName: string
  eventType: string
  success: boolean
  errorMessage?: string | null | undefined
  turn?: { sessionId: string; turnIndex: number }
}

export interface ErrorSummary {
  total: number
  cancelled: number
  failed: number
  /** 超时、被用户中止、被运行环境打断的调用，计入 total */
  interrupted: number
  skillFail: number
  /** 模型输出被 max_tokens 截断（finishReason = length / max_tokens），计入 total */
  modelOutputTruncated: number
  details: Array<{ toolName: string; type: ToolCallDigestDetailType }>
}

/** 轮级摘要（服务端预算，Overview 消费）：计数与 details 与
 *  summarizeToolCallErrors 同源同口径，另带错误消息提取（60 字符内）与技能
 *  失败消息——消费方不再需要 resultJson 原文（18MB 级载荷不进 Overview 响应）。
 *  载体名沿用 errorDigest（线上与离线导出档案的既定字段）。 */
export interface TurnErrorDigest extends ErrorSummary {
  messages: Array<{ toolName: string; message: string }>
  skillMessages: Array<{ skillName: string; message: string }>
}

/** 错误行查询条件（Prisma OR 分支）——错误摘要 digest / 工具矩阵错误行 / 资产页
 *  错误计数共用。
 *  state/errorType 是主判条件；resultJson 文本分支是为了取回按旧规则导入的行
 *  （当时没有记录类别，结论要从原文重新得出），其中的 startsWith 条件对应只在
 *  结果开头才成立的形态。取回的行再经 toolCallErrorKind 判断。 */
type ToolCallErrorQueryOrItem =
  | { state: { in: string[] } }
  | { errorType: { not: null } }
  | ToolCallErrorQueryItem;

export const TOOL_CALL_ERROR_QUERY_OR: ToolCallErrorQueryOrItem[] = [
  { state: { in: ['error', 'failed'] } },
  { errorType: { not: null } },
  { resultJson: { contains: '<tool_use_error>' } },
  { resultJson: { startsWith: 'Exit code' } },
  // 命令超时、被用户中止的说明写在结果末尾的 <shell_metadata> 里，不在开头
  { resultJson: { contains: '<shell_metadata>' } },
  // 按旧规则导入的行没有记录类别，失败只能从输出内容看出：按内容特征取回，再由 toolCallErrorKind 判断
  ...SHELL_SIGNAL_QUERY_TERMS.map(contains => ({ resultJson: { contains } })),
  { resultJson: { contains: 'exec_command failed:' } },
  { resultJson: { contains: 'failed to parse function arguments' } },
  ...TOOL_OUTCOME_QUERY_OR,
];

/** Completion reasons which indicate that the model output was cut short. */
const TRUNCATED_FINISH_REASONS = new Set(['length', 'max_tokens']);

/** finishReason 是否表示模型输出被截断（轮是否有摘要信号的预判用） */
export function isModelOutputTruncated(finishReason: string | null | undefined): boolean {
  return finishReason != null && TRUNCATED_FINISH_REASONS.has(finishReason)
}

/** 一次调用的结论：failed（失败）/ interrupted（超时、被中止、被打断）/
 *  suspected（疑似失败，没有确认）/ cancelled（旧规则下的取消）/ null（正常或没有结果）。 */
export type ToolCallErrorKind = 'failed' | 'cancelled' | 'interrupted' | 'suspected';

/** 单次工具调用的成败判断（summarize / count / tool-stats / 展示层共用）。
 *  行上记录了导入时的结论就直接采用；没有记录的旧数据按原文重新判断。 */
export function toolCallErrorKind(
  tc: { toolName?: string; argsJson?: string | null | undefined; resultJson?: string | null | undefined; state?: string; errorType?: string | null | undefined; errorMessage?: string | null | undefined },
): ToolCallErrorKind | null {
  const outcome = outcomeOfStoredCall(tc);
  if (outcome == null) return null;
  if (outcome.status === 'suspected') return 'suspected';
  if (outcome.errorType === 'interrupted' || outcome.errorType === 'user_declined'
    || outcome.errorType === 'timeout') return 'interrupted';
  const r = tc.resultJson ?? '';
  if (r.includes('<tool_use_error>') && r.includes('Cancelled')) return 'cancelled';
  return 'failed';
}

type ToolCallOutcomeRow = {
  toolName?: string;
  argsJson?: string | null | undefined;
  resultJson?: string | null | undefined;
  state?: string | null;
  errorType?: string | null | undefined;
  errorMessage?: string | null | undefined;
};

/** 工具调用在页面上的六种显示：
 *  failed           失败，来源记录的
 *  failed_inferred  失败，根据结果内容判断的
 *  interrupted      超时、被中止、被拒绝，没有做完
 *  suspected        疑似失败
 *  no_result        没有结果：调用发出后没等到结果，或没有留下正文
 *  cleared          结果正文已被清除，无法判断 */
export type ToolCallOutcomeView = 'failed' | 'failed_inferred' | 'interrupted' | 'suspected' | 'no_result' | 'cleared' | 'ok';

export function toolCallOutcomeView(tc: ToolCallOutcomeRow): ToolCallOutcomeView {
  if (isUnfinishedState(tc.state)) return 'no_result';
  const outcome = outcomeOfStoredCall(tc);
  if (outcome != null) {
    if (outcome.status === 'suspected') return 'suspected';
    if (outcome.errorType === 'interrupted' || outcome.errorType === 'user_declined' || outcome.errorType === 'timeout') {
      return 'interrupted';
    }
    return isFailureState(tc.state) ? 'failed' : 'failed_inferred';
  }
  const text = tc.resultJson ?? '';
  if (text.trim() === '') return 'no_result';
  if (text.startsWith(CLEARED_RESULT_PREFIX)) return 'cleared';
  return 'ok';
}

/** 工具调用错误消息提取（60 字符内，读侧速览）：resultJson 原文里的框架形态
 *  的（claude 壳 / codex 派生失败 / 退出码精炼 `exit N: 原因`——含原因行的
 *  蒸馏口径）优先，持久化 errorMessage（错误语义通道修复后的行语义齐全）
 *  兜底——线上（服务端 digest）与离线导出（客户端原文计算）共用同一实现。 */
export function toolCallErrorMessage(tc: { errorMessage?: string | null; resultJson?: string | null }): string {
  const r = tc.resultJson ?? '';
  if (r.includes('<tool_use_error>')) {
    return r.replace(/.*<tool_use_error>/, '').replace(/<\/tool_use_error>.*/, '').substring(0, 60);
  }
  const failure = codexExecFailureEvidenceOf(r);
  if (failure != null) return failure.evidence.substring(0, 60);
  const headCode = exitHeadCodeOf(r);
  if (headCode != null && headCode !== 0) {
    const reason = terminalErrorReasonOf(r);
    return reason != null ? `exit ${headCode}: ${reason}`.substring(0, 60) : `exit ${headCode}`;
  }
  const pm = (tc.errorMessage || '').match(/(?:Exit code|Process exited with code) (-?\d+)(?::\s*(.+))?/);
  if (pm != null) {
    const reason = pm[2] != null ? pm[2].trim() : '';
    return reason !== '' ? `exit ${pm[1]}: ${reason}`.substring(0, 60) : `exit ${pm[1]}`;
  }
  const persisted = (tc.errorMessage || '').trim();
  return persisted !== '' ? persisted.substring(0, 60) : '';
}

export function summarizeToolCallErrors(
  toolCalls: ToolCallErrorItem[],
  skillEvents?: SkillEventErrorItem[],
  finishReason?: string | null,
): ErrorSummary {
  let failed = 0
  let cancelledCount = 0
  let interruptedCount = 0
  const details: Array<{ toolName: string; type: ToolCallDigestDetailType }> = []

  for (const tc of toolCalls) {
    const kind = toolCallErrorKind(tc)
    if (kind === 'cancelled') {
      cancelledCount++
      details.push({ toolName: tc.toolName, type: 'cancelled' })
    } else if (kind === 'interrupted') {
      interruptedCount++
      details.push({ toolName: tc.toolName, type: 'interrupted' })
    } else if (kind === 'failed') {
      failed++
      details.push({ toolName: tc.toolName, type: 'failed' })
    }
  }

  let skillFail = 0
  if (skillEvents) {
    for (const se of skillEvents) {
      if (!se.success && se.errorMessage) {
        skillFail++
        details.push({ toolName: se.skillName, type: 'skill_fail' })
      }
    }
  }

  const truncated = isModelOutputTruncated(finishReason) ? 1 : 0
  if (truncated) details.push({ toolName: `stop_reason=${finishReason}`, type: 'model_truncated' })

  return {
    total: cancelledCount + failed + interruptedCount + skillFail + truncated,
    cancelled: cancelledCount,
    failed,
    interrupted: interruptedCount,
    skillFail,
    modelOutputTruncated: truncated,
    details,
  }
}

/** 轮级摘要组装单点：服务端 collector（includeErrorDigest）、离线导出内核与
 *  客户端原文回退三路共用——计数 / 明细 / 消息提取逐值同口径（parity 由
 *  IT 锁）。toolCalls 须带 resultJson（服务端只对查询条件取回的调用携带原文，
 *  未取回的调用两项判别恒为空，结果等价）。没有任何要提示的信号 → null。 */
export function buildTurnErrorDigest(
  toolCalls: ToolCallErrorItem[],
  skillEvents?: SkillEventErrorItem[],
  finishReason?: string | null,
): TurnErrorDigest | null {
  const summary = summarizeToolCallErrors(toolCalls, skillEvents, finishReason)
  if (summary.total === 0) return null
  return {
    ...summary,
    messages: toolCalls
      .map(tc => ({ toolName: tc.toolName, message: toolCallErrorMessage(tc) }))
      .filter(m => m.message !== ''),
    skillMessages: (skillEvents ?? [])
      .filter(se => !se.success && se.errorMessage != null)
      .map(se => ({ skillName: se.skillName, message: se.errorMessage!.substring(0, 60) })),
  }
}

export function countToolCallErrors(
  toolCalls: ToolCallErrorItem[],
  skillEvents?: SkillEventErrorItem[],
): Map<string, { count: number; firstTurnIndex: number | null }> {
  const map = new Map<string, { count: number; firstTurnIndex: number | null }>()

  for (const tc of toolCalls) {
    if (toolCallErrorKind(tc) != null && toolCallErrorKind(tc) !== 'suspected' && tc.turn?.sessionId) {
      const sid = tc.turn.sessionId
      const entry = map.get(sid) ?? { count: 0, firstTurnIndex: null }
      entry.count++
      if (entry.firstTurnIndex === null || tc.turn.turnIndex < entry.firstTurnIndex) {
        entry.firstTurnIndex = tc.turn.turnIndex
      }
      map.set(sid, entry)
    }
  }

  if (skillEvents) {
    for (const se of skillEvents) {
      if (!se.success && se.errorMessage && se.turn?.sessionId) {
        const sid = se.turn.sessionId
        const entry = map.get(sid) ?? { count: 0, firstTurnIndex: null }
        entry.count++
        if (entry.firstTurnIndex === null || se.turn.turnIndex < entry.firstTurnIndex) {
          entry.firstTurnIndex = se.turn.turnIndex
        }
        map.set(sid, entry)
      }
    }
  }

  return map
}
