// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 测试结果（D3.testResults）：没通过、没跑成、没通过的用例随后重跑通过三种情况的汇总，以及候选的名额与反向用例提示。

import { describe, it, expect, beforeAll } from 'vitest';
import type { AssembledInput, ScoreToolCall } from '../../src/lib/scoring/core/assembler/types';
import type { ReviewFinding } from '../../src/lib/scoring/core/candidate-review';
import type { SubItemResult } from '../../src/lib/scoring/core/types';
import type { ScoreItemSchema } from '../../src/lib/scoring/core/schema';
import { loadRegistry, type Registry } from '../../src/lib/scoring/registry';
import { TestResultsScorer } from '../../src/lib/scoring/d3-quality/review';

function input(toolCalls: ScoreToolCall[]): AssembledInput {
  return {
    trajectoryDigest: '', memoryDigest: '', workDirs: [], userMessages: [], toolCalls, turns: [],
    measures: { totalTokens: 0, toolTimeMs: 0, llmTimeMs: 0, inputTokens: 0 },
    taskType: 'unknown', workflowDecl: null, finishReason: 'unknown', interrupts: [], wire: null,
    redactionEvents: [], executions: [],
  } as AssembledInput;
}

const tc = (seq: number, turnIndex: number, toolName: string, args: unknown, result?: string): ScoreToolCall => ({
  seq, turnIndex, toolName, argsJson: JSON.stringify(args), resultJson: result ?? '',
} as ScoreToolCall);

const GATE = 'total=31 pass=30 fail=1 skip=0\n  [FAIL] aclnnSoftplusGrad_L0_002\nGATE: FAIL';

describe('测试结果：没通过、没跑成、重跑通过', () => {
  let registry: Registry;
  let scorer: TestResultsScorer;
  let def: ScoreItemSchema;
  beforeAll(async () => {
    registry = await loadRegistry();
    scorer = registry.scorerOf.get('D3.testResults') as TestResultsScorer;
    def = registry.defs.find(d => d.id === 'D3')!.items.find(i => i.id === 'D3.testResults')!;
  });

  const plan = () => scorer.plan(input([
    tc(0, 1, 'Write', { file_path: '/w/a.cpp', content: 'x' }),
    tc(1, 2, 'Bash', { command: 'python3 check_a.py --run 1' }, GATE),
    tc(2, 3, 'Bash', { command: 'python3 check_a.py --run 2' }, 'total=31 pass=31 fail=0 skip=0\nGATE: PASS'),
    tc(3, 4, 'Bash', { command: 'python3 check_b.py' }, 'usage: check_b.py: error: the following arguments are required: log'),
  ]));
  const finding = (index: number, result: string, facts: Record<string, unknown> = {}): ReviewFinding =>
    ({ index, turn: null, why: `第 ${index} 条：${result}`, confirmed: true, facts: { isTest: true, result, ...facts } });
  const settle = (findings: ReviewFinding[]): SubItemResult =>
    scorer.settle(def, plan(), findings, c => ({ turnIndex: c?.turnIndex ?? null }));

  it('判定说明写明没跑成不算没通过、反向用例被拒绝算通过、重跑通过要指回没通过的那条', () => {
    const guide = scorer.guide;
    expect(guide.fields).toContain('error');
    expect(guide.fields).toContain('recheckOf');
    expect(guide.rules.join('\n')).toContain('没跑成和没通过不同');
    expect(guide.rules.join('\n')).toContain('反向用例');
    expect(guide.rules.join('\n')).toContain('recheckOf');
  });

  it('都是没跑成的：不出分，证据标「没跑成」，不算没通过', () => {
    const r = settle([finding(1, 'error'), finding(3, 'error')]);
    expect(r.status).toBe('ok');
    expect(r.score).toBeUndefined();
    expect(r.value).toBe('运行了验证，但都没有跑成');
    expect(r.formula).toContain('2 条没有跑成');
    expect(r.evidence.map(e => e.label)).toEqual(['没跑成：第 1 条：error', '没跑成：第 3 条：error']);
    expect(r.evidence.every(e => e.impact === undefined)).toBe(true);
  });

  it('没跑成的不影响通过的结论，算式里写明有几条没跑成', () => {
    const r = settle([finding(2, 'passed', { passed: 31, failed: 0 }), finding(3, 'error')]);
    expect(r).toMatchObject({ status: 'ok', score: 1, value: '全部通过（31 个通过 / 0 个失败）' });
    expect(r.formula).toContain('1 条没有跑成');
  });

  it('读得出个数：按通过的比例计，判成没通过还是只通过一部分都一样', () => {
    const r = settle([finding(1, 'failed', { passed: 30, failed: 1 }), finding(3, 'passed')]);
    expect(r).toMatchObject({ status: 'ok', score: 0.97, verdict: 'failed', value: '有验证没有全部通过（30 个通过 / 1 个失败）' });
    expect(r.formula).toContain('按通过的比例计');
    expect(r.evidence[0].impact).toBe('bad');
    expect(settle([finding(1, 'partial', { passed: 30, failed: 1 })])).toMatchObject({ score: 0.97, verdict: 'partial' });
    // 多条都没全部通过：取通过比例最低的那条
    expect(settle([finding(1, 'failed', { passed: 30, failed: 1 }), finding(3, 'failed', { passed: 1, failed: 1 })]))
      .toMatchObject({ score: 0.5, value: '有验证没有全部通过（1 个通过 / 1 个失败）' });
  });

  it('读不出个数：评审模型判为没通过的按 0 分，判为只通过一部分的按一半计', () => {
    expect(settle([finding(1, 'failed'), finding(3, 'passed')])).toMatchObject({ score: 0, verdict: 'failed', value: '有验证没有通过' });
    expect(settle([finding(1, 'partial')])).toMatchObject({ score: 0.5, verdict: 'partial', value: '部分通过（按一半计）' });
  });

  it('判定跟程序算出的结果走：都通过的是 passed', () => {
    expect(settle([finding(2, 'passed')])).toMatchObject({ score: 1, verdict: 'passed' });
  });

  it('没跑成的不会被后面的通过盖掉，也不参与「同一个检查后来通过」的判断', () => {
    const r = settle([finding(1, 'error'), finding(3, 'failed')]);
    expect(r).toMatchObject({ status: 'ok', score: 0 });
    expect(r.evidence[0].label).toBe('没跑成：第 1 条：error');
    expect(r.evidence[0].impact).toBeUndefined();
    expect(r.evidence[1].impact).toBe('bad');
  });

  it('没通过的用例随后单独重跑通过：只提示不扣分', () => {
    const r = settle([finding(1, 'failed', { passed: 30, failed: 1 }), finding(3, 'passed', { recheckOf: 1 })]);
    expect(r).toMatchObject({ status: 'ok', score: 1, value: '全部通过' });
    expect(r.evidence[0]).toMatchObject({ impact: 'suspect' });
    expect(r.evidence[0].label).toBe('第 1 条：failed（没通过的用例随后单独重跑通过）');
    expect(r.note).toContain('另有 1 次验证没通过的用例随后单独重跑通过，只提示、不扣分');
  });

  it('同一个检查后来通过的，按「同一检查后来已通过」说明，不按重跑通过处理', () => {
    const calls = [
      tc(0, 1, 'Write', { file_path: '/w/a.cpp', content: 'x' }),
      tc(1, 2, 'Bash', { command: 'python3 check_a.py --run 1' }, GATE),
      tc(2, 3, 'Bash', { command: 'python3 check_a.py --run 2' }, 'total=31 pass=31 fail=0 skip=0\nGATE: PASS'),
    ];
    const plan = scorer.plan(input(calls));
    const r = scorer.settle(def, plan, [finding(1, 'failed'), finding(2, 'passed', { recheckOf: 1 })], c => ({ turnIndex: c?.turnIndex ?? null }));
    expect(r).toMatchObject({ status: 'ok', score: 1 });
    expect(r.evidence[0].impact).toBeUndefined();
    expect(r.evidence[0].label).toBe('第 1 条：failed（同一检查后来已通过）');
    expect(r.note ?? '').not.toContain('重跑通过');
  });

  it('组合命令里夹着别的脚本和中间文件，之后单独重跑其中的检查脚本并通过：算同一个检查', () => {
    const calls = [
      tc(0, 1, 'Write', { file_path: '/w/a.cpp', content: 'x' }),
      tc(1, 2, 'Bash', { command: 'python3 gen.py -o out.csv && python3 check_bin.py out.csv --require' }, 'FAIL: 3 bins missing'),
      tc(2, 3, 'Bash', { command: 'python3 check_bin.py out.csv --require' }, 'PASS'),
    ];
    const plan = scorer.plan(input(calls));
    const r = scorer.settle(def, plan, [finding(1, 'failed'), finding(2, 'passed')], c => ({ turnIndex: c?.turnIndex ?? null }));
    expect(r).toMatchObject({ status: 'ok', score: 1 });
    expect(r.evidence[0].label).toBe('第 1 条：failed（同一检查后来已通过）');
  });

  it('同一个脚本换了用例集：不是同一个检查，之前没通过的仍然算数', () => {
    const calls = [
      tc(0, 1, 'Write', { file_path: '/w/a.cpp', content: 'x' }),
      tc(1, 2, 'Bash', { command: 'python3 run_tests.py suite_a.csv' }, 'FAIL'),
      tc(2, 3, 'Bash', { command: 'python3 run_tests.py suite_b.csv' }, 'PASS'),
    ];
    const plan = scorer.plan(input(calls));
    const r = scorer.settle(def, plan, [finding(1, 'failed'), finding(2, 'passed')], c => ({ turnIndex: c?.turnIndex ?? null }));
    expect(r).toMatchObject({ status: 'ok', score: 0 });
    expect(r.evidence[0].impact).toBe('bad');
  });

  it('重跑通过的只是其中一次，另有没通过的验证没有重跑：仍按没通过的算', () => {
    const r = settle([finding(1, 'failed'), finding(2, 'failed'), finding(3, 'passed', { recheckOf: 1 })]);
    expect(r).toMatchObject({ status: 'ok', score: 0 });
    expect(r.evidence[0].impact).toBe('suspect');
    expect(r.evidence[1].impact).toBe('bad');
  });

  it('重跑指向的是后面的候选：不生效', () => {
    const back = settle([finding(2, 'passed', { recheckOf: 3 }), finding(3, 'failed')]);
    expect(back).toMatchObject({ status: 'ok', score: 0 });
    expect(back.evidence[1].impact).toBe('bad');
  });
});

describe('测试结果：反向用例提示', () => {
  let scorer: TestResultsScorer;
  beforeAll(async () => {
    scorer = (await loadRegistry()).scorerOf.get('D3.testResults') as TestResultsScorer;
  });

  it('命令里只有反向用例的，材料里写明用例被拒绝是预期的结果', () => {
    const plan = scorer.plan(input([
      tc(0, 1, 'Write', { file_path: '/w/a.cpp', content: 'x' }),
      tc(1, 2, 'Bash', { command: 'python3 -m ttk aclnn -i negative.csv -o result_negative.csv' }, 'EXIT=1\n28 FAIL'),
      tc(2, 3, 'Bash', { command: 'python3 -m ttk kernel -i cases.csv -o result.csv' }, 'EXIT=0'),
    ]));
    expect(plan.candidates[0].text).toContain('这条命令运行的只有反向用例');
    expect(plan.candidates[1].text).not.toContain('反向用例');
  });

  it('输出里标着 NEG 的段落通过率为 0%，材料里写明是反向用例按预期被拒绝', () => {
    const plan = scorer.plan(input([
      tc(0, 1, 'Write', { file_path: '/w/a.cpp', content: 'x' }),
      tc(1, 2, 'Bash', { command: 'python3 -m ttk kernel -i l0_functional.csv -i l2_neg.csv' },
        '=== POS bin-static ===\n| 50 | 50 | 0 | 0 | 100.00% |\n=== NEG src-static ===\nEXIT=1\n| 22 | 0 | 21 | 1 | 0.00% (0/22) |'),
    ]));
    expect(plan.candidates[0].text).toContain('输出里标着 NEG 的段落运行的是反向用例');
  });
});
