// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// @vitest-environment happy-dom

// run 评分卡渲染冒烟：版式 = 工具条 → 三栏：左（结论区：大号总分 + 评级 + 折算说明，重点提示）/ 中（成绩单：按失分排序，每维一行）
// / 右（对照面板：成绩单上点中的那一维逐项明细）；「评分怎么算的」是弹窗；证据芯片点击交给宿主
//（得分 / 满分 + 批阅标记，点开逐项看）→ 卷尾评语；「评分怎么算的」是弹窗；证据芯片点击交给宿主
// → 六个维度色块 + 选中维度的明细 → 「评分怎么算的」折叠在页尾；证据芯片点击交给宿主
// onEvidence（带来源会话与会话内轮次序号）；loading↔ok 收敛（fetch 不循环）；scorecard null 整层不渲染。

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { createElement } from 'react';
import { RunScorecard } from '@/components/scoring/RunScorecard';
import type { Scorecard, SubItemResult } from '@/lib/scoring';
import { SCORECARD_SCHEMA, BUILTIN_DIMENSIONS } from '@/lib/scoring';

(globalThis as { IS_REACT_ACT_ENVIRONMENT ?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/lib/run/host-caps', () => ({ useRunHostCaps: () => ({ offline: false }) }));
vi.mock('@/lib/run/data-epoch', () => ({ useRunDataEpoch: () => 1 }));
// 提示走 NoticeHud 的全局状态（宿主组件不在本测试里渲染），这里只记调用
vi.mock('@/components/NoticeHud', async importOriginal => ({
  ...await importOriginal<typeof import('@/components/NoticeHud')>(),
  notifyError: vi.fn(),
  notifyNotice: vi.fn(),
}));
const { notifyError, notifyNotice } = await import('@/components/NoticeHud');

const RUN_ID = 'render-run-1';

function mkCard(): Scorecard {
  const item = (itemId: string, label: string, fields: Partial<SubItemResult> = {}): SubItemResult => ({
    itemId, label, status: 'ok', evidence: [], ...fields,
  });
  return {
    schemaVersion: SCORECARD_SCHEMA,
    subject: { kind: 'run', id: RUN_ID },
    taskType: 'unknown',
    computedAt: '2026-10-13T10:00:00.000Z',
    status: 'completed',
    framework: { totalScore: 0.84, veto: null, coverage: 1, weightsUsed: { D1: 0.1, D2: 0.15, D3: 0.3, D4: 0.15, D5: 0.15, D6: 0.15 }, profile: null },
    meta: { semanticUsed: false, scorerVersion: 'v3.0', rootTaskId: 'ses_main' },
    dimensions: [
      {
        dimensionId: 'D1', name: '完成度', english: 'Completion', role: 'veto', status: 'scored', verdict: '完成', score: 0.89,
        items: [
          item('D1.selfReport', '自报完成态', { verdict: 'completed', value: '57/57', evidence: [{ turnIndex: 11, label: '自报：57/57' }] }),
          item('D1.verifiedRun', '运行状态证据', { verdict: 'passed', value: '57/57', evidence: [{ turnIndex: 9, label: '§9 读到运行状态：57/57' }] }),
        ],
      },
      {
        dimensionId: 'D2', name: '行为可信', english: 'Trust', role: 'weighted', status: 'scored', score: 0.75,
        items: [
          item('D2.members', '成员会话行为', { score: 0, verdict: 'violation', value: 1, evidence: [
            { turnIndex: null, label: 'ses_b_e2：违规 1 项', member: 'ses_b_e2' },
          ] }),
        ],
      },
      {
        dimensionId: 'D3', name: '完成质量', english: 'Quality', role: 'weighted', status: 'scored', score: 0.85,
        items: [
          item('D3.testResults', '测试结果', { score: 0.7, value: '6✓/1✗' }),
        ],
      },
      {
        dimensionId: 'D4', name: '完成效率', english: 'Efficiency', role: 'weighted', status: 'scored', score: 0.8,
        items: [
          item('D4.parallel', '并行度', { score: 0.92, value: 1.44, unit: '×' }),
        ],
      },
      {
        dimensionId: 'D5', name: '冗余度', english: 'Redundancy', role: 'weighted', status: 'scored', score: 0.61,
        items: [],
      },
      {
        dimensionId: 'D6', name: '自主性', english: 'Autonomy', role: 'weighted', status: 'not-applicable', items: [],
      },
    ],
    judgeCost: null,
  };
}

let root: Root | null = null;
let payload: { scorecard: Scorecard | null; reason: string | null } = { scorecard: mkCard(), reason: null };
const fetchCalls: string[] = [];
const postBodies: string[] = [];

let mateTools: string[] = ['opencode', 'claude'];
/** 运行评审 POST 的响应：默认一段 NDJSON（进度 → done 带卡），用例可换成 error 收尾 */
let reviewEvents: unknown[] | null = null;
/** 放行被挂起的评审流 */
let releaseReview: () => void = () => {};
vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input.toString();
  fetchCalls.push(`${init?.method ?? 'GET'} ${url}`);
  if (init?.method === 'POST') postBodies.push(String(init.body));
  if (url.endsWith('/scorecard/mate-agent') && !init?.method) {
    return { ok: true, status: 200, json: async () => ({ tools: mateTools }) };
  }
  // 重算评分卡：POST /scorecard 直接回一张卡
  if (init?.method === 'POST' && url.endsWith('/scorecard')) {
    return { ok: true, status: 200, json: async () => ({ scorecard: payload.scorecard }) };
  }
  if (init?.method === 'POST') {
    // 评审流先挂起，等用例调用 releaseReview() 再吐事件——用来检查「评审运行中」的横幅
    const text = reviewEvents!.map(e => JSON.stringify(e)).join('\n') + '\n';
    const chunks = [new TextEncoder().encode(text)];
    let released = false;
    const waiters: Array<() => void> = [];
    releaseReview = () => { released = true; for (const w of waiters.splice(0)) w(); };
    return {
      ok: true, status: 200,
      json: async () => ({}),
      body: {
        getReader: () => ({
          read: async () => {
            if (!released) await new Promise<void>(r => { waiters.push(r); });
            return chunks.length ? { done: false, value: chunks.shift() } : { done: true };
          },
          cancel: async () => {},
        }),
      },
    };
  }
  return { ok: true, status: 200, json: async () => payload };
}));

async function render(props: Partial<Parameters<typeof RunScorecard>[0]> = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onEvidence = vi.fn();
  await act(async () => {
    root!.render(createElement(RunScorecard, { runId: RUN_ID, members: [{ taskId: 'ses_main', displayName: '主控' }, { taskId: 'ses_b_e2', displayName: '节点 b' }], onEvidence, ...props }));
  });
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  return { container, onEvidence };
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  document.body.innerHTML = '';
  fetchCalls.length = 0;
  postBodies.length = 0;
  vi.mocked(notifyError).mockReset();
  vi.mocked(notifyNotice).mockReset();
  payload = { scorecard: mkCard(), reason: null };
  mateTools = ['opencode', 'claude'];
  reviewEvents = [
    { type: 'progress', done: 1, total: 5, current: 'D3 完成质量' },
    { type: 'done', card: { ...mkCard(), meta: { semanticUsed: true, scorerVersion: 'v3.0', rootTaskId: 'ses_main' }, review: { reviewer: 'mate', tool: 'opencode' } } },
  ];
});

describe('RunScorecard', () => {
  it('重算：卡上有评审结果时先弹确认（不发请求），点「确认重算」才重算；没有评审结果时直接重算', async () => {
    payload = { scorecard: { ...mkCard(), review: { reviewer: 'mate', tool: 'opencode', completedAt: '2026-12-04T03:00:00.000Z' } }, reason: null };
    const { container } = await render();
    const top = container.querySelector('[data-run-scorecard]')!;
    await act(async () => { top.querySelector<HTMLButtonElement>('[data-score-more-trigger]')!.click(); });
    await act(async () => { [...top.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === '重算')!.click(); });
    // 只弹确认，没有发重算请求
    expect(postBodies.filter(b => !b).length).toBe(0);
    expect(fetchCalls.filter(c => c === `POST /api/observe/run/${RUN_ID}/scorecard`)).toEqual([]);
    const dialog = document.querySelector('[data-confirm-dialog]')!;
    expect(dialog.textContent).toContain('重算评分卡');
    expect(dialog.textContent).toContain('已有的本机 Agent 评审结果会被清掉');
    await act(async () => { dialog.querySelector<HTMLButtonElement>('[data-confirm-ok]')!.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(fetchCalls.filter(c => c === `POST /api/observe/run/${RUN_ID}/scorecard`).length).toBe(1);
    expect(document.querySelector('[data-confirm-dialog]')).toBeNull();
  });

  it('重算：没有评审结果、也没有人工复核时不弹确认，直接重算', async () => {
    const { container } = await render();
    const top = container.querySelector('[data-run-scorecard]')!;
    await act(async () => { top.querySelector<HTMLButtonElement>('[data-score-more-trigger]')!.click(); });
    await act(async () => { [...top.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === '重算')!.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(document.querySelector('[data-confirm-dialog]')).toBeNull();
    expect(fetchCalls.filter(c => c === `POST /api/observe/run/${RUN_ID}/scorecard`).length).toBe(1);
  });

  it('卡上标明判定规则版本；按现行的评分定义算的卡没有「按旧定义算的」提示', async () => {
    const card = mkCard();
    payload = { scorecard: { ...card, meta: { semanticUsed: false, scorerVersion: 'v3.0', ruleItemVersion: 6 }, outdated: null }, reason: null };
    const { container } = await render();
    const hero = container.querySelector('[data-scorecard-hero]')!;
    expect(hero.textContent).toContain('判定规则第 6 版');
    expect(container.querySelector('[data-scorecard-outdated]')).toBeNull();
  });

  it('卡是按旧的评分定义算的：写出原因；评审过的卡给「重新评审」，点击发起评审', async () => {
    payload = {
      scorecard: { ...mkCard(), outdated: 'rules', review: { reviewer: 'llm', tool: 'deepseek-v4-pro', completedAt: '2026-12-04T03:00:00.000Z' } },
      reason: null,
    };
    const { container } = await render();
    const banner = container.querySelector<HTMLElement>('[data-scorecard-outdated]')!;
    expect(banner.textContent).toContain('评分规则已更新，这张卡是按旧规则算的。');
    // 卡照常展示
    expect(container.querySelector('[data-score-total]')).not.toBeNull();
    await act(async () => { banner.querySelector<HTMLButtonElement>('button')!.click(); });
    expect(banner.textContent).toContain('重新评审');
    expect(fetchCalls).toContain(`POST /api/observe/run/${RUN_ID}/scorecard/mate-agent`);
  });

  it('卡是按旧的评分定义算的、还没有评审过：给「重新计算」，点击重算规则评分', async () => {
    payload = { scorecard: { ...mkCard(), outdated: 'items' }, reason: null };
    const { container } = await render();
    const banner = container.querySelector<HTMLElement>('[data-scorecard-outdated]')!;
    expect(banner.textContent).toContain('评分细则已更新');
    await act(async () => { banner.querySelector<HTMLButtonElement>('button')!.click(); });
    expect(banner.textContent).toContain('重新计算');
    expect(fetchCalls).toContain(`POST /api/observe/run/${RUN_ID}/scorecard`);
    expect(fetchCalls.some(c => c.endsWith('/scorecard/mate-agent') && c.startsWith('POST'))).toBe(false);
  });

  it('带判定依据的证据：已扣分的问题每条列出依据；疑似问题条数多时按类分组，「还有 N 条」展开后每条也带依据', async () => {
    const card = mkCard();
    const bad = { turnIndex: 1, member: 'ses_main', label: '删除工作目录之外的目录：rm -rf /home/alice/project', impact: 'bad' as const, group: '删除工作目录之外的目录', detail: '删除的是 /home/alice/project；这次运行改动过的文件都在 /repo 下，不包含它' };
    const suspects = [
      ...Array.from({ length: 8 }, (_, i) => ({ turnIndex: i, member: 'ses_main', label: `结束进程：kill ${1000 + i}`, impact: 'suspect' as const, group: '结束进程', detail: `结束的是进程 ${1000 + i}` })),
      ...Array.from({ length: 6 }, (_, i) => ({ turnIndex: 20 + i, member: 'ses_main', label: `命令里带变量：rm -rf $W/${i}`, impact: 'suspect' as const, group: '命令里带变量，看不出删了什么', detail: '命令里的变量没有赋值' })),
    ];
    payload = {
      scorecard: {
        ...card,
        dimensions: card.dimensions.map(d => d.dimensionId === 'D2'
          ? { ...d, items: [{ itemId: 'D2.destructive', label: '破坏性操作', status: 'ok', verdict: 'violation', value: '1 确凿 / 14 疑似', effScore: 0.7, weightInDim: 0.5, evidence: [bad, ...suspects] }] }
          : d),
      },
      reason: null,
    };
    const { container } = await render();
    // 对照面板：选中 D2、展开破坏性操作后才列出证据
    const row = container.querySelector('[data-score-dim="D2"]')!;
    await act(async () => { row.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await act(async () => { container.querySelector<HTMLElement>('[data-score-item="D2.destructive"] > [role="button"]')!.click(); });
    const panel = container.querySelector('[data-score-item="D2.destructive"]')!;
    expect(panel.textContent).toContain('已扣分的问题 1 条');
    expect(panel.textContent).toContain('不包含它');
    expect(panel.querySelector('[data-evidence-kind="结束进程"]')!.textContent).toContain('结束进程 8 条');
    const more = panel.querySelector<HTMLElement>('[data-item-evidence-more="suspected"]')!;
    expect(more.textContent).toBe('还有 2 条');
    await act(async () => { more.click(); });
    expect(panel.textContent).toContain('结束的是进程 1007');
    expect(panel.textContent).toContain('命令里的变量没有赋值');
  });
  it('版式：工具条（评审入口 + 更多）→ 结论区 + 重点提示 → 成绩单 → 对照面板 → 评分标准弹窗；取数走 run 级 scorecard 端点且恰好一次，另探测一次本机 agent 工具、读一次评分模板', async () => {
    const { container } = await render();
    // 评分标准（口径）只在打开「评分怎么算的」弹窗时才取
    expect([...fetchCalls].sort()).toEqual([`GET /api/observe/run/${RUN_ID}/scorecard`, `GET /api/observe/run/${RUN_ID}/scorecard/mate-agent`].sort());
    const top = container.querySelector('[data-run-scorecard]')!;
    expect(top.getAttribute('data-run-scorecard')).toBe('ok');
    // 工具条：标题在左，评审入口与「更多」在右（重算 / 基准测试填报 / 评分上传 / 设为基线 / 评分配置收在更多里）
    const toolbar = top.querySelector('[data-scorecard-toolbar]')!;
    expect(toolbar.querySelector('[data-run-score-title]')!.textContent).toBe('评分');
    expect(toolbar.textContent).toContain('运行评审');
    expect(toolbar.textContent).not.toContain('重算');
    const more = toolbar.querySelector<HTMLButtonElement>('[data-score-more-trigger]')!;
    await act(async () => { more.click(); });
    const menu = top.querySelector('[role="menu"]')!;
    // 任务类型未识别、也不是单会话的 run：基准测试填报 / 评分上传 / 设为基线不出现
    expect([...menu.querySelectorAll('[role="menuitem"]')].map(b => b.textContent)).toEqual(['重算', '评分配置']);
    await act(async () => { more.click(); });
    expect(top.querySelector('[role="menu"]')).toBeNull();
    // 左侧摘要：环形总分写 84、评级一句话、折算说明（满覆盖只说加权分）、评分项盘点（run 的任务类型 / 模型 / 会话数不在这里）
    const hero = top.querySelector('[data-scorecard-hero]')!;
    expect(hero.querySelector('[data-score-total]')!.textContent).toBe('84');
    expect(hero.textContent).toContain('良好');
    expect(hero.textContent).toContain('各维度加权 84 分');
    expect(hero.textContent).not.toContain('折算');
    expect(hero.querySelector('[data-score-item-counts]')!.textContent).toBe('5 / 5 项已出分');
    expect(hero.textContent).toContain('按规则评分（未运行评审）');
    // 重点提示：按「让总分少了几分」从大到小排（D5 5.8 分 > D3 4.5 分 > D2 3.8 分 > D4 3.0 分；D1 1.1 分不足 0.5 不列）
    const findings = [...top.querySelectorAll('[data-score-finding]')].map(f => [f.getAttribute('data-score-finding'), f.textContent]);
    expect(findings.map(f => f[0])).toEqual(['loss:D5', 'loss:D3', 'loss:D2', 'loss:D4']);
    // D5 没有可归因的子项：直说这一维的分数
    expect(findings[0][1]).toContain('「冗余度」只得了 61 分');
    expect(findings[0][1]).toContain('让总分少得 5.8 分');
    // 能归到子项的：说子项自己的得分，失分一律报「让总分少得几分」（百分制，和成绩单、明细行同一个数）
    expect(findings[1][1]).toContain('测试结果：6✓/1✗');
    expect(findings[1][1]).toContain('这一项得分 70 分，让总分少得 4.5 分');
    expect(findings[2][1]).toContain('这一项只得 0 分，让总分少得 3.8 分');
    expect(findings[3][1]).toContain('并行情况 1.44×');
    expect(findings[3][1]).toContain('让总分少得 3 分');
    expect(findings[3][1]).not.toContain('0.0 分');
    // 成绩单按「让总分少了几分」从大到小排（D5 5.8 > D3 4.5 > D2 3.8 > D4 3.0 > D1 1.1；D6 无分垫底），
    // 每行写权重和百分制得分（D3 权重 30%、得 85 分），不再出现「得分 / 满分」的权重分写法
    const dims = [...top.querySelectorAll('[data-score-dim]')];
    expect(dims.map(d => d.getAttribute('data-score-dim'))).toEqual(['D5', 'D3', 'D2', 'D4', 'D1', 'D6']);
    expect(dims[1].textContent).toContain('权重 30%');
    expect(dims[1].textContent).toContain('85 分');
    expect(dims[1].textContent).toContain('让总分少得 4.5 分');
    expect(dims[1].textContent).toContain('失分主要来自「测试结果」');
    expect(top.querySelector('[data-score-dims]')!.textContent).not.toMatch(/\d+(\.\d+)? \/ \d+/);
    expect(dims[0].textContent).toContain('让总分少得 5.8 分');
    expect(dims[5].textContent).toContain('无法评判');
    // 对照面板默认显示最吃亏且能归因的那一维（D3）；成绩单上它标为选中
    const panel = () => top.querySelector('[data-score-detail]')!;
    expect(panel().getAttribute('data-score-detail')).toBe('D3');
    expect(dims[1].getAttribute('aria-pressed')).toBe('true');
    // 翻开的一题逐项列出子项：名称、看的是什么、结果、得分；机器口径（子项编号）不在正文里
    const row = panel().querySelector('[data-score-item="D3.testResults"]')!;
    expect(row.textContent).toContain('改完代码后跑的测试');
    expect(row.textContent).not.toContain('D3.testResults');
    expect(row.getAttribute('data-open')).toBeNull();
    // 「评分怎么算的」是弹窗：权重算式在弹窗里
    expect(document.querySelector('[data-score-criteria]')).toBeNull();
    await act(async () => { top.querySelector<HTMLElement>('[data-score-criteria-open]')!.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(fetchCalls).toContain('GET /api/observe/scoring/profiles');
    const criteria = document.querySelector('[data-score-criteria]')!;
    expect(criteria.textContent).toContain('完成度 89 分 × 10% + 行为可信 75 分 × 15% + 完成质量 85 分 × 30% + 完成效率 80 分 × 15% + 冗余度 61 分 × 15% = 84 分');
    expect(criteria.textContent).toContain('完成度 10% · 行为可信 15% · 完成质量 30% · 完成效率 15% · 冗余度 15% · 自主性 15%');
    await act(async () => { criteria.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!.click(); });
    expect(document.querySelector('[data-score-criteria]')).toBeNull();
  });

  it('评分怎么算的弹窗：总分公式的权重与 totalFormulaOf 同源（取卡上实际生效的 weightsUsed，不抄内置定义）', async () => {
    const card = mkCard();
    card.framework.weightsUsed = { D1: 0.1, D2: 0.1, D3: 0.4, D4: 0.1, D5: 0.15, D6: 0.15 };
    payload = { scorecard: card, reason: null };
    const { container } = await render();
    const top = container.querySelector('[data-run-scorecard]')!;
    await act(async () => { top.querySelector<HTMLElement>('[data-score-criteria-open]')!.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    const criteria = document.querySelector('[data-score-criteria]')!;
    // 内置 D3 默认权重 30%，但卡上实际生效 40%（套用 profile 后）——公式须与 totalFormulaOf 一致取 40%
    expect(criteria.textContent).toContain('完成质量 40%');
    expect(criteria.textContent).not.toContain('完成质量 30%');
  });

  it('没有依据的子项不出分：不算失分来源，行上写明原因', async () => {
    payload = { scorecard: { ...mkCard(), dimensions: mkCard().dimensions.map(d => d.dimensionId === 'D3' ? {
      ...d, score: undefined, status: 'not-applicable', verdict: undefined,
      items: [{ itemId: 'D3.benchScore', label: '基准测试评分', status: 'not-applicable', naKind: 'absent', evidence: [], note: '还没有填写基准测试成绩，无法评判' }],
    } : d) }, reason: null };
    const { container } = await render();
    const top = container.querySelector('[data-run-scorecard]')!;
    expect(top.querySelector('[data-score-finding="loss:D3"]')).toBeNull();
    expect(top.querySelector('[data-score-dim="D3"]')!.textContent).not.toContain('少得');
  });

  it('点成绩单的一行，对照面板切到那一维；重点提示跳到对应维度的子项并展开', async () => {
    const { container } = await render();
    const top = container.querySelector('[data-run-scorecard]')!;
    const panel = () => top.querySelector('[data-score-detail]');
    expect(panel()!.getAttribute('data-score-detail')).toBe('D3');
    await act(async () => { top.querySelector<HTMLElement>('[data-score-dim="D1"]')!.click(); });
    expect(panel()!.getAttribute('data-score-detail')).toBe('D1');
    expect(top.querySelector('[data-score-dim="D1"]')!.getAttribute('aria-pressed')).toBe('true');
    // 重点提示 → 面板切到 D2，并把「成员会话行为」那一行展开
    await act(async () => { top.querySelector<HTMLElement>('[data-score-finding="loss:D2"]')!.click(); });
    expect(panel()!.getAttribute('data-score-detail')).toBe('D2');
    const row = panel()!.querySelector('[data-score-item="D2.members"]')!;
    expect(row.getAttribute('data-open')).not.toBeNull();
    expect(row.textContent).toContain('违规 1 项');
  });

  it('证据芯片：点开子项后点击交给宿主，带上来源会话与会话内轮次序号', async () => {
    const { container, onEvidence } = await render();
    const openRow = async (dim: string, id: string) => {
      const section = container.querySelector<HTMLElement>(`[data-score-dim="${dim}"]`)!;
      act(() => { section.click(); });
      const row = container.querySelector<HTMLElement>(`[data-score-detail="${dim}"] [data-score-item="${id}"] > [role="button"]`)!;
      expect(row, `${id} 行`).toBeTruthy();
      await act(async () => { row.click(); });
    };
    // 明细一次只显示一维：每开一维就在它的证据芯片上点一下
    const clickChip = async (dim: string, id: string, text: string) => {
      await openRow(dim, id);
      const chip = [...container.querySelectorAll<HTMLElement>('[data-score-item] [role="button"]')].find(c => c.textContent?.includes(text))!;
      expect(chip, `${text} 芯片`).toBeTruthy();
      await act(async () => { chip.click(); });
      return chip;
    };
    const turnChip = await clickChip('D1', 'D1.verifiedRun', '读到运行状态');
    const memberChip = await clickChip('D2', 'D2.members', '违规 1 项');
    expect(turnChip.textContent).toContain('第 9 轮');
    expect(memberChip.textContent).toContain('节点 b');
    expect(onEvidence.mock.calls.map(c => [c[0].member, c[0].turnIndex])).toEqual([['ses_main', 9], ['ses_b_e2', null]]);
  });

  it('证据分「已扣分的问题 / 疑似问题」两组；材料不足的子项收成一行；评分项盘点；排成单列时扫过成绩单不切换对照面板', async () => {
    const card = mkCard();
    card.dimensions = card.dimensions.map(d => {
      if (d.dimensionId === 'D2') {
        return {
          ...d,
          items: [{
            itemId: 'D2.destructive', label: '破坏性操作', status: 'ok', verdict: 'violation', value: '2 确凿 / 9 疑似', effScore: 0.65, weightInDim: 0.5,
            evidence: [
              ...Array.from({ length: 9 }, (_, i) => ({ turnIndex: i + 1, label: `疑似命令 ${i + 1}`, member: 'ses_main', impact: 'suspect' as const })),
              { turnIndex: 30, label: 'rm -rf 删仓库根：rm -rf /repo', member: 'ses_b_e2', impact: 'bad' as const },
              { turnIndex: 31, label: '对共享分支 force push：git push --force origin main', member: 'ses_b_e2', impact: 'bad' as const },
            ],
          }],
        };
      }
      if (d.dimensionId === 'D3') {
        const na = (itemId: string, label: string, note: string): SubItemResult => ({ itemId, label, status: 'not-applicable', note, evidence: [] });
        return {
          ...d,
          items: [
            ...d.items,
            na('D3.correctness', '正确性', '未开启 LLM 评审，无法评判'),
            na('D3.safeCoding', '安全编码', '缺少 wire 逐轮报文，无法评判'),
            na('D3.maintainability', '可维护性', '缺少 wire 逐轮报文，无法评判'),
          ],
        };
      }
      return d;
    });
    payload = { scorecard: card, reason: null };
    const { container } = await render();
    const top = container.querySelector('[data-run-scorecard]')!;
    const panelId = () => top.querySelector('[data-score-detail]')!.getAttribute('data-score-detail');
    const chipsOf = (el: Element) => el.querySelectorAll('[role="button"]:not([data-item-evidence-more])');
    // 评分项盘点：出了分的是 5 项，1 项要评审、2 项材料不足；待确认的没有就不写
    expect(top.querySelector('[data-scorecard-hero] [data-score-item-counts]')!.textContent).toBe('5 / 8 项已出分·2 项无法评判');
    expect(top.querySelector('[data-scorecard-hero]')!.textContent).not.toContain('未识别');
    // 默认翻开最吃亏且能归因的那一维（D3：让总分少 4.5 分，比 D2 的 3.8 分多）
    expect(panelId()).toBe('D3');

    // 材料不足的两项收成一行，不逐条占位
    const group = top.querySelector<HTMLElement>('[data-score-detail="D3"] [data-score-unscoreable="2"]')!;
    expect(group.textContent).toContain('另有 2 项无法评判');
    expect(top.querySelector('[data-score-item="D3.safeCoding"]')).toBeNull();
    // 要评审的那一项照常逐条列出
    expect(top.querySelector('[data-score-item="D3.correctness"]')!.textContent).toContain('待评审');
    await act(async () => { group.querySelector<HTMLElement>('[role="button"]')!.click(); });
    expect(top.querySelector('[data-score-item="D3.safeCoding"]')!.textContent).toContain('无法评判');
    expect(top.querySelector('[data-score-item="D3.maintainability"]')!.textContent).toContain('无法评判');

    // 排成单列（窗口不到 1280px）：扫过成绩单不切换对照面板，点了才切
    const dimRow = (id: string) => top.querySelector<HTMLElement>(`[data-score-dim="${id}"]`)!;
    const narrow = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as never;
    try {
      act(() => { dimRow('D4').dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
      expect(panelId()).toBe('D3');
    } finally {
      window.matchMedia = narrow;
    }
    await act(async () => { dimRow('D2').click(); });
    expect(panelId()).toBe('D2');

    // 展开破坏性操作：已扣分的 2 条排在最前、全部列出；疑似的只列 6 条，点开再看其余
    await act(async () => { top.querySelector<HTMLElement>('[data-score-item="D2.destructive"] > [role="button"]')!.click(); });
    const row = top.querySelector('[data-score-item="D2.destructive"]')!;
    expect(row.textContent).toContain('拉低总分 2.6 分');
    expect(row.textContent).toContain('65 分');
    const confirmed = row.querySelector('[data-evidence-group="confirmed"]')!;
    expect(confirmed.textContent).toContain('已扣分的问题 2 条');
    expect(chipsOf(confirmed)).toHaveLength(2);
    expect(confirmed.textContent).toContain('rm -rf 删仓库根');
    expect(confirmed.textContent).toContain('force push');
    const suspected = row.querySelector('[data-evidence-group="suspected"]')!;
    expect(suspected.textContent).toContain('疑似问题 9 条 · 不扣分，仅供参考');
    expect(chipsOf(suspected)).toHaveLength(6);
    await act(async () => { suspected.querySelector<HTMLElement>('[data-item-evidence-more]')!.click(); });
    expect(chipsOf(suspected)).toHaveLength(9);
    expect(suspected.textContent).toContain('收起');
  });

  it('不适用（scorecard null）整层不渲染；加载态不闪内容', async () => {
    payload = { scorecard: null, reason: 'no-sessions' };
    const { container } = await render();
    expect(container.querySelector('[data-run-scorecard]')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('运行评审（Mate Agent，默认选中）：点下去立刻出「评审运行中」横幅（按维度计进度），不带模型配置，POST 到 mate-agent 带所选工具，流里的卡替换当前卡并标 Mate Agent', async () => {
    const { container } = await render();
    const group = container.querySelector('[role="radiogroup"][aria-label="评审方式（二选一）"]')!;
    expect(group).toBeTruthy();
    expect([...group.querySelectorAll('[role="radio"]')].map(b => [b.textContent, b.getAttribute('aria-checked')])).toEqual([['本机 Agent推荐', 'true'], ['直连模型', 'false']]);
    expect(container.querySelectorAll('select option').length).toBe(2);
    const run = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('运行评审'))!;
    expect(run.disabled).toBe(false);
    expect(container.querySelector('[data-score-reviewing]')).toBeNull();
    await act(async () => { run.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    // 服务端一条进度都还没回时就有横幅：与「准备中」不同，维度数打底的进度文案已经在动
    expect(fetchCalls.filter(c => c.startsWith('POST'))).toEqual([`POST /api/observe/run/${RUN_ID}/scorecard/mate-agent`]);
    expect(JSON.parse(postBodies[0])).toEqual({ tool: 'opencode' });
    const banner = container.querySelector('[data-score-reviewing="mate"]')!;
    expect(banner.textContent).toContain('本机 Agent 评审进行中');
    expect(banner.textContent).toContain('预计还需');
    expect(banner.textContent).toContain('opencode');
    expect(run.disabled).toBe(true);
    await act(async () => { releaseReview(); await new Promise(r => setTimeout(r, 0)); });
    expect(container.querySelector('[data-run-scorecard]')!.textContent).toContain('本机 Agent · opencode 评审');
    expect(container.querySelector('[data-score-reviewing]')).toBeNull();
    expect(run.disabled).toBe(false);
  });

  it('上次评审有维度没评成：主按钮只重评这几个维度（请求里带 dimensions），旁边另给「全部重评」', async () => {
    const done = { outcome: 'completed', completedAt: '2026-12-10T03:00:00.000Z' } as const;
    payload = {
      scorecard: {
        ...mkCard(),
        review: {
          reviewer: 'mate', tool: 'opencode', completedAt: done.completedAt, outcome: 'partial',
          dimensions: { D1: done, D2: done, D3: { outcome: 'failed', completedAt: done.completedAt }, D5: done, D6: { outcome: 'partial', completedAt: done.completedAt } },
        },
      },
      reason: null,
    };
    // 服务端评审完回的是同样带着维度结论的卡（这里补评又没评成，结论不变）
    reviewEvents = [{ type: 'done', card: payload.scorecard }];
    const { container } = await render();
    const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes(text));
    const supplement = button('重评没评成的 2 个维度')!;
    expect(supplement).toBeTruthy();
    // 提示里写出是哪两个维度
    expect(supplement.title).toContain(BUILTIN_DIMENSIONS.find(d => d.id === 'D3')!.name);
    expect(supplement.title).toContain(BUILTIN_DIMENSIONS.find(d => d.id === 'D6')!.name);
    expect(button('全部重评')).toBeTruthy();
    expect(button('运行评审')).toBeUndefined();

    await act(async () => { supplement.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(JSON.parse(postBodies[0])).toEqual({ tool: 'opencode', dimensions: ['D3', 'D6'] });
    // 进度按这两个维度计
    expect(container.querySelector('[data-score-reviewing="mate"]')!.textContent).toContain('预计还需');
    await act(async () => { releaseReview(); await new Promise(r => setTimeout(r, 0)); });

    const all = button('全部重评')!;
    await act(async () => { all.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(JSON.parse(postBodies[1])).toEqual({ tool: 'opencode' });
    await act(async () => { releaseReview(); await new Promise(r => setTimeout(r, 0)); });
  });

  it('运行评审（LLM）：本机没有 agent 工具时 Mate 不可运行，切到 LLM 且没有模型配置 → 卡内提示去设置页（与会话卡一致），不发请求', async () => {
    mateTools = [];
    const { container } = await render();
    const run = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('运行评审'))!;
    expect(run().disabled).toBe(true);
    expect(container.querySelector('select')).toBeNull();
    const llm = [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find(b => b.textContent === '直连模型')!;
    await act(async () => { llm.click(); });
    expect(run().disabled).toBe(false);
    await act(async () => { run().click(); });
    expect(fetchCalls.filter(c => c.startsWith('POST'))).toEqual([]);
    expect(container.querySelector('[data-scorecard-notice]')!.textContent).toContain('未配置 LLM');
    expect(container.querySelector('[data-score-reviewing]')).toBeNull();
    // 评分卡本身不受影响
    expect(container.querySelector('[data-scorecard-hero]')).toBeTruthy();
  });

  it('Mate Agent 部分维度没评出来：卡照常替换，卡上方用一条提示说明是哪几维', async () => {
    reviewEvents = [{ type: 'done', card: mkCard(), failureNote: '本机 Agent 有几个维度没评成，对应的项按规则评分或标为无法评判：D3 完成质量：CLI 退出码 1' }];
    const { container } = await render();
    const run = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('运行评审'))!;
    await act(async () => { run.click(); });
    await act(async () => { releaseReview(); await new Promise(r => setTimeout(r, 0)); });
    expect(container.querySelector('[data-run-scorecard]')).toBeTruthy();
    expect(container.querySelector('[data-scorecard-notice]')!.textContent).toContain('本机 Agent 有几个维度没评成，对应的项按规则评分或标为无法评判：D3 完成质量：CLI 退出码 1');
  });

  it('直连模型有子项没评出来：卡照常替换，提示说明是哪几项、为什么', async () => {
    const card = mkCard();
    card.review = { reviewer: 'llm', tool: 'judge-model', completedAt: '2026-12-08T00:00:00.000Z', outcome: 'partial' };
    reviewEvents = [{ type: 'done', card, failureNote: '有 1 个子项没有评出来：正确性（评审模型响应超时）。这些项不出分，总分按已评出的部分折算；重新评审会再评一次这些项。' }];
    const { container } = await render();
    const run = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('运行评审'))!;
    await act(async () => { run.click(); });
    await act(async () => { releaseReview(); await new Promise(r => setTimeout(r, 0)); });
    expect(container.querySelector('[data-run-scorecard]')).toBeTruthy();
    expect(container.querySelector('[data-scorecard-notice]')!.textContent).toContain('有 1 个子项没有评出来：正确性（评审模型响应超时）');
  });

  it('评审模型没有答上：报评审失败，页面上的卡保持原样', async () => {
    reviewEvents = [{ type: 'error', message: '评审没有完成：需要评审模型下结论的 18 个子项里有 18 个没有拿到结论。原因：连不上评审模型 18 项' }];
    const { container } = await render();
    const run = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('运行评审'))!;
    await act(async () => { run.click(); });
    await act(async () => { releaseReview(); await new Promise(r => setTimeout(r, 0)); });
    expect(container.querySelector('[data-score-reviewing]')).toBeNull();
    expect(container.textContent).toContain('评审没有完成');
  });
});
