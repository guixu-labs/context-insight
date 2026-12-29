// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0.
// Please refer to the License for details on how to use this software in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root directory of the software for the full text of the License.

// 一次评审到底评成了没有。
// 子项出错时评分器把它记成 error、流程继续，这是为了让一个子项的失败不拖垮其他子项；
// 但一张卡不能因此就把「评审模型根本没答上」说成「这个运行得了多少分」。这里把一次评审里
// 评审模型的调用逐项记下来，评完以后给这次评审下一个结论：
//   completed = 需要评审模型下结论的子项都拿到了结论；
//   partial   = 一部分没拿到，出错的不到一半，卡照常出，没评出来的项记在卡上；
//   failed    = 出错的不少于拿到结论的，这次评审不能代表这个运行，不出卡。
// 调用记录同时管一件事：评审模型一次都没答上、又连续失败时，后面的调用不再发。
// 地址写错、服务没起来这类情况，第一次就能看出来，不必让每个子项各等一次超时。

import type { JudgeCallMeta, LlmClient } from './assembler/types';
import type { DimensionDefinition, ScoreItemSchema } from './schema';
import type { DimensionResult, SubItemResult } from './types';
import { LlmChannelError } from './llm';
import { REVIEW_ERROR_TEXT, type ChannelErrorKind, type ReviewErrorKind } from './review-error';
export { incompleteDimensionsOf } from './review-dimensions';

/** 会调用评审模型的子项类型 */
const LLM_KINDS = new Set<string>(['llm', 'rule-with-llm']);

export function usesLlm(def: Pick<ScoreItemSchema, 'scorerKind'>): boolean {
  return LLM_KINDS.has(def.scorerKind);
}

/** 评审模型一次都没答上时，连续失败这么多次就不再往下发 */
const STOP_AFTER_CONSECUTIVE_FAILURES = 3;

export interface ItemCalls {
  /** 发出的调用次数 */
  calls: number;
  ok: number;
  failed: number;
  /** 失败的调用按原因计数 */
  failedKinds: Partial<Record<ChannelErrorKind, number>>;
}

/**
 * 评审模型的调用记录：包在评审模型客户端外面，按子项记每次调用成功还是失败、失败的原因；
 * 一次都没成功而又连续失败到 STOP_AFTER_CONSECUTIVE_FAILURES 次时，后面的调用直接报错、不再发出。
 */
export class ReviewCallLedger {
  readonly client: LlmClient;
  private readonly items = new Map<string, ItemCalls>();
  private readonly failedKinds: Partial<Record<ChannelErrorKind, number>> = {};
  private consecutiveFailures = 0;
  private okTotal = 0;
  private failedTotal = 0;
  private lastFailure: { kind: ChannelErrorKind; message: string } | null = null;
  /** 停止发后续调用的说明；没有停过为 null */
  stopped: string | null = null;

  constructor(inner: LlmClient) {
    this.client = {
      model: inner.model,
      complete: async (system: string, user: string, meta: JudgeCallMeta = { dimensionId: '?', itemId: '?', itemName: '?' }) => {
        const record = this.recordOf(meta.itemId);
        record.calls++;
        if (this.stopped) {
          this.countFailure(record, this.lastFailure!);
          throw new Error(this.stopped);
        }
        try {
          const r = await inner.complete(system, user, meta);
          record.ok++;
          this.okTotal++;
          this.consecutiveFailures = 0;
          return r;
        } catch (err) {
          const kind = err instanceof LlmChannelError ? err.kind : 'unreachable';
          const message = err instanceof Error ? err.message : String(err);
          this.countFailure(record, { kind, message });
          throw err;
        }
      },
    };
  }

  private recordOf(itemId: string): ItemCalls {
    let record = this.items.get(itemId);
    if (!record) {
      record = { calls: 0, ok: 0, failed: 0, failedKinds: {} };
      this.items.set(itemId, record);
    }
    return record;
  }

  private countFailure(record: ItemCalls, failure: { kind: ChannelErrorKind; message: string }): void {
    record.failed++;
    record.failedKinds[failure.kind] = (record.failedKinds[failure.kind] ?? 0) + 1;
    this.failedKinds[failure.kind] = (this.failedKinds[failure.kind] ?? 0) + 1;
    this.failedTotal++;
    this.lastFailure = failure;
    this.consecutiveFailures++;
    if (this.okTotal === 0 && this.consecutiveFailures >= STOP_AFTER_CONSECUTIVE_FAILURES && !this.stopped) {
      this.stopped = `评审模型一次都没有答上，后面的调用没有再发。最后一次的错误：${failure.message}`;
    }
  }

  /** 一个子项的调用情况；没有调用过返回 null */
  callsOf(itemId: string): ItemCalls | null {
    return this.items.get(itemId) ?? null;
  }

  /** 一个出错的子项最可能的原因：先看评审模型的调用，调用都成功（或者没有发出调用）而出错的，是回答的格式或评分程序的问题 */
  errorKindOf(itemId: string): ReviewErrorKind {
    const record = this.items.get(itemId);
    if (!record) return 'internal';
    if (record.failed > 0) {
      const [kind] = Object.entries(record.failedKinds).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))[0] as [ChannelErrorKind, number];
      return kind;
    }
    return record.ok > 0 ? 'format' : 'internal';
  }

  summary(): { calls: number; ok: number; failed: number; failedKinds: Partial<Record<ChannelErrorKind, number>> } {
    return { calls: this.okTotal + this.failedTotal, ok: this.okTotal, failed: this.failedTotal, failedKinds: { ...this.failedKinds } };
  }
}

export interface ReviewFailure {
  itemId: string;
  label: string;
  kind: ReviewErrorKind;
  message: string;
}

export interface ReviewStatus {
  outcome: 'completed' | 'partial' | 'failed';
  /** 需要评审模型下结论的子项数：规则自己定不下、材料也不是不适用 */
  modelItems: number;
  /** 其中拿到结论的子项数 */
  judged: number;
  /** 没拿到结论的子项 */
  failures: ReviewFailure[];
  /** 评审模型的调用统计 */
  calls: { calls: number; ok: number; failed: number; failedKinds: Partial<Record<ChannelErrorKind, number>> };
}

/** 子项的结论是不是评审模型给的：需要评审模型的子项里，排除了规则自己定下的结果和「材料不适用」 */
function needsModel(def: ScoreItemSchema, result: SubItemResult | undefined): boolean {
  if (!usesLlm(def)) return false;
  return result?.status !== 'not-applicable' || result.naKind === 'gap';
}

/** 给一次评审下结论。ledger 传 null 表示这次没有评审模型的调用记录（没有评审模型） */
export function reviewStatusOf(defs: DimensionDefinition[], dimensions: DimensionResult[], ledger: ReviewCallLedger | null): ReviewStatus {
  const failures: ReviewFailure[] = [];
  let modelItems = 0;
  for (const def of defs) {
    const dim = dimensions.find(d => d.dimensionId === def.id);
    for (const itemDef of def.items) {
      const result = dim?.items.find(i => i.itemId === itemDef.id);
      if (!needsModel(itemDef, result)) continue;
      modelItems++;
      if (result?.status === 'error') {
        failures.push({ itemId: itemDef.id, label: itemDef.name, kind: result.error?.kind ?? 'internal', message: result.error?.message ?? '评分器异常' });
      }
    }
  }
  const judged = modelItems - failures.length;
  const outcome = failures.length === 0 ? 'completed' : failures.length >= judged ? 'failed' : 'partial';
  return { outcome, modelItems, judged, failures, calls: ledger?.summary() ?? { calls: 0, ok: 0, failed: 0, failedKinds: {} } };
}

/** 没拿到结论的子项按原因归并：连不上评审模型 17 项、评审模型的回答不符合要求的格式 1 项 */
export function describeFailures(failures: ReviewFailure[]): string {
  const byKind = new Map<ReviewErrorKind, number>();
  for (const f of failures) byKind.set(f.kind, (byKind.get(f.kind) ?? 0) + 1);
  return [...byKind.entries()].map(([kind, n]) => `${REVIEW_ERROR_TEXT[kind]} ${n} 项`).join('、');
}

/** 评审没有完成时的说明（命令行报错、页面上的评审失败提示共用） */
export function reviewFailureMessage(status: ReviewStatus): string {
  const counts = new Map<ReviewErrorKind, number>();
  for (const f of status.failures) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const example = top ? status.failures.find(f => f.kind === top[0]) : undefined;
  const detail = example ? `。其中一条错误（${example.label}）：${example.message}` : '';
  return `评审没有完成：需要评审模型下结论的 ${status.modelItems} 个子项里有 ${status.failures.length} 个没有拿到结论。原因：${describeFailures(status.failures)}${detail}`;
}

/** 评审只完成了一部分时的说明：哪几项没评出来、为什么 */
export function reviewPartialNote(status: ReviewStatus): string {
  const parts = status.failures.map(f => `${f.label}（${REVIEW_ERROR_TEXT[f.kind]}）`);
  return `有 ${status.failures.length} 个子项没有评出来：${parts.join('、')}。这些项不出分，总分按已评出的部分折算；重新评审会再评一次这些项。`;
}
