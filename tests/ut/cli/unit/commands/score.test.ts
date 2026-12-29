// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0.
// Please refer to the License for details on how to use this software in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root directory of the software repository for the full text of the License.

// `ctxi score`：拉起完整评审、输出报告的编排。评审和导入都注入假实现，只测命令自己的逻辑：
// 评分对象的识别（运行 id / bundle 目录）、bundle 校验失败和会话导入失败时不评审、
// 模型配置缺失时的提示、报告的组装。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { runScoreReview, scoreCommand, type BundleImportSummary, type ScoreIo, type ScoreDeps } from '@/cli/commands/score';
import { renderScoreText } from '@/cli/score-text';
import { InsightError } from '@/cli/errors';
import { loadRegistry } from '@/lib/scoring/registry';
import type { Scorecard } from '@/lib/scoring/core/types';
import type { ScoreExportFile } from '@/lib/scoring/core/score-export';

const ENV_KEYS = ['CONTEXT_INSIGHT_LLM_BASE_URL', 'CONTEXT_INSIGHT_LLM_API_KEY', 'CONTEXT_INSIGHT_LLM_MODEL', 'DATABASE_URL'];
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
const LLM = { baseUrl: 'https://llm.example/v1', apiKey: 'sk-test', model: 'judge-model' };

let home: string;
let io: { lines: string[]; errors: string[] };
const testIo = (): ScoreIo => ({ out: t => io.lines.push(t), err: t => io.errors.push(t) });
const prisma = { $disconnect: vi.fn() } as unknown as PrismaClient;

function cardOf(runId: string): Scorecard {
  return {
    schemaVersion: 'workflow-scorecard@3',
    subject: { kind: 'run', id: runId },
    taskType: 'general',
    computedAt: '2026-12-07T00:00:00.000Z',
    status: 'completed',
    framework: { totalScore: 0.84, veto: { triggered: false, reasons: [] }, coverage: 1, weightsUsed: {} },
    dimensions: [],
    judgeCost: { calls: 12, tokens: 3456 },
    review: { reviewer: 'llm', tool: 'judge-model', completedAt: '2026-12-07T00:01:00.000Z', durationMs: 75_000 },
    meta: { semanticUsed: true, scorerVersion: 'v3.0', rootTaskId: 'ses_a', sessionCount: 3 },
  };
}

function depsWithReview(review: ReturnType<typeof vi.fn>, importBundle?: ReturnType<typeof vi.fn>) {
  return { prisma, review, importBundle, registry: undefined };
}

describe('ctxi score', () => {
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxi-score-'));
    process.env.CONTEXT_INSIGHT_HOME = home;
    for (const k of ENV_KEYS) delete process.env[k];
    io = { lines: [], errors: [] };
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('registers as a Commander sub-command with review / output / model options', () => {
    const cmd = scoreCommand();
    expect(cmd.name()).toBe('score');
    const options = cmd.options.map(o => o.long);
    for (const name of ['--out', '--format', '--llm-base-url', '--llm-api-key', '--llm-model', '--db', '--quiet', '--reviewer', '--tool', '--framework']) {
      expect(options).toContain(name);
    }
  });

  it('run id: reviews with the resolved model config and outputs the full report (JSON) on stdout only', async () => {
    const review = vi.fn(async (runId: string) => ({ card: cardOf(runId), reason: null }));
    const report = await runScoreReview('op-run-01', { llm: LLM }, depsWithReview(review), testIo());

    expect(review).toHaveBeenCalledWith('op-run-01', prisma, LLM, expect.any(Object));
    expect(report.schema).toBe('insight-score-export@2');
    expect(report.run).toEqual({ runId: 'op-run-01', name: null, kind: 'run', sessionCount: 3 });
    expect(report.scorecard?.framework.totalScore).toBe(0.84);
    expect(report.dimensions.length).toBeGreaterThan(0);
    // 注入的连接由调用方管理，命令不关闭它
    expect(prisma.$disconnect).not.toHaveBeenCalled();
  });

  describe('本机 Agent 评审（--reviewer mate）', () => {
    const mateOf = () => vi.fn<NonNullable<ScoreDeps['mate']>>(async id => ({ card: cardOf(id), reason: null, failures: {} }));

    it('不需要模型配置；用本机装了的第一个工具（claude 优先），进度写到标准错误', async () => {
      const mate = mateOf();
      const report = await runScoreReview('run-mate-01', { reviewer: 'mate' }, { prisma, mate, detectMateTools: () => ['claude', 'opencode'] }, testIo());
      expect(mate).toHaveBeenCalledWith('run-mate-01', prisma, 'claude', expect.any(Object));
      expect(report.scorecard?.framework.totalScore).toBe(0.84);
      expect(io.errors.join('\n')).toContain('本机 Agent：claude');
      expect(io.errors.join('\n')).not.toContain('评审模型配置');
    });

    it('--tool 指定工具：只装了 opencode 时用 --tool opencode 可以评，默认则用 opencode；指定的工具没装时报错', async () => {
      const mate = mateOf();
      await runScoreReview('run-mate-02', { reviewer: 'mate', tool: 'opencode' }, { prisma, mate, detectMateTools: () => ['opencode'] }, testIo());
      expect(mate.mock.calls[0][2]).toBe('opencode');
      const mate2 = mateOf();
      await runScoreReview('run-mate-02', { reviewer: 'mate' }, { prisma, mate: mate2, detectMateTools: () => ['opencode'] }, testIo());
      expect(mate2.mock.calls[0][2]).toBe('opencode');
      await expect(runScoreReview('run-mate-02', { reviewer: 'mate', tool: 'claude' }, { prisma, mate: mateOf(), detectMateTools: () => ['opencode'] }, testIo()))
        .rejects.toThrow(/本机没有找到 Claude Code/);
    });

    it('本机一个评审工具都没有：报错并提示可以改用直连模型，不评审', async () => {
      const mate = mateOf();
      await expect(runScoreReview('run-mate-03', { reviewer: 'mate' }, { prisma, mate, detectMateTools: () => [] }, testIo()))
        .rejects.toThrow(/没有找到 Claude Code 或 opencode.*--reviewer llm/);
      expect(mate).not.toHaveBeenCalled();
    });

    it('评审有维度没评成：报告照常出，标准错误上说明哪几项没评出来', async () => {
      const mate = vi.fn<NonNullable<ScoreDeps['mate']>>(async (id) => ({
        card: { ...cardOf(id), review: { reviewer: 'mate' as const, tool: 'claude', completedAt: '2026-12-07T00:01:00.000Z', outcome: 'partial' as const } },
        reason: null,
        failures: { D3: 'CLI 退出码 1' },
        reviewStatus: { outcome: 'partial' as const, modelItems: 4, judged: 3, failures: [{ itemId: 'D3.correctness', label: '正确性', kind: 'format' as const, message: '输出里没有 JSON' }], calls: { calls: 5, ok: 4, failed: 1, failedKinds: {} } },
      }));
      const report = await runScoreReview('run-mate-04', { reviewer: 'mate' }, { prisma, mate, detectMateTools: () => ['claude'] }, testIo());
      expect(report.scorecard).toBeTruthy();
      expect(io.errors.join('\n')).toContain('正确性');
    });

    it('评审失败（多数没评成）：以「评审没有完成」报错，不出报告', async () => {
      const mate = vi.fn<NonNullable<ScoreDeps['mate']>>(async () => ({
        card: null, reason: 'review-failed', failures: { D2: '超时', D3: '退出码 1' },
        reviewStatus: { outcome: 'failed' as const, modelItems: 4, judged: 0, failures: [{ itemId: 'D3.correctness', label: '正确性', kind: 'timeout' as const, message: '超时' }], calls: { calls: 4, ok: 0, failed: 4, failedKinds: { timeout: 4 } } },
      }));
      await expect(runScoreReview('run-mate-05', { reviewer: 'mate' }, { prisma, mate, detectMateTools: () => ['claude'] }, testIo()))
        .rejects.toThrow(InsightError);
      expect(io.lines).toHaveLength(0);
    });
  });

  describe('--framework：指定评会话的哪一行', () => {
    it('目标是会话 id 或不带 framework 的 solo 运行 id：拼成带 framework 的 solo 运行 id 去评', async () => {
      const review = vi.fn<NonNullable<ScoreDeps['review']>>(async runId => ({ card: cardOf(runId), reason: null }));
      await runScoreReview('ses_dual_01', { llm: LLM, framework: 'claude-code-proxy' }, depsWithReview(review), testIo());
      expect(review.mock.calls[0][0]).toBe('solo:ses_dual_01:claude-code-proxy');
      const review2 = vi.fn<NonNullable<ScoreDeps['review']>>(async runId => ({ card: cardOf(runId), reason: null }));
      await runScoreReview('solo:ses_dual_01', { llm: LLM, framework: 'claude-code-proxy' }, depsWithReview(review2), testIo());
      expect(review2.mock.calls[0][0]).toBe('solo:ses_dual_01:claude-code-proxy');
      expect(review2.mock.calls[0][2]).toEqual(LLM);
    });

    it('运行 id 里已经带了 framework、或目标是 bundle：报错，不评审', async () => {
      const review = vi.fn<NonNullable<ScoreDeps['review']>>(async runId => ({ card: cardOf(runId), reason: null }));
      await expect(runScoreReview('solo:ses_dual_01:claude-code-proxy', { llm: LLM, framework: 'opencode-proxy' }, depsWithReview(review), testIo()))
        .rejects.toThrow(/已经指定了会话行/);
      expect(review).not.toHaveBeenCalled();
      const bundle = fs.mkdtempSync(path.join(home, 'bundle-'));
      const importBundle = vi.fn(async (): Promise<BundleImportSummary> => ({ runId: 'run-b-01', imported: 1, existing: 0, missingFile: 0, failed: 0, error: null }));
      await expect(runScoreReview(bundle, { llm: LLM, framework: 'claude-code-proxy' }, depsWithReview(review, importBundle), testIo()))
        .rejects.toThrow(/--framework 只用于评一个会话/);
      expect(importBundle).toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
    });
  });

  it('model config: command-line args > environment variables > llm.json, per field', async () => {
    fs.writeFileSync(path.join(home, 'llm.json'), JSON.stringify({ baseUrl: 'https://file.example/v1', apiKey: 'sk-file', model: 'file-model' }));
    process.env.CONTEXT_INSIGHT_LLM_API_KEY = 'sk-env';
    const review = vi.fn(async (runId: string) => ({ card: cardOf(runId), reason: null }));
    const report = await runScoreReview('op-run-02', { llm: { model: 'arg-model' } }, depsWithReview(review), testIo());
    expect((review.mock.calls[0] as unknown[])[2]).toEqual({ baseUrl: 'https://file.example/v1', apiKey: 'sk-env', model: 'arg-model' });
    expect(report.scorecard?.review?.tool).toBe('judge-model');
  });

  it('model config missing: names the missing fields and where to set them, and does not review', async () => {
    const review = vi.fn();
    await expect(runScoreReview('op-run-03', {}, depsWithReview(review), testIo())).rejects.toThrow(InsightError);
    await expect(runScoreReview('op-run-03', {}, depsWithReview(review), testIo())).rejects.toThrow(/缺：baseUrl、apiKey、model/);
    expect(review).not.toHaveBeenCalled();
  });

  it('model config file is not valid JSON: reports the file, and does not review', async () => {
    fs.writeFileSync(path.join(home, 'llm.json'), '{ not json');
    const review = vi.fn();
    await expect(runScoreReview('op-run-04', {}, depsWithReview(review), testIo())).rejects.toThrow(/llm\.json 不是合法的 JSON/);
    expect(review).not.toHaveBeenCalled();
  });

  it('bundle directory that is not a valid bundle: says so and does not review', async () => {
    const review = vi.fn();
    const dir = fs.mkdtempSync(path.join(home, 'not-a-bundle-'));
    await expect(runScoreReview(dir, { llm: LLM }, depsWithReview(review), testIo())).rejects.toThrow(/不是有效的 bundle/);
    expect(review).not.toHaveBeenCalled();
  });

  it('bundle directory: validates and imports first, then reviews the run id from the bundle', async () => {
    const review = vi.fn(async (runId: string) => ({ card: cardOf(runId), reason: null }));
    const importBundle = vi.fn(async (): Promise<BundleImportSummary> => ({ runId: 'op-from-bundle', imported: 10, existing: 2, missingFile: 0, failed: 0, error: null }));
    const dir = fs.mkdtempSync(path.join(home, 'bundle-'));
    const report = await runScoreReview(dir, { llm: LLM }, depsWithReview(review, importBundle), testIo());

    expect(importBundle).toHaveBeenCalledWith(dir, prisma);
    expect(review.mock.calls[0][0]).toBe('op-from-bundle');
    expect(report.run.runId).toBe('op-from-bundle');
    expect(io.errors.join('\n')).toContain('新导入 10');
    expect(io.lines).toHaveLength(0);
  });

  it('bundle directory with failed session imports: does not review an incomplete run', async () => {
    const review = vi.fn();
    const importBundle = vi.fn(async (): Promise<BundleImportSummary> => ({ runId: 'op-partial', imported: 9, existing: 0, missingFile: 0, failed: 1, error: 'boom' }));
    const dir = fs.mkdtempSync(path.join(home, 'bundle-'));
    await expect(runScoreReview(dir, { llm: LLM }, depsWithReview(review, importBundle), testIo())).rejects.toThrow(/1 个会话导入失败.*boom/);
    expect(review).not.toHaveBeenCalled();
  });

  it('review failed because the model never answered: fails with the reason, outputs no report', async () => {
    const review = vi.fn(async () => ({
      card: null, reason: 'review-failed' as const,
      reviewStatus: {
        outcome: 'failed' as const, modelItems: 18, judged: 0, calls: { calls: 3, ok: 0, failed: 3, failedKinds: { unreachable: 3 } },
        failures: Array.from({ length: 18 }, (_, i) => ({ itemId: `D3.item${i}`, label: `子项 ${i}`, kind: 'unreachable' as const, message: '连不上评审模型（http://127.0.0.1:9/v1/chat/completions）：fetch failed' })),
      },
    }));
    await expect(runScoreReview('op-run-down', { llm: LLM }, depsWithReview(review), testIo())).rejects.toThrow(InsightError);
    await expect(runScoreReview('op-run-down', { llm: LLM }, depsWithReview(review), testIo())).rejects.toThrow(/评审没有完成：需要评审模型下结论的 18 个子项里有 18 个没有拿到结论。原因：连不上评审模型 18 项/);
    expect(io.lines).toEqual([]);
  });

  it('review only partly completed: still outputs the report and says on stderr which items were missed (also with --quiet)', async () => {
    const card = cardOf('op-run-part');
    card.review = { ...card.review!, outcome: 'partial' };
    const reviewStatus = {
      outcome: 'partial' as const, modelItems: 18, judged: 17, calls: { calls: 20, ok: 19, failed: 1, failedKinds: {} },
      failures: [{ itemId: 'D3.correctness', label: '正确性', kind: 'timeout' as const, message: '评审模型响应超时' }],
    };
    const review = vi.fn(async () => ({ card, reason: null, reviewStatus }));
    for (const quiet of [false, true]) {
      io = { lines: [], errors: [] };
      const report = await runScoreReview('op-run-part', { llm: LLM, quiet }, depsWithReview(review), testIo());
      expect(report.scorecard?.review?.outcome).toBe('partial');
      expect(report.scorecard?.framework.totalScore).toBe(0.84);
      expect(io.errors.join('\n')).toContain('有 1 个子项没有评出来：正确性（评审模型响应超时）');
    }
  });

  it('run that does not exist: reports it as an error', async () => {
    const review = vi.fn(async () => ({ card: null, reason: 'run-not-found' as const }));
    await expect(runScoreReview('op-missing', { llm: LLM }, depsWithReview(review), testIo())).rejects.toThrow(/运行不存在：op-missing/);
  });

  it('--quiet: no progress on stderr', async () => {
    const review = vi.fn(async (runId: string) => {
      return { card: cardOf(runId), reason: null };
    });
    await runScoreReview('op-run-05', { llm: LLM, quiet: true }, depsWithReview(review), testIo());
    expect(io.errors).toEqual([]);
  });

  describe('text report', () => {
    const reportOf = async (card: Scorecard): Promise<ScoreExportFile> => {
      const registry = await loadRegistry();
      const { scoreExportOf } = await import('@/lib/scoring/core/score-export');
      return scoreExportOf(card, { runId: 'op-text', name: '演示运行', kind: 'workflow' }, registry);
    };

    it('states the score, the veto, the coverage, how it was reviewed', async () => {
      const text = renderScoreText(await reportOf(cardOf('op-text')));
      expect(text).toContain('运行 演示运行（op-text）');
      expect(text).toContain('总分 84 / 100，未触发否决，覆盖度 100%');
      expect(text).toContain('评审方式：大模型 judge-model，用时 1 分 15 秒，调用 12 次，令牌 3,456');
      expect(text).not.toContain('扣了分的子项');
    });

    it('lists the reasons when the run is vetoed', async () => {
      const card = cardOf('op-text');
      card.framework.veto = { triggered: true, reasons: ['改代码后没有运行测试'] };
      expect(renderScoreText(await reportOf(card))).toContain('触发否决（改代码后没有运行测试）');
    });

    it('names the reason for each item that was not scored', async () => {
      const card = cardOf('op-text');
      card.review = { ...card.review!, outcome: 'partial' };
      card.framework.coverage = 0.9;
      card.dimensions = [{
        dimensionId: 'D3', name: '完成质量', english: 'Quality', role: 'weighted', status: 'error',
        items: [
          { itemId: 'D3.correctness', label: '正确性', status: 'error', evidence: [], error: { message: '评审模型响应超时（300s）', kind: 'timeout' } },
          { itemId: 'D3.safeCoding', label: '安全编码', status: 'not-applicable', note: '需要运行评审才能评分', evidence: [], naKind: 'gap' },
        ],
      }];
      card.framework.coverageGap = ['D3.correctness 正确性', 'D3.safeCoding 安全编码'];
      const text = renderScoreText(await reportOf(card));
      expect(text).toContain('  D3.correctness 正确性（评审模型响应超时）');
      expect(text).toContain('  D3.safeCoding 安全编码（评审没有给出结论）');
    });

    it('says so when the root session was truncated', async () => {
      const card = cardOf('op-text');
      card.status = 'aborted';
      card.abortReason = 'truncated';
      card.framework = { totalScore: null, veto: null, coverage: 0, weightsUsed: {} };
      expect(renderScoreText(await reportOf(card))).toContain('发起会话被截断');
    });
  });
});
