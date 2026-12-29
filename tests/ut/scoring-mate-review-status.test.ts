// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// Mate Agent 评审「评成了没有」与落盘时机（API 层验证，走 runScorecardWithMate 全链路 + 真实的卡的存储）：
// ① 规则层不单独落盘——盘上的卡只在评审评成（全部或一部分）之后由合并后的卡整体替换，评审失败时原样不动；
// ② 评成没有与直连评审同一口径：需要评审员下结论的子项里，没拿到结论的不少于拿到结论的 → 评审失败、不出卡；
//    少数没拿到 → 卡照常出、记为只完成了一部分，没评出来的子项记成 error 并标明原因。

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const TASK_ID = 'mate-status';

type Row = {
  id: string; taskId: string; framework: string; version: string | null; model: string | null;
  sourcePath: string | null; startTime: Date | null; endTime: Date | null; totalTokens: number;
  totalCost: number; totalLatencyMs: number; totalCacheReadTokens: number; label: string | null;
};

const ROW: Row = {
  id: 'row_a', taskId: TASK_ID, framework: 'opencode', version: null, model: 'some-model', sourcePath: null,
  startTime: new Date('2026-01-01T00:00:00Z'), endTime: new Date('2026-01-01T00:01:00Z'), totalTokens: 1000, totalCost: 0, totalLatencyMs: 1000, totalCacheReadTokens: 0, label: null,
};

const TURNS = [
  { id: 't0', sessionId: ROW.id, turnIndex: 0, role: 'user', agentName: null, isSubagent: false, subagentSessionId: null, contentSummary: null, content: '实现登录功能并跑通测试', totalTokens: 10, inputTokens: 10, inputMessagesTokens: 10, latencyMs: 1, createdAt: null, createdAt_ts: null, model: ROW.model },
  { id: 't1', sessionId: ROW.id, turnIndex: 1, role: 'assistant', agentName: null, isSubagent: false, subagentSessionId: null, contentSummary: null, content: '已完成', totalTokens: 10, inputTokens: 10, inputMessagesTokens: 10, latencyMs: 1, createdAt: null, createdAt_ts: null, model: ROW.model },
];

const fakePrisma = {
  session: { findMany: vi.fn(), findFirst: vi.fn() },
  turn: { groupBy: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
  toolCall: { findMany: vi.fn() },
  skillEvent: { findMany: vi.fn(), findFirst: vi.fn() },
  execution: { findMany: vi.fn() },
  interactionBridge: { findMany: vi.fn() },
};
vi.mock('@/lib/db', () => ({ prisma: fakePrisma }));

// 假 CLI：spawn 按维度吐出评审 JSON，不触本机 claude / opencode
const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({ spawn: (...a: unknown[]) => spawnMock(...a), spawnSync: vi.fn() }));

const handlers = await import('@/lib/observe/run-handlers/scorecard');
const { runScorecard } = await import('@/lib/scoring');
const { runScorecardWithMate } = await import('@/lib/scoring/core/run-mate');
const { setMateToolCommand } = await import('@/lib/scoring/mate-agent/cli');
const { loadRegistry } = await import('@/lib/scoring/registry');
const { usesLlm, incompleteDimensionsOf } = await import('@/lib/scoring/core/review-status');
const { scorecardStore } = await import('@/lib/scoring/core/store');

type Card = import('../../src/lib/scoring/core/types').Scorecard;

const REGISTRY = await loadRegistry();
/** 内置定义里需要评审员下结论的子项（按维度） */
const LLM_ITEMS = REGISTRY.defs.flatMap(d => d.items.filter(i => i.scorerKind === 'llm').map(i => ({ dim: d.id, id: i.id })));

let tmpDir: string;
let scoreDir: string;
let runsDir: string;

const RUN_ID = `solo:${TASK_ID}`;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-mate-status-'));
  scoreDir = path.join(tmpDir, 'scorecards');
  runsDir = path.join(scoreDir, 'runs');
  process.env.SCORING_DATA_DIR = scoreDir;
  process.env.SCORING_BASELINE_DIR = path.join(tmpDir, 'baselines');
  process.env.SCORING_ADJUDICATION_DIR = path.join(tmpDir, 'adjudications');
  process.env.MATE_AGENT_LOG_DIR = path.join(tmpDir, 'mate-logs');
  setMateToolCommand('claude', 'fake-claude');

  fakePrisma.session.findMany.mockImplementation(async (args: { where: { taskId: { in: string[] } } }) => [ROW].filter(r => args.where.taskId.in.includes(r.taskId)));
  fakePrisma.session.findFirst.mockImplementation(async (args: { where: { taskId: string } }) => (args.where.taskId === TASK_ID ? ROW : null));
  fakePrisma.turn.groupBy.mockImplementation(async () => [{ sessionId: ROW.id, _count: { _all: TURNS.length }, _max: { contextWindowPct: 40 } }]);
  fakePrisma.turn.findMany.mockImplementation(async () => TURNS);
  fakePrisma.toolCall.findMany.mockImplementation(async () => []);
  fakePrisma.skillEvent.findMany.mockResolvedValue([]);
  fakePrisma.skillEvent.findFirst.mockResolvedValue(null);
  fakePrisma.turn.findFirst.mockResolvedValue(null);
  fakePrisma.execution.findMany.mockResolvedValue([]);
  fakePrisma.interactionBridge.findMany.mockResolvedValue([]);
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(scoreDir, { recursive: true, force: true });
  spawnMock.mockReset();
});

const fakeChild = (stdoutText: string, code = 0) => ({
  stdout: { on: (_ev: string, cb: (d: Buffer) => void) => { if (stdoutText) cb(Buffer.from(stdoutText)); } },
  stderr: { on: () => {} },
  on: (ev: string, cb: (...a: unknown[]) => void) => { if (ev === 'close') setTimeout(() => cb(code), 1); },
  kill: () => {},
});

const dimOf = (args: string[]) => /只评审 (D\d)/.exec(String(args[1]))?.[1] ?? '?';

/** 评审员对维度 dim 的回答：本轮要评的子项都给 8 分；omit 里的子项不给结论 */
const answerFor = (dim: string, omit: ReadonlySet<string> = new Set()) => JSON.stringify({
  dimensionId: dim,
  items: LLM_ITEMS.filter(x => x.dim === dim && !omit.has(x.id)).map(x => ({ itemId: x.id, score: 8, note: '看过材料', evidence: [] })),
});

const judgeAnswering = (omit: ReadonlySet<string> = new Set()) => (_cmd: string, args: string[]) => fakeChild(answerFor(dimOf(args), omit));

/** 评审员进程出错退出，输出里是模型服务的错误 */
const judgeQuotaOut = () => fakeChild('{"type":"error","error":{"type":"provider.quota","message":"Free usage limit reached"}}', 1);

const judgeGarbage = () => fakeChild('Error: Reached max turns (60)');

const onDisk = (): string | null => {
  if (!fs.existsSync(runsDir)) return null;
  const files = fs.readdirSync(runsDir);
  return files.length === 0 ? null : fs.readFileSync(path.join(runsDir, files[0]!), 'utf-8');
};

const itemOf = (card: Card, itemId: string) => card.dimensions.flatMap(d => d.items).find(i => i.itemId === itemId)!;

/** 卡上需要评审员下结论的子项（评出来了的 + 没评出来的），按定义数；给了维度只数这一维 */
const modelItemsOnCard = (card: Card, dim?: string) => REGISTRY.defs
  .filter(d => dim == null || d.id === dim)
  .flatMap(d => d.items)
  .filter(def => usesLlm(def))
  .filter(def => ['ok', 'error'].includes(itemOf(card, def.id).status)).length;

describe('Mate 评审：评成了没有', () => {
  it('评审员对本轮每个评审子项都给了结论 → 这次评审完成；盘上落的是并入评审结论的卡', async () => {
    spawnMock.mockImplementation(judgeAnswering());
    const got = await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude');
    expect(got.reason).toBeNull();
    expect(got.card!.review).toMatchObject({ reviewer: 'mate', outcome: 'completed' });
    // 计数口径：需要评审员下结论的子项 = 评出来的 + 没评出来的；拿到结论的 = 前者 − 后者
    expect(got.reviewStatus).toMatchObject({ outcome: 'completed', failures: [] });
    expect(got.reviewStatus!.judged).toBe(got.reviewStatus!.modelItems);
    expect(got.reviewStatus!.modelItems).toBe(modelItemsOnCard(got.card!));
    expect(got.reviewStatus!.modelItems).toBeGreaterThan(0);
    // 卡上没有没评出来的子项
    expect(got.card!.dimensions.flatMap(d => d.items).filter(i => i.status === 'error')).toEqual([]);
    const saved = JSON.parse(onDisk()!) as Card;
    expect(saved.review).toMatchObject({ reviewer: 'mate', outcome: 'completed' });
    expect(saved.meta?.semanticUsed).toBe(true);
  });

  it('少数子项没给结论 → 只完成了一部分：卡照常出并落盘，没评出来的子项记成 error、原因取所在维度的失败说明', async () => {
    spawnMock.mockImplementation(judgeAnswering(new Set(['D2.redlines'])));
    const got = await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude');
    expect(got.reason).toBeNull();
    expect(got.reviewStatus!.outcome).toBe('partial');
    expect(got.reviewStatus!.failures.map(f => f.itemId)).toEqual(['D2.redlines']);
    expect(got.card!.review).toMatchObject({ reviewer: 'mate', outcome: 'partial' });
    const redlines = itemOf(got.card!, 'D2.redlines');
    expect(redlines.status).toBe('error');
    expect(redlines.error?.kind).toBe('format');
    expect(redlines.error?.message).toContain('D2.redlines');
    expect(redlines.note).toContain('评审没有对这一项给出结论');
    expect(redlines.score).toBeUndefined();
    // 其余评审子项照常有分
    expect(itemOf(got.card!, 'D3.correctness').status).toBe('ok');
    expect(JSON.parse(onDisk()!) as Card).toMatchObject({ review: { outcome: 'partial' } });
  });

  it('盘上已有一张评审过的卡：这次评审失败 → 不出卡，盘上的卡逐字节不变', async () => {
    spawnMock.mockImplementation(judgeAnswering());
    await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude');
    const before = onDisk();
    expect((JSON.parse(before!) as Card).review?.reviewer).toBe('mate');

    spawnMock.mockImplementation(judgeGarbage);
    const got = await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude');
    expect(got.card).toBeNull();
    expect(got.reason).toBe('review-failed');
    expect(got.reviewStatus!.outcome).toBe('failed');
    expect(got.reviewStatus!.failures.length).toBe(got.reviewStatus!.modelItems);
    expect(got.reviewStatus!.judged).toBe(0);
    expect(got.reviewStatus!.failures.every(f => f.kind === 'format')).toBe(true);
    // 规则层重算过，但没有单独写盘：盘上仍是评审过的那张卡
    expect(onDisk()).toBe(before);
  });

  it('盘上没有卡：评审失败 → 不落任何卡（不落只有规则层的卡）；之后页面打开照常现算规则层并落盘', async () => {
    expect(onDisk()).toBeNull();
    spawnMock.mockImplementation(judgeGarbage);
    const got = await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude');
    expect(got.reason).toBe('review-failed');
    expect(onDisk()).toBeNull();

    // 页面 GET（规则层）不受影响：无卡时现算并落盘
    const res = await handlers.GET({ nextUrl: new URL('http://localhost/api') } as never, { params: Promise.resolve({ runId: RUN_ID }) } as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { scorecard: Card };
    expect(body.scorecard.review).toBeUndefined();
    expect(onDisk()).not.toBeNull();
  });

  it('模型服务额度用完（重试也没用）：每个维度只起一次进程；没评出来的子项原因是「评审模型服务拒绝了请求」', async () => {
    spawnMock.mockImplementation(judgeQuotaOut);
    const got = await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude');
    expect(got.reason).toBe('review-failed');
    // 五个维度同时起进程，各自撞上同一个错误后不再重试
    expect(spawnMock.mock.calls.length).toBe(new Set(LLM_ITEMS.map(x => x.dim)).size);
    expect(got.reviewStatus!.failures.length).toBeGreaterThan(1);
    expect(got.reviewStatus!.failures.every(f => f.kind === 'rejected')).toBe(true);
    expect(got.reviewStatus!.failures[0]!.message).toContain('额度已用完');
    expect(Object.keys(got.failures).length).toBe(new Set(LLM_ITEMS.map(x => x.dim)).size);
    expect(onDisk()).toBeNull();
  });

  it('只评指定的维度：评成没有只看这几个维度；其余维度的评审子项保持待评审、不计入', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => (dimOf(args) === 'D3' ? fakeChild(answerFor('D3')) : judgeGarbage()));
    const got = await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude', { dimensions: ['D3'] });
    expect(got.reason).toBeNull();
    expect(got.reviewStatus).toMatchObject({ outcome: 'completed', failures: [] });
    expect(got.reviewStatus!.outcome).toBe('completed');
    // 这一维里规则自己定下结果的评审子项（没有候选的）不计入
    expect(got.reviewStatus!.modelItems).toBe(modelItemsOnCard(got.card!, 'D3'));
    expect(got.reviewStatus!.modelItems).toBeGreaterThan(0);
    expect(got.card!.review?.outcome).toBe('completed');
    expect(itemOf(got.card!, 'D2.redlines').status).toBe('not-applicable');
    expect(new Set(spawnMock.mock.calls.map(c => dimOf(c[1] as string[])))).toEqual(new Set(['D3']));
  });

  it('补评上次没评成的维度：只启动那一个维度，其余维度的结论原样保留', async () => {
    // 第一次：D3 没评出来，其余维度正常
    spawnMock.mockImplementation((_cmd: string, args: string[]) => (dimOf(args) === 'D3' ? judgeGarbage() : judgeAnswering()(_cmd, args)));
    const first = await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude');
    expect(first.card!.review).toMatchObject({ outcome: 'partial', dimensions: { D3: { outcome: 'failed' } } });
    expect(incompleteDimensionsOf(first.card)).toEqual(['D3']);
    const keptBefore = first.card!.dimensions.filter(d => d.dimensionId !== 'D3');
    expect(itemOf(first.card!, 'D3.correctness').status).toBe('error');

    // 第二次：只补评 D3
    spawnMock.mockReset();
    spawnMock.mockImplementation(judgeAnswering());
    const second = await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude', { dimensions: ['D3'] });
    expect(second.reason).toBeNull();
    expect(new Set(spawnMock.mock.calls.map(c => dimOf(c[1] as string[])))).toEqual(new Set(['D3']));
    expect(second.reviewStatus).toMatchObject({ outcome: 'completed', failures: [] });
    expect(itemOf(second.card!, 'D3.correctness').status).toBe('ok');
    // 其余维度逐项与第一次相同
    for (const dim of keptBefore) expect(second.card!.dimensions.find(d => d.dimensionId === dim.dimensionId)).toEqual(dim);
    expect(second.card!.review).toMatchObject({ outcome: 'completed', dimensions: { D3: { outcome: 'completed' }, D2: { outcome: 'completed' } } });
    expect(incompleteDimensionsOf(second.card)).toEqual([]);
    const onDiskCard = JSON.parse(onDisk()!) as Card;
    expect(onDiskCard.review?.dimensions?.D3?.outcome).toBe('completed');
  });

  it('补评又没评成：整张卡还是只完成一部分，没评的维度不受影响', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => (dimOf(args) === 'D3' ? judgeGarbage() : judgeAnswering()(_cmd, args)));
    await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude');
    const before = JSON.parse(onDisk()!) as Card;
    spawnMock.mockReset();
    spawnMock.mockImplementation(judgeGarbage);
    const again = await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude', { dimensions: ['D3'] });
    // 只有 D3 一个维度没评成，其余维度都有结论：整卡仍是 partial（不是整次失败）
    expect(again.reason).toBeNull();
    expect(again.card!.review).toMatchObject({ outcome: 'partial', dimensions: { D3: { outcome: 'failed' } } });
    expect(again.failures.D3).toBeTruthy();
    for (const dim of before.dimensions.filter(d => d.dimensionId !== 'D3')) {
      expect(again.card!.dimensions.find(d => d.dimensionId === dim.dimensionId)).toEqual(dim);
    }
  });

  it('接口：请求里带 dimensions 就只补评这几个维度；空数组报 400', async () => {
    spawnMock.mockImplementation(judgeAnswering());
    await runScorecardWithMate(RUN_ID, fakePrisma as never, 'claude');
    spawnMock.mockReset();
    spawnMock.mockImplementation(judgeAnswering());
    const bad = await handlers.mateAgentPOST(
      new NextRequest('http://localhost/api', { method: 'POST', body: JSON.stringify({ tool: 'claude', dimensions: [] }) }) as never,
      RUN_ID,
    );
    expect(bad.status).toBe(400);
    const res = await handlers.mateAgentPOST(
      new NextRequest('http://localhost/api', { method: 'POST', body: JSON.stringify({ tool: 'claude', dimensions: ['D6'] }) }) as never,
      RUN_ID,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"type":"done"');
    expect(new Set(spawnMock.mock.calls.map(c => dimOf(c[1] as string[])))).toEqual(new Set(['D6']));
  });

  it('规则层单独计算（页面重算）照常落盘：persist 开关只影响调用方要求不写盘的那一次', async () => {
    const { card } = await runScorecard(RUN_ID, fakePrisma as never);
    expect(card).not.toBeNull();
    expect(card!.review).toBeUndefined();
    expect(onDisk()).not.toBeNull();
    const { card: again } = await runScorecard(RUN_ID, fakePrisma as never, { persist: false, store: scorecardStore() });
    expect(again!.dimensions.flatMap(d => d.items).length).toBe(card!.dimensions.flatMap(d => d.items).length);
  });
});
