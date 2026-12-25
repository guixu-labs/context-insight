// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 子任务重复派发（候选复核）。两次派发是不是把同一个任务又派了一遍，看交给子代理的正文：
//   正文完全相同——规则能直接判断的事实，程序直接计为重复；
//   正文不相同但内容相近——是不是同一个任务要看意思（重做、补做、换了做法，还是换了任务），
//   程序把这样的配对挑出来交给评审模型判断，再按「同一个任务被派出去几次」换算成分数。
// 没有需要判断的配对时，这一项由规则直接出结果，不调用评审模型。

import type { AssembledInput } from '../core/assembler/types';
import type { ScoreItemSchema } from '../core/schema';
import type { SubItemResult } from '../core/types';
import { notApplicable, okResult, ev, round2 } from '../core/scorer';
import {
  CandidateReviewScorer, candidateOf, clipText,
  type CandidateReviewGuide, type CandidateReviewPlan, type LocateCandidate, type ReviewCandidate, type ReviewFinding,
} from '../core/candidate-review';
import { isNotAgentFailure, parseDispatches, redispatchClusters, sameText, similarDispatchPairs, type DispatchCall, type DispatchPair } from '../core/loop-detect';

// 派发 ≥2 记 簇长−1（首个不算；不要求连续——隔了一阵再把同一件事派出去，就是重派）。
// 一次重派背后是十几 turn、M 级 token 的完整子会话，记 50 次调用当量：
// rate = 重派×50 ÷ 总调用，×10 线性扣——一次就显著、五次见底；环境类重试豁免。
const SUBAGENT_EQUIVALENT = 50;
/** 交给评审模型的配对上限：按相似度从高到低取 */
const PAIR_CAP = 80;
const DIFF_LINES = 12;
const DIFF_LINE_KEEP = 220;

const GUIDE: CandidateReviewGuide = {
  title: '判断两次派发是不是同一个任务',
  intro: '下面是程序挑出来的配对：同一类子代理收到过的、任务正文不相同但内容相近的两次派发。请逐组判断它们是不是同一个任务。',
  rules: [
    '要做的事情相同，或者后一次是把前一次重做、补做、换一种做法再做一遍，都算同一个任务。',
    '任务是什么以正文为准，标题只是摘要。标题相同或只差一个词、正文只有参数不同的，通常是同一个任务。',
    '两次的产出写到不同的目录或分支（比如 branch-2、branch-3），是有意做出几份不同的结果，不算同一个任务。',
    '按轮次推进的工作，每一轮有各自要做的事（第 1 轮分析、第 2 轮分析，第 3 轮验证、第 5 轮验证）：即使说明的写法一样，也是不同的事，不算同一个任务。只有后一次正文写明是把前一次没完成或没做好的事再做一遍，才算。',
    '后一次在前一次的基础上提出了新的要求、改动了任务内容，或者两次做的是不同的部分，不算同一个任务。',
    '判断时以列出的不同之处为准。拿不准的 same 填 false。',
    'why 用一句话写这两次派发分别要做什么。',
  ],
  fields: 'same 填 true（同一个任务）或 false（不是）',
  example: '"index":1,"same":true,"why":"两次都是对同一份设计文档做第 1 轮评审，要求相同"',
  outputRule: '每一组都要输出一次结论，是同一个任务的 same 填 true，不是的填 false',
  docName: 'redispatch-candidates.md',
};

interface RedispatchPlan extends CandidateReviewPlan {
  /** 全部工具调用数（重复派发的比例按它算） */
  calls: number;
  dispatches: DispatchCall[];
  pairs: DispatchPair[];
}

const linesOf = (d: DispatchCall): string[] =>
  (d.prompt || d.desc).split(/\r?\n|。(?=.)/).map(l => l.trim()).filter(Boolean);

/** 两次派发正文的不同之处。两段正文大部分是相同的背景说明，只把各自独有的行列出来，评审模型才看得出差别在哪 */
export function dispatchDiff(a: DispatchCall, b: DispatchCall): string {
  const la = linesOf(a);
  const lb = linesOf(b);
  const unmatched = (x: string[], y: string[]): string[] => {
    const left = new Map<string, number>();
    for (const l of y) left.set(l, (left.get(l) ?? 0) + 1);
    const out: string[] = [];
    for (const l of x) {
      const n = left.get(l) ?? 0;
      if (n > 0) left.set(l, n - 1);
      else out.push(l);
    }
    return out;
  };
  const onlyA = unmatched(la, lb);
  const onlyB = unmatched(lb, la);
  const shared = la.length - onlyA.length;
  const list = (title: string, lines: string[]): string => (lines.length === 0 ? `${title}：无\n` : `${title}：\n${lines.slice(0, DIFF_LINES).map(l => `- ${clipText(l, DIFF_LINE_KEEP)}`).join('\n')}${lines.length > DIFF_LINES ? `\n- …另有 ${lines.length - DIFF_LINES} 行` : ''}\n`);
  return [
    `先派出的：第 ${a.call.turnIndex} 轮，标题「${a.desc || '无'}」，正文约 ${la.length} 行`,
    `后派出的：第 ${b.call.turnIndex} 轮，标题「${b.desc || '无'}」，正文约 ${lb.length} 行`,
    `两段正文有 ${shared} 行相同。${onlyA.length + onlyB.length === 0 ? '其余各行相同，只是顺序不同。' : '不同的是：'}`,
    ...(onlyA.length + onlyB.length === 0 ? [] : [list('只在先派出的正文里有的行', onlyA) + list('只在后派出的正文里有的行', onlyB)]),
  ].join('\n');
}

function redispatchPlan(input: AssembledInput): RedispatchPlan {
  const dispatches = parseDispatches(input.toolCalls);
  const pairs = similarDispatchPairs(dispatches).sort((a, b) => b.similarity - a.similarity).slice(0, PAIR_CAP);
  const exact = redispatchClusters(dispatches, sameText).reduce((n, c) => n + c.dispatches.length - 1, 0);
  const candidates: ReviewCandidate[] = pairs.map((p, i) => ({
    index: i + 1,
    turnIndex: p.b.call.turnIndex,
    ownTurnIndex: p.b.call.ownTurnIndex,
    sessionId: p.b.call.sessionId,
    toolName: p.b.call.toolName,
    text: dispatchDiff(p.a, p.b),
  }));
  return {
    calls: input.toolCalls.length,
    dispatches,
    pairs,
    context: [
      `这次运行共派出 ${dispatches.length} 个子任务。正文完全相同的重复派发程序已经直接认出 ${exact} 次，不在下面的候选里。`,
      '每组候选列出先、后两次派发的标题，以及两段正文里各自独有的行（相同的行不列出）。',
    ].join('\n'),
    candidates,
  };
}

/** 同一个任务被派出几次 → 这一项的结果（重复次数、得分、证据） */
/** 同一个任务被派出几次 → 这一项的结果（重复次数、得分、证据） */
function redispatchResult(def: ScoreItemSchema, calls: number, dispatches: DispatchCall[], same: (a: DispatchCall, b: DispatchCall) => boolean, reviewed: boolean): SubItemResult {
  let repeats = 0;
  let exempted = 0;
  const evidence: SubItemResult['evidence'] = [];
  for (const cluster of redispatchClusters(dispatches, same)) {
    for (let i = 1; i < cluster.dispatches.length; i++) {
      if (isNotAgentFailure(cluster.dispatches[i - 1].call)) { exempted++; continue; }
      repeats++;
    }
    evidence.push(ev(cluster.dispatches[1].call.turnIndex,
      `${cluster.name} 重复派发 ${cluster.dispatches.length} 次：${cluster.dispatches.map(d => d.desc.slice(0, 20)).join(' / ')}`.slice(0, 140)));
  }
  const rate = (repeats * SUBAGENT_EQUIVALENT) / calls;
  const score = round2(Math.max(0, 1 - rate * 10));
  return okResult(def, {
    value: repeats,
    unit: 'redispatches',
    score,
    formula: `同一个任务重复派发 ${repeats} 次${reviewed ? '（正文完全相同的，加上评审模型判断为同一个任务的）' : ''}，每次按 ${SUBAGENT_EQUIVALENT} 次工具调用计，占全部 ${calls} 次调用的 ${Math.round(rate * 1000) / 10}% → 得分 ${Math.round(score * 100)} 分${exempted > 0 ? `（另有 ${exempted} 次是前一次因环境问题失败后的重新派发，不计）` : ''}`,
    evidence: evidence.slice(0, 8),
    note: repeats > 0 ? '重复派发一次的代价很大：被派出去的子任务会完整地再跑一遍' : undefined,
  });
}

export class RedispatchScorer extends CandidateReviewScorer {
  readonly id = 'D5.redispatch';
  readonly guide = GUIDE;
  protected emptyNote(input: AssembledInput): string {
    return input.toolCalls.length === 0 ? '没有工具调用，无法评判' : '没有派出子任务';
  }
  plan(input: AssembledInput): RedispatchPlan {
    return redispatchPlan(input);
  }
  /** 没有需要评审模型判断的配对时，只按正文完全相同的重复派发出结果 */
  decide(input: AssembledInput, def: ScoreItemSchema, plan: CandidateReviewPlan): SubItemResult | undefined {
    const { dispatches, pairs } = plan as RedispatchPlan;
    if (dispatches.length === 0) return notApplicable(def, this.emptyNote(input), { naKind: 'absent' });
    if (pairs.length === 0) return redispatchResult(def, input.toolCalls.length, dispatches, sameText, false);
    return undefined;
  }
  settle(def: ScoreItemSchema, plan: CandidateReviewPlan, findings: ReviewFinding[], locate: LocateCandidate): SubItemResult {
    const { calls, dispatches, pairs } = plan as RedispatchPlan;
    const judged = new Map<number, { pair: DispatchPair; why: string }>();
    for (const f of findings) {
      if (f.facts['same'] !== true && !f.confirmed) continue;
      const cand = candidateOf(f, plan.candidates);
      if (!cand || judged.has(cand.index)) continue;
      judged.set(cand.index, { pair: pairs[cand.index - 1], why: f.why });
    }
    const confirmed = [...judged.values()].map(j => j.pair);
    const same = (a: DispatchCall, b: DispatchCall): boolean => sameText(a, b) || confirmed.some(p => (p.a === a && p.b === b) || (p.a === b && p.b === a));
    const result = redispatchResult(def, calls, dispatches, same, judged.size > 0);
    if (judged.size === 0) return result;
    const reviewed = [...judged.entries()].map(([index, j]) => ({
      ...locate(plan.candidates[index - 1], { turn: j.pair.b.call.turnIndex, sessionId: j.pair.b.call.sessionId }),
      label: `第 ${j.pair.a.call.turnIndex} 轮与第 ${j.pair.b.call.turnIndex} 轮的派发是同一个任务：${j.why}`,
      group: '评审模型判断为同一个任务的派发',
    }));
    return { ...result, evidence: [...reviewed, ...result.evidence].slice(0, 12) };
  }
}
