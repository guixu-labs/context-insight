// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// Mate Agent 评审：规则层子项由代码直算，LLM 子项交给本机的 claude / opencode 读材料来判，
// 两部分合并成同一张卡、落在同一位置。评审的是整个 run：
// 材料目录的根部是发起会话按维度切好的数据，sessions/ 下是其余会话各自的完整数据
//（先看清单，再按需翻）；每个维度起一个 agent 进程。评审说明用 GUIDE.md。
// 本文件依赖 mate-agent 执行器（node:child_process），不进浏览器侧的出口。

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { loadRegistry, type Registry } from '../registry';
import { DIM_NAMES, readGuide, type MateAgentTool } from '../mate-agent/runner';
import { exportMaterial, safeId } from '../mate-agent/material';
import { mergeMateCard } from '../mate-agent/coerce';
import { runMateAgentOrchestrated, type OrchestrateProgress } from '../mate-agent/orchestrate';
import { assembleRunInput, type RunInput, type RunSession } from './run-assembler';
import { outdatedOf, runScorecard, RULE_ITEM_VERSION, SCORER_VERSION, type ScorecardResult } from './runner';
import { reaggregateWith } from './aggregator';
import { reviewStatusOf, usesLlm } from './review-status';
import type { ReviewErrorKind } from './review-error';
import { CandidateReviewScorer, findingsFromMate, renderReviewDoc } from './candidate-review';
import { inputForItem } from './execute';
import { scorecardStore, type ScorecardStore } from './store';
import { readScorecard } from './subject-id';
import type { Scorecard, SubItemResult } from './types';
import type { MateAgentParsed } from '../mate-agent/coerce';
import { splitChecklist } from './judge';

export interface RunMateReviewOptions {
  store?: ScorecardStore;
  onProgress?: (p: OrchestrateProgress) => void;
  /** 同时评审的维度数；不传时用编排里的默认值（见 MATE_DIMENSION_CONCURRENCY） */
  concurrency?: number;
  /** 测试注入：材料根目录 */
  rootDir?: string;
  /** 单会话 run：同一个 taskId 有两行（捕获 / 原生）时限定评哪一行 */
  framework?: string;
  /** 只评这几个维度。盘上已有一张评审过的卡时是补评：其余维度沿用卡上已有的评审结论；
   *  盘上没有评审过的卡时其余维度的评审子项保持「需要运行评审」 */
  dimensions?: string[];
}

export interface RunMateReviewResult extends ScorecardResult {
  /** 评审失败的维度及原因；失败的维度里 LLM 子项保持「无法评判」 */
  failures: Record<string, string>;
}

/**
 * 评审员没有给出结论的子项（评审缺口）记成「没评出来」：所在维度有失败说明的，原因取那条说明
 * （连不上、被拒绝、格式不合要求按维度失败的归因），这样页面上看得到是哪一类原因、为什么。
 * 规则自己定下结果的子项和评审员明确判「不适用」的不在此列。只看这次要评的维度（active）。
 */
export function markReviewGaps(
  card: Scorecard,
  defs: Registry['defs'],
  active: (dimensionId: string) => boolean,
  failures: Record<string, string>,
  failureKinds: Record<string, ReviewErrorKind>,
): Scorecard {
  const kindOf = new Map<string, ReviewErrorKind>();
  const gapItemIds = new Set<string>();
  for (const def of defs) {
    if (!active(def.id)) continue;
    for (const itemDef of def.items) {
      if (!usesLlm(itemDef)) continue;
      const result = card.dimensions.find(d => d.dimensionId === def.id)?.items.find(i => i.itemId === itemDef.id);
      if (result?.status === 'not-applicable' && result.naKind === 'gap') {
        gapItemIds.add(itemDef.id);
        if (failures[def.id]) kindOf.set(def.id, failureKinds[def.id] ?? 'internal');
      }
    }
  }
  if (gapItemIds.size === 0) return card;
  const marked: Scorecard = {
    ...card,
    dimensions: card.dimensions.map(d => ({
      ...d,
      items: d.items.map(item => gapItemIds.has(item.itemId)
        ? { ...item, status: 'error', naKind: undefined, error: { kind: kindOf.get(d.dimensionId) ?? 'format', message: failures[d.dimensionId] ?? '评审员没有对这一项给出结论' } }
        : item),
    })),
  };
  return reaggregateWith(marked, defs);
}

/** 失败明细的一句话：维度名：原因；没有失败返回空串 */
export function mateFailureNote(failures: Record<string, string>): string {
  const notes = Object.values(failures).map(v => v.trim()).filter(Boolean);
  // 各维度栽在同一个原因上（额度用完、CLI 不可用这类）时只说一遍，不按维度重复五次
  if (notes.length === 0) return '';
  if (new Set(notes).size === 1) return notes[0];
  return Object.entries(failures).map(([k, v]) => `${DIM_NAMES[k] ?? k}：${v}`).join('；');
}

/** 其余会话的材料：每个会话一个子目录（同名文件），外加一份清单 */
async function exportOtherSessions(run: RunInput, prisma: PrismaClient, rootDir: string): Promise<{ sessionsDir: string; dirOf: Map<string, string> }> {
  const sessionsDir = path.join(rootDir, 'sessions');
  await fs.mkdir(sessionsDir, { recursive: true });
  const exported: Array<{ session: RunSession; dir: string }> = [];
  for (const session of run.sessions.slice(1)) {
    const { dir } = await exportMaterial(session.taskId, prisma, session.framework, { rootDir: sessionsDir });
    exported.push({ session, dir });
  }
  const dirOf = new Map<string, string>();
  const lines = ['# 其余会话', '', `这次运行共 ${run.sessions.length} 个会话。发起会话的材料在上一级目录；下表是其余会话，各在自己的子目录里（文件名相同：session.json / turns.jsonl / toolcalls.jsonl），轮次序号是该会话自己的。`, ''];
  for (const { session, dir } of exported) {
    const dirName = path.basename(path.dirname(dir));
    dirOf.set(dirName, session.taskId);
    const first = session.input.userMessages[0]?.text.replace(/\s+/g, ' ').slice(0, 200) ?? '（无用户消息）';
    lines.push(`- ${dirName}：${session.name ?? session.nodeId ?? '会话'}（${session.nodeId ? `节点 ${session.nodeId}，` : ''}${session.input.turns.filter(t => !t.isSubagent).length} 轮）`);
    lines.push(`  - 子目录：${path.relative(rootDir, dir)}`);
    lines.push(`  - 收到的任务：${first}`);
  }
  await fs.writeFile(path.join(sessionsDir, 'index.md'), `${lines.join('\n')}\n`, 'utf-8');
  return { sessionsDir, dirOf };
}

/** 卡上按候选复核方式评的子项（规则筛候选、本机 Agent 判断、程序汇总） */
function candidateReviewers(registry: Pick<Registry, 'scorerOf'>): CandidateReviewScorer[] {
  return [...registry.scorerOf.values()].filter((x): x is CandidateReviewScorer => x instanceof CandidateReviewScorer);
}

/**
 * 候选复核子项并入卡：规则自己能定下结果的（没有候选、事实已经足够）直接用规则的结果；
 * agent 给了结论的，按它的证据由程序汇总；agent 没有评的保持合并的结果（评审缺口）。
 */
export function applyCandidateReviews(
  card: Scorecard,
  mateParsed: MateAgentParsed,
  run: RunInput,
  registry: Pick<Registry, 'defs' | 'scorerOf'>,
  ctx: { dirOf: Map<string, string>; rootTaskId: string },
): Scorecard {
  const dirNameOf = (sessionId?: string): string | undefined => (sessionId == null || sessionId === ctx.rootTaskId
    ? undefined
    : [...ctx.dirOf.entries()].find(([, taskId]) => taskId === sessionId)?.[0] ?? sessionId);
  const locate = (cand: { turnIndex: number; ownTurnIndex?: number; sessionId?: string } | null, fallback: { turn: number | null; sessionId?: string }) => ({
    turnIndex: cand ? cand.ownTurnIndex ?? cand.turnIndex : fallback.turn,
    member: dirNameOf(cand ? cand.sessionId : fallback.sessionId),
  });
  const mateItems = new Map((mateParsed.dimensions ?? []).flatMap(d => (d.items ?? []).map(i => [i.itemId, i] as const)));
  const settledOf = new Map<string, SubItemResult>();
  for (const reviewer of candidateReviewers(registry)) {
    const def = registry.defs.find(d => d.id === reviewer.id.split('.')[0])?.items.find(i => i.id === reviewer.id);
    if (!def) continue;
    const input = inputForItem(def.fold, run);
    const plan = reviewer.plan(input);
    const decided = reviewer.decide(input, def, plan);
    const mateItem = mateItems.get(reviewer.id);
    if (decided) settledOf.set(reviewer.id, decided);
    else if (mateItem) {
      const findings = findingsFromMate(mateItem.evidence ?? [], session => ctx.dirOf.get(session) ?? (session ? ctx.rootTaskId : undefined));
      settledOf.set(reviewer.id, reviewer.settle(def, plan, findings, locate));
    }
  }
  if (settledOf.size === 0) return card;
  const replaced: Scorecard = {
    ...card,
    dimensions: card.dimensions.map(d => ({
      ...d,
      items: d.items.map(i => {
        const settled = settledOf.get(i.itemId);
        return settled ? { ...i, ...settled, sessions: undefined } : i;
      }),
    })),
  };
  return reaggregateWith(replaced, registry.defs);
}

/** 交给评审员的验收清单：程序整理的验收条件按固定编号列出 */
export function renderAcceptanceChecklist(acceptance: string): string {
  const items = splitChecklist(acceptance);
  return `# 验收条件（程序从派发给各任务的任务说明里整理，共 ${items.length} 条）\n\n${items.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n`;
}

export async function runScorecardWithMate(
  runId: string,
  prisma: PrismaClient,
  tool: MateAgentTool,
  options: RunMateReviewOptions = {},
): Promise<RunMateReviewResult> {
  const registry = await loadRegistry();
  const assembled = await assembleRunInput(runId, prisma, undefined, options.framework);
  if ('reason' in assembled) return { card: null, reason: assembled.reason, failures: {} };
  const { input: run } = assembled;

  // 规则层是确定性的：盘上有按现行定义算的规则卡（没评审过）就直接用。没有的话现算一份，
  // 但不单独落盘——盘上的卡只在这次评审评成（全部或部分）之后、由合并后的卡整体替换；评审失败时盘上的卡原样不动
  const store = options.store ?? scorecardStore();
  const cached = await readScorecard(store, runId, options.framework);
  // 卡上记的会话类型与本行是否相符，readScorecard 已经按 runId 里的会话类型和 ?framework= 判过
  const upToDate = (c: Scorecard) => c.meta?.scorerVersion === SCORER_VERSION && c.status !== 'aborted' && outdatedOf(c, registry) === null;
  // 补评：只评其中几个维度，其余维度沿用盘上那张评审过的卡上的结论。那张卡必须还是按现行定义
  // 算的（规则或子项清单变了，旧结论对不上新的子项，只能整次重评）
  const partial = options.dimensions?.length ? options.dimensions : null;
  const base = partial && cached?.review && upToDate(cached)
    ? cached
    : cached && !cached.review && upToDate(cached)
      ? cached
      : null;
  const rule = base
    ? { card: base, reason: null }
    : await runScorecard(runId, prisma, { store, registry, assembled: run, persist: false });
  // 补评的底是评审过的卡；没有可补的卡时 options.dimensions 只是限定这次评哪几个维度
  const supplement = base?.review != null;
  const kept = supplement ? new Map(base!.dimensions.map(d => [d.dimensionId, d])) : null;
  if (!rule.card || rule.card.status === 'aborted') return { ...rule, failures: {} };

  const rootDir = options.rootDir ?? path.join(os.tmpdir(), 'context-mate-agent', `run-${safeId(runId)}-${Date.now()}`);
  let dirOf = new Map<string, string>();
  let sessionsDir = '';
  if (run.sessions.length > 1) {
    const exported = await exportOtherSessions(run, prisma, rootDir);
    dirOf = exported.dirOf;
    sessionsDir = exported.sessionsDir;
  }
  try {
    // 候选复核子项：候选清单写进各自维度的材料目录，agent 给出的证据在合并后由程序汇总（applyCandidateReviews）
    const active = (id: string): boolean => !options.dimensions || options.dimensions.includes(id.split('.')[0]);
    const activeDefs = registry.defs.filter(d => active(d.id));
    const reviewers = candidateReviewers(registry).filter(r => active(r.id));
    const plans = new Map(reviewers.map(r => [r.id, r.plan(run.merged)] as const));
    const candidateCounts = Object.fromEntries([...plans].filter(([, p]) => p.candidates.length > 0).map(([id, p]) => [id, p.candidates.length]));
    const dirNameOf = (sessionId?: string): string | undefined => (sessionId == null || sessionId === run.rootTaskId
      ? undefined
      : [...dirOf.entries()].find(([, taskId]) => taskId === sessionId)?.[0] ?? sessionId);
    const sessionNameOf = (sessionId?: string): string => (dirNameOf(sessionId) ? `sessions/${dirNameOf(sessionId)}` : '发起会话');

    const reviewed = await runMateAgentOrchestrated(
      run.rootTaskId,
      prisma,
      {
        tool,
        framework: run.sessions[0].framework,
        concurrency: options.concurrency,
        candidateCounts,
        defs: activeDefs,
        guide: await readGuide(),
        rootDir,
        materialNote: sessionsDir
          ? `\n\n这次运行共 ${run.sessions.length} 个会话。本目录下的 sessions/ 是其余会话的材料（sessions/index.md 是清单），每个子目录是一份同样格式的 session.json / turns.jsonl / toolcalls.jsonl。你评审的是整个运行：完成证据、行为、产出都可以在任何一个会话里，先看清单再按需去读。evidence 里的证据不在发起会话时，写上 session（子目录名）。`
          : undefined,
        // 每个维度的材料目录里放该维度的候选清单，以及一个指向其余会话材料的入口（符号链接；放不下就给一份路径清单）
        extraMaterial: async dir => {
          // 程序从任务说明里整理出了验收条件时，把固定编号的清单交给评审员：验收清单的来源和条数由程序定，
          // 不让评审员每次自己去找（两次评审找到不同的声明，可判条数和分数就跟着变）
          const acceptance = run.merged.workflowDecl?.acceptance;
          if (acceptance && path.basename(dir).startsWith('D1')) {
            await fs.writeFile(path.join(dir, 'acceptance-checklist.md'), renderAcceptanceChecklist(acceptance), 'utf-8');
          }
          for (const reviewer of reviewers) {
            if (path.basename(dir).startsWith(reviewer.id.split('.')[0])) {
              await fs.writeFile(path.join(dir, reviewer.guide.docName), renderReviewDoc(reviewer.guide, plans.get(reviewer.id)!, sessionNameOf), 'utf-8');
            }
          }
          if (!sessionsDir) return;
          const link = path.join(dir, 'sessions');
          try {
            await fs.symlink(sessionsDir, link, 'dir');
          } catch {
            await fs.writeFile(path.join(dir, 'sessions.md'), `其余会话的材料在：${sessionsDir}（清单：${path.join(sessionsDir, 'index.md')}）\n`, 'utf-8');
          }
        },
      },
      options.onProgress,
    );

    const completedAt = new Date().toISOString();
    const previous = kept ? base!.review!.dimensions ?? {} : {};
    let card: Scorecard = applyCandidateReviews(
      mergeMateCard(rule.card, reviewed.parsed, registry.defs, {}, { reviewer: 'mate', tool, completedAt, durationMs: reviewed.totalMs }),
      reviewed.parsed,
      run,
      registry,
      { dirOf, rootTaskId: run.rootTaskId },
    );
    // 补评：没有评的维度整块换回卡上原来的结果（合并时这些维度的评审子项会被记成「没有给出结论」）
    if (kept) card = { ...card, dimensions: card.dimensions.map(d => (active(d.dimensionId) ? d : kept.get(d.dimensionId) ?? d)) };
    // Mate 给的证据：session 是材料里的子目录名 → 换回会话；没写 = 发起会话
    card.dimensions = card.dimensions.map(d => ({
      ...d,
      items: d.items.map(item => (item.evidence?.length ?? 0) === 0 ? item : {
        ...item,
        evidence: item.evidence.map(e => ({ ...e, member: e.member ? dirOf.get(e.member) ?? e.member : run.rootTaskId })),
      }),
    }));
    // 评审员没给结论的子项记成「没评出来」（原因取所在维度的失败说明），各维度分与总分随之重算
    card = markReviewGaps(card, registry.defs, d => active(d), reviewed.failures, reviewed.failureKinds);
    card.meta = { ...card.meta, semanticUsed: true, scorerVersion: SCORER_VERSION, ruleItemVersion: RULE_ITEM_VERSION, rootTaskId: run.rootTaskId, sessionCount: run.sessions.length, framework: run.sessions[0].framework };
    // 这次评审评成了没有，与直连评审同一个口径：需要评审员下结论的子项里，没拿到结论的不少于拿到结论的，
    // 这次评审不能代表这个运行——不出卡、不写盘，原因带回给调用方；少数没拿到的照常出卡，记为只完成了一部分
    // 补评时结论看整张卡（没评的维度沿用上次的结论）；否则只看这次评的维度
    const statusDefs = kept ? registry.defs : activeDefs;
    const reviewStatus = reviewStatusOf(statusDefs, card.dimensions, null);
    if (reviewStatus.outcome === 'failed') {
      return { card: null, reason: 'review-failed', reviewStatus, failures: reviewed.failures };
    }
    // 每个维度各自评成了没有，记在卡上：下次只补评没评成的维度
    const dimensionOutcomes = Object.fromEntries(activeDefs.map(def => [
      def.id,
      { outcome: reviewStatusOf([def], card.dimensions, null).outcome, completedAt },
    ]));
    if (card.review) {
      card.review = { ...card.review, outcome: reviewStatus.outcome, dimensions: { ...previous, ...dimensionOutcomes } };
    }
    await store.put(card);
    return { card, reason: null, failures: reviewed.failures, reviewStatus };
  } finally {
    // rootDir 本次自建（未注入）时清理，与会话数无关：单会话（solo）评审同样由
    // exportMaterial 建出 run-<id>-<ts>/<safeId(taskId)>/ 两层目录，不删会逐步累积
    if (!options.rootDir) await fs.rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
