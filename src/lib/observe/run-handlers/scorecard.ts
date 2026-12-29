// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 评分端点的 run 级处理器：一个 run 一张卡，所有评分动作都落在 run 上。
//   scorecard        GET 读最新缓存卡（没有则现算规则层）；POST 强制重算规则层
//   semantic         POST 完整评审（规则层 + LLM 子项），NDJSON 流式回报进度
//   mateAgent        GET 探测本机可用的 agent 工具；POST Mate Agent 评审，NDJSON 流式回报进度
//   adjudicate       POST 记一条疑似点的人工复核结论
//   baseline         POST 把这个 run 的度量设为它的任务类型的基线
//   benchReport      GET / POST 基准测试填报
// LLM 配置沿用过去的做法：浏览器带上本地保存的模型配置，服务端不另存密钥。

import { NextRequest, NextResponse } from 'next/server';
import { logError, logInfo } from '@/lib/logger';
import { prisma } from '@/lib/db';
import { resolveRunScope } from '@/lib/run/observe/scope';
import { cardMatchesFramework, deriveForUi, getDerivedScorecard, loadRegistry, reviewFailureMessage, reviewPartialNote, runScorecard, runScorecardWithLlm, scorecardStore, type ScoreReason } from '@/lib/scoring';
import { assembleRunInput } from '@/lib/scoring/core/run-assembler';
import { effectiveSoloFramework } from '@/lib/run/identity';
import { readScorecard, scoringSubjectId } from '@/lib/scoring/core/subject-id';
import { mateFailureNote, runScorecardWithMate } from '@/lib/scoring/core/run-mate';
import { detectMateAgentTools, type MateAgentTool } from '@/lib/scoring/mate-agent/runner';
import { pointKeyOf, recordAdjudication } from '@/lib/scoring/core/adjudicate';
import { BASELINE_MEASURES } from '@/lib/scoring/core/baseline/measures';
import { writeSessionBaseline, type SessionBaselineFile, type SessionBaselineMetric } from '@/lib/scoring/core/baseline/session-baseline';
import { loadSessionBenchReport, writeSessionBenchReport, type SessionBenchReportFile } from '@/lib/scoring/core/bench-report/session-bench-report';
import type { Scorecard } from '@/lib/scoring/core/types';
import type { ReviewStatus } from '@/lib/scoring/core/review-status';

const notFound = (runId: string) =>
  NextResponse.json({ error: `Run not found: ${runId}`, reason: 'run-not-found' }, { status: 404 });

/** 评分端点的 solo 消歧参数：solo run 同一 taskId 可能两行（原生 / 抓取），
 *  framework 限定评哪一行——runId 里写明的优先（solo:<taskId>:<framework>），
 *  旧写法才看 ?framework= 查询参数；bundle run 两者都没有 */
const frameworkOf = (request: NextRequest, runId: string): string | undefined =>
  effectiveSoloFramework(runId, request.nextUrl.searchParams.get('framework'));

/** 没有出卡的原因，给页面看的一句话（评审流与普通响应共用） */
function noCardMessage(runId: string, got: { card: Scorecard | null; reason: ScoreReason; reviewStatus?: ReviewStatus }): string {
  if (got.reason === 'run-not-found') return `Run not found: ${runId}`;
  if (got.reason === 'review-failed' && got.reviewStatus) return reviewFailureMessage(got.reviewStatus);
  return '这个 run 里没有可评的会话';
}

const respond = (runId: string, got: Awaited<ReturnType<typeof getDerivedScorecard>>): NextResponse => {
  if (!got.card) {
    return NextResponse.json(
      { error: noCardMessage(runId, got), reason: got.reason },
      { status: got.reason === 'run-not-found' ? 404 : 200 },
    );
  }
  return NextResponse.json({ scorecard: got.card, reason: got.reason ?? null });
};

export const GET = async (
  request: NextRequest,
  ctx: { params: Promise<{ runId: string }> },
) => {
  const { runId } = await ctx.params;
  return respond(runId, await getDerivedScorecard(runId, { prisma, framework: frameworkOf(request, runId) }));
};

export const POST = async (
  request: NextRequest,
  ctx: { params: Promise<{ runId: string }> },
) => {
  const { runId } = await ctx.params;
  if (!(await resolveRunScope(runId, prisma))) return notFound(runId);
  return respond(runId, await runScorecard(runId, prisma, { framework: frameworkOf(request, runId) }).then(async got => (got.card ? { card: await deriveForUi(got.card, await loadRegistry()), reason: got.reason } : got)));
};

const NDJSON_HEADERS = {
  'Content-Type': 'application/x-ndjson; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
};

type Progress = { done: number; total: number; current: string };

/** 评审类的流式响应：逐段回报进度，收尾一条 done（带整卡）或 error */
function reviewStream(runId: string, route: string, run: (send: (obj: unknown) => void, onProgress: (p: Progress) => void) => Promise<void>): NextResponse {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start: controller => {
      const send = (obj: unknown) => controller.enqueue(encoder.encode(JSON.stringify(obj) + '\n'));
      const onProgress = (p: Progress) => send({ type: 'progress', done: p.done, total: p.total, current: p.current });
      const t0 = Date.now();
      (async () => {
        try {
          await run(send, onProgress);
          logInfo(route, '评审完成', { runId, ms: Date.now() - t0 });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Unknown error';
          logError(route, '评审失败', { runId, error: message });
          send({ type: 'error', message });
        } finally {
          controller.close();
        }
      })();
    },
  });
  return new NextResponse(stream, { headers: NDJSON_HEADERS });
}

/** 评审产出的裸卡 → 页面派生形态 */
async function doneCard(card: Scorecard): Promise<Scorecard> {
  return deriveForUi(card, await loadRegistry());
}

export async function semantic(request: NextRequest, runId: string): Promise<NextResponse> {
  const framework = frameworkOf(request, runId);
  let apiKey = '';
  try {
    const body = await request.json() as { provider?: { baseUrl?: string; apiKey?: string; model?: string } };
    if (!body.provider?.baseUrl || !body.provider?.model) {
      return NextResponse.json({ error: 'Missing provider config (baseUrl/model required)' }, { status: 400 });
    }
    apiKey = body.provider.apiKey ?? '';
    if (!apiKey) return NextResponse.json({ error: 'Missing provider apiKey（在设置页配置 LLM）' }, { status: 400 });
    const provider = { baseUrl: body.provider.baseUrl, apiKey, model: body.provider.model };

    return reviewStream(runId, 'route:observe/run/scorecard/semantic', async (send, onProgress) => {
      logInfo('route:observe/run/scorecard/semantic', '完整评审开始', { runId, model: provider.model });
      const got = await runScorecardWithLlm(runId, prisma, provider, { onProgress, framework });
      // 评审模型没有答上：报评审失败，页面上的卡保持原样；只完成一部分：出卡，并说明哪几项没评出来
      if (!got.card) send({ type: 'error', message: noCardMessage(runId, got) });
      else send({ type: 'done', card: await doneCard(got.card), ...(got.reviewStatus && got.card.review?.outcome === 'partial' ? { failureNote: reviewPartialNote(got.reviewStatus) } : {}) });
    });
  } catch (error) {
    let message = error instanceof Error ? error.message : 'Unknown error';
    if (apiKey) message = message.split(apiKey).join('***');
    logError('route:observe/run/scorecard/semantic', '完整评审请求失败', { runId, error: message });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function mateAgentGET(): Promise<NextResponse> {
  return NextResponse.json({ tools: detectMateAgentTools() });
}

export async function mateAgentPOST(request: NextRequest, runId: string): Promise<NextResponse> {
  const framework = frameworkOf(request, runId);
  const body = await request.json().catch(() => ({})) as { tool?: string; dimensions?: unknown };
  const tool = body.tool as MateAgentTool;
  if (tool !== 'claude' && tool !== 'opencode') {
    return NextResponse.json({ error: 'Missing tool（claude/opencode）' }, { status: 400 });
  }
  // 只补评上次没评成的维度：盘上要有评审过的卡，并且记着每个维度的结论
  let dimensions: string[] | undefined;
  if (Array.isArray(body.dimensions)) {
    dimensions = body.dimensions.filter((d): d is string => typeof d === 'string');
    if (dimensions.length === 0) return NextResponse.json({ error: 'dimensions 不能为空' }, { status: 400 });
  }
  return reviewStream(runId, 'route:observe/run/scorecard/mate-agent', async (send, onProgress) => {
    logInfo('route:observe/run/scorecard/mate-agent', 'Mate 评审开始', { runId, tool, dimensions: dimensions?.join(',') || 'all' });
    const got = await runScorecardWithMate(runId, prisma, tool, { onProgress, framework, dimensions });
    if (!got.card) {
      send({ type: 'error', message: noCardMessage(runId, got) });
      return;
    }
    const failureNote = mateFailureNote(got.failures);
    // 本机 Agent 是按维度失败的，没评到的子项在卡上按规则评分或标为无法评判
    const fullNote = failureNote ? `本机 Agent 有几个维度没评成，对应的项按规则评分或标为无法评判：${failureNote}` : '';
    logInfo('route:observe/run/scorecard/mate-agent', 'Mate 评审完成', { runId, tool, failedDims: Object.keys(got.failures).join(',') });
    send({ type: 'done', card: await doneCard(got.card), ...(fullNote ? { failureNote: fullNote } : {}) });
  });
}

/** 疑似点人工复核：从缓存卡里找回该条证据再记——定位键与卡同源，不接受客户端自拼 */
export const adjudicate = async (
  request: NextRequest,
  ctx: { params: Promise<{ runId: string }> },
) => {
  const { runId } = await ctx.params;
  const framework = frameworkOf(request, runId);
  const body = await request.json() as {
    itemId?: string; member?: string; turnIndex?: number | null; label?: string; confirmed?: 'problem' | 'fine';
  };
  if (!body.itemId || typeof body.label !== 'string' || (body.confirmed !== 'problem' && body.confirmed !== 'fine')) {
    return NextResponse.json({ error: 'Missing itemId/label/confirmed（problem|fine）' }, { status: 400 });
  }
  // 评分卡按评分对象存（solo run 指明会话类型时各一行各一张）；旧写法下两行共用一个位置
  const card = await readScorecard(scorecardStore(), runId, framework);
  if (!card) return NextResponse.json({ error: '还没有评分卡——先计算/评审出卡再确认' }, { status: 404 });
  // 装配 framework 与本行不符 = 读到的是另一行的卡，按未出卡拒（与读缓存判定同源）
  if (!cardMatchesFramework(card.meta, framework)) {
    return NextResponse.json({ error: '还没有评分卡——先计算/评审出卡再确认' }, { status: 404 });
  }

  const item = card.dimensions.flatMap(d => d.items).find(i => i.itemId === body.itemId);
  const point = item?.evidence.find(e => e.label === body.label && e.turnIndex === (body.turnIndex ?? null) && (e.member ?? undefined) === (body.member || undefined));
  if (!item || !point || item.verdict !== 'suspected') {
    return NextResponse.json({ error: '卡上找不到该疑似点（或已不是疑似）——先重算评分卡' }, { status: 404 });
  }

  // 确认记在这次的评分对象下；评分卡是按旧 id 读到的时，仍记到卡自己的 id 下，下次读卡才对得上
  recordAdjudication(card.subject.id, pointKeyOf(item.itemId, point), body.confirmed);
  logInfo('route:observe/run/scorecard/adjudicate', '人工复核判定', { runId, itemId: item.itemId, label: body.label, member: body.member ?? null, confirmed: body.confirmed });
  const registry = await loadRegistry();
  return NextResponse.json(await deriveForUi(card, registry));
};

/** 设为基线：把这个 run 的度量写成它的任务类型的基线。设基线时怎么量、评分时就怎么量（同一组度量函数） */
export async function baseline(request: NextRequest, runId: string): Promise<NextResponse> {
  const framework = frameworkOf(request, runId);
  try {
    const assembled = await assembleRunInput(runId, prisma, undefined, framework);
    if ('reason' in assembled) return assembled.reason === 'run-not-found' ? notFound(runId) : NextResponse.json({ error: '这个 run 里没有可评的会话' }, { status: 404 });
    const { merged, sessions } = assembled.input;
    if (merged.taskType === 'unknown') {
      return NextResponse.json({ error: '任务类型未知（无法归入 operator/general 基线组）；先在含算子特征的运行上设置' }, { status: 400 });
    }
    const metrics: Record<string, SessionBaselineMetric> = {};
    for (const [key, entry] of Object.entries(BASELINE_MEASURES)) {
      const value = entry.measure(merged);
      if (value != null) metrics[key] = { value, unit: entry.unit };
    }
    const file: SessionBaselineFile = {
      schema: 'workflow-session-baseline',
      version: 1,
      taskType: merged.taskType,
      sessionId: runId.replace(/:/g, '_'),
      label: `${merged.userMessages.find(m => m.sessionId === sessions[0].taskId && !m.relay)?.text.slice(0, 40) || runId}（${sessions.length} 个会话）`,
      computedAt: new Date().toISOString(),
      metrics,
      context: {
        models: [...new Set(sessions.flatMap(s => s.input.turns.map(t => t.model)).filter((m): m is string => m != null))],
        frameworkVersion: sessions[0].version,
      },
    };
    const written = await writeSessionBaseline(file);
    logInfo('route:observe/run/scorecard/baseline', '基线已写入', { runId, taskType: file.taskType, metricsCount: Object.keys(metrics).length });
    return NextResponse.json({ ok: true, taskType: file.taskType, label: file.label, metricsCount: Object.keys(metrics).length, file: written });
  } catch (e) {
    logError('route:observe/run/scorecard/baseline', '基线操作失败', { error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ error: e instanceof Error ? e.message : 'internal error' }, { status: 500 });
  }
}

/** 基准测试填报：用户从基准测试排行榜抄总分（百分制）填到这个 run，评分时折算进「基准测试评分」子项 */
export async function benchReportGET(request: NextRequest, runId: string): Promise<NextResponse> {
  try {
    const bench = await loadSessionBenchReport(scoringSubjectId(runId, frameworkOf(request, runId)));
    return NextResponse.json({ score: bench?.score ?? null, note: bench?.note ?? null, filledAt: bench?.filledAt ?? null });
  } catch (e) {
    logError('route:observe/run/scorecard/bench-report', 'bench-report 失败', { error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ error: e instanceof Error ? e.message : 'internal error' }, { status: 500 });
  }
}

export async function benchReportPOST(request: NextRequest, runId: string): Promise<NextResponse> {
  try {
    const { score, note } = (await request.json()) as { score?: unknown; note?: unknown };
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) {
      return NextResponse.json({ error: 'score 必须是 0-100 的数字（基准测试百分制总分）' }, { status: 400 });
    }
    const file: SessionBenchReportFile = {
      schema: 'workflow-session-bench-report',
      version: 1,
      sessionId: scoringSubjectId(runId, frameworkOf(request, runId)),
      score,
      note: typeof note === 'string' && note.trim() ? note.trim() : undefined,
      filledAt: new Date().toISOString(),
    };
    const written = await writeSessionBenchReport(file);
    logInfo('route:observe/run/scorecard/bench-report', '基准测试填报', { runId, score });
    return NextResponse.json({ ok: true, score, file: written });
  } catch (e) {
    logError('route:observe/run/scorecard/bench-report', 'bench-report 失败', { error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ error: e instanceof Error ? e.message : 'internal error' }, { status: 500 });
  }
}
