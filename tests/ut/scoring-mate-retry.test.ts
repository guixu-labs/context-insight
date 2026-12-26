// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. Please do not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// Mate 保底重试（最多两次）：输出解析不出 JSON 时自动再评一次。
// mock 掉 spawn（不起真 agent）与物料导出（不碰 DB），只验证重试编排本身。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({ spawn: (...a: unknown[]) => spawnMock(...a), spawnSync: vi.fn() }));
vi.mock('../../src/lib/scoring/mate-agent/material', () => ({
  exportMaterial: vi.fn(async () => ({ dir: '/tmp/fake-mate' })),
  safeId: (s: string) => s.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80),
}));

/** 假 agent 进程：同步吐 stdout，下一拍 close(exitCode) */
function fakeChild(stdoutText: string, exitCode = 0) {
  return {
    stdout: { on: (_ev: string, cb: (d: Buffer) => void) => { if (stdoutText) cb(Buffer.from(stdoutText)); } },
    stderr: { on: () => {} },
    on: (ev: string, cb: (...a: unknown[]) => void) => { if (ev === 'close') setTimeout(() => cb(exitCode), 1); },
    kill: () => {},
  };
}

const GOOD = '{"dimensionId":"D6","items":[{"itemId":"D6.classification","value":0}]}';

describe('runMateAgentDimension 保底重试（最多两次）', () => {
  let logDir: string;

  beforeEach(() => {
    spawnMock.mockReset();
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mate-retry-test-'));
    process.env.MATE_AGENT_LOG_DIR = logDir;
  });

  afterEach(() => {
    delete process.env.MATE_AGENT_LOG_DIR;
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it('首次输出无 JSON → 自动重评一次成功：两次调用、无失败', async () => {
    spawnMock
      .mockReturnValueOnce(fakeChild('这是分析正文，但没有 JSON 对象'))
      .mockReturnValueOnce(fakeChild(`结论如上。\n${GOOD}`));
    const { runMateAgentDimension } = await import('../../src/lib/scoring/mate-agent/runner');
    const r = await runMateAgentDimension('retry-t1', null as never, 'D6', { tool: 'claude', timeoutMs: 1000 });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    // 重试 prompt 带强化指令与上次输出结尾
    const retryArgs = String(spawnMock.mock.calls[1][1][1]);
    expect(retryArgs).toContain('本次是重试');
    expect(retryArgs).toContain('这是分析正文');
    expect(r.parseError).toBeNull();
    expect(r.items).toHaveLength(1);
    expect(r.items![0].itemId).toBe('D6.classification');
  });

  it('首次成功不重试：只调用一次', async () => {
    spawnMock.mockReturnValueOnce(fakeChild(GOOD));
    const { runMateAgentDimension } = await import('../../src/lib/scoring/mate-agent/runner');
    const r = await runMateAgentDimension('retry-t2', null as never, 'D6', { tool: 'claude', timeoutMs: 1000 });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(r.parseError).toBeNull();
  });

  it('两次都失败：封顶不再重试，失败提示含「重试后仍失败」并留痕', async () => {
    spawnMock
      .mockReturnValueOnce(fakeChild('纯文字回复一'))
      .mockReturnValueOnce(fakeChild('纯文字回复二'));
    const { runMateAgentDimension } = await import('../../src/lib/scoring/mate-agent/runner');
    const r = await runMateAgentDimension('retry-t3', null as never, 'D6', { tool: 'claude', timeoutMs: 1000 });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(r.items).toBeNull();
    expect(r.parseError).toContain('重试后仍失败');
    expect(r.parseError).toContain(logDir);
    const logFile = r.parseError!.match(/见 (.+)）$/)?.[1];
    expect(logFile).toBeTruthy();
    expect(fs.readFileSync(logFile!, 'utf-8')).toContain('纯文字回复一');
    expect(fs.readFileSync(logFile!, 'utf-8')).toContain('─── 重试输出 ───');
    expect(fs.readFileSync(logFile!, 'utf-8')).toContain('纯文字回复二');
  });

  it('输出是合法 JSON 但子项列表是空的 → 自动补评一次，指令点名缺的子项', async () => {
    spawnMock
      .mockReturnValueOnce(fakeChild('{"dimensionId":"D6","items":[]}'))
      .mockReturnValueOnce(fakeChild(GOOD));
    const { runMateAgentDimension } = await import('../../src/lib/scoring/mate-agent/runner');
    const r = await runMateAgentDimension('retry-t5', null as never, 'D6', { tool: 'claude', timeoutMs: 1000 }, [{ id: 'D6.classification' }] as never[]);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    const again = String(spawnMock.mock.calls[1][1][1]);
    expect(again).toContain('D6.classification');
    expect(again).toContain('没有给出这些子项的结论');
    expect(r.parseError).toBeNull();
    expect(r.items).toHaveLength(1);
  });

  it('补评后仍缺子项：已有的结论保留，失败原因列出缺的子项并留痕（卡上按只完成一部分处理）', async () => {
    spawnMock
      .mockReturnValueOnce(fakeChild('{"dimensionId":"D6","items":[]}'))
      .mockReturnValueOnce(fakeChild(GOOD));
    const { runMateAgentDimension } = await import('../../src/lib/scoring/mate-agent/runner');
    const items = [{ id: 'D6.classification' }, { id: 'D6.stalled' }, { id: 'D6.progressReport' }] as never[];
    const r = await runMateAgentDimension('retry-t6', null as never, 'D6', { tool: 'claude', timeoutMs: 1000 }, items);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(r.items).toHaveLength(1);
    expect(r.parseError).toContain('有 2 处没有给出结论：D6.stalled；D6.progressReport');
    expect(r.parseError).toContain('重试后仍失败');
    expect(r.nonRetryable).toBe(false);
  });

  it('子项都给了结论（包括不适用）→ 不补评', async () => {
    spawnMock.mockReturnValueOnce(fakeChild('{"dimensionId":"D6","items":[{"itemId":"D6.classification","value":0},{"itemId":"D6.stalled","verdict":"na"}]}'));
    const { runMateAgentDimension } = await import('../../src/lib/scoring/mate-agent/runner');
    const r = await runMateAgentDimension('retry-t7', null as never, 'D6', { tool: 'claude', timeoutMs: 1000 }, [{ id: 'D6.classification' }, { id: 'D6.stalled' }] as never[]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(r.parseError).toBeNull();
  });

  it('候选复核子项：一条候选的结论都没给时补评并点名；给了一部分的算评过', async () => {
    const partial = '{"dimensionId":"D6","items":[{"itemId":"D6.progressReport","value":0,"evidence":[]}]}';
    const full = '{"dimensionId":"D6","items":[{"itemId":"D6.progressReport","value":0,"evidence":[{"index":1,"note":"没有说明进展","impact":"bad"},{"index":2,"note":"说明了进展","impact":"good"}]}]}';
    const one = '{"dimensionId":"D6","items":[{"itemId":"D6.progressReport","evidence":[{"index":2,"note":"说明了进展","impact":"good"}]}]}';
    const { runMateAgentDimension } = await import('../../src/lib/scoring/mate-agent/runner');
    const opts = { tool: 'claude', timeoutMs: 1000, candidateCounts: { 'D6.progressReport': 2 } } as never;
    const items = [{ id: 'D6.progressReport' }] as never[];
    // 给了一部分候选的结论就算评过（评审员对不相关的候选不逐条写结论是正常的）
    spawnMock.mockReturnValueOnce(fakeChild(one));
    const partly = await runMateAgentDimension('retry-t9', null as never, 'D6', opts, items);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(partly.parseError).toBeNull();

    spawnMock.mockReturnValueOnce(fakeChild(partial)).mockReturnValueOnce(fakeChild(full));
    const r = await runMateAgentDimension('retry-t8', null as never, 'D6', opts, items);
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(String(spawnMock.mock.calls[2][1][1])).toContain('D6.progressReport 的 2 条候选');
    expect(r.parseError).toBeNull();
  });

  it('模型服务额度用完（一行 JSON 错误、非零退出）→ 不重试，失败原因说人话', async () => {
    const quota = JSON.stringify({ type: 'error', error: { type: 'provider.quota', message: 'Free usage limit reached. Free models work in OpenCode (https://opencode.ai)' } });
    spawnMock.mockReturnValueOnce(fakeChild(quota, 1));
    const { runMateAgentDimension } = await import('../../src/lib/scoring/mate-agent/runner');
    const r = await runMateAgentDimension('retry-t4', null as never, 'D6', { tool: 'claude', timeoutMs: 1000 });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(r.items).toBeNull();
    expect(r.parseError).toContain('模型服务的额度已用完（provider.quota）');
    expect(r.parseError).not.toContain('重试后仍失败');
    expect(r.parseError).not.toContain('{"type"');
    expect(r.parseError).not.toContain('原始输出见');
  });

  it('各维度栽在同一个原因上：失败说明只说一遍，不按维度重复', async () => {
    const { mateFailureNote } = await import('../../src/lib/scoring/core/run-mate');
    const quota = '模型服务的额度已用完（provider.quota）：Free usage limit reached.';
    expect(mateFailureNote({ D1: quota, D2: quota, D3: quota })).toBe(quota);
    expect(mateFailureNote({ D1: quota, D2: '输出里没有可直接解析的 JSON 对象' })).toBe('完成度：模型服务的额度已用完（provider.quota）：Free usage limit reached.；行为可信：输出里没有可直接解析的 JSON 对象');
    expect(mateFailureNote({})).toBe('');
  });
});
