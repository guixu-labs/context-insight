// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 数据仓上传的取消（真实 bare 远端）：开始前取消、导出材料后取消、推送中途取消，
// 取消后远端没有新提交；任务登记表的进度查询与取消。

import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { importSession } from '../../src/lib/ingest/data-service.ts';
import { seedLakeConfig, switchLakeConfig } from '../helpers/lake-env';

function git(cmd: string, cwd: string): string {
  return execSync(cmd, { cwd, stdio: 'pipe', timeout: 60_000 }).toString();
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lake-cancel-it-'));
const BARE = path.join(TMP, 'remote.git');
const SEED = path.join(TMP, 'seed');
const CACHE = path.join(TMP, 'cache');
const FIXTURES = path.join(TMP, 'fixtures');

execSync(`git init --bare -b main "${BARE}"`, { stdio: 'pipe' });
git('git config uploadpack.allowFilter true', BARE);
git('git config uploadpack.allowAnySHA1InWant true', BARE);
execSync(`git clone --quiet "${BARE}" "${SEED}"`, { stdio: 'pipe' });
fs.writeFileSync(path.join(SEED, 'README.md'), '# baseline it\n');
for (const d of ['contraction', 'others']) {
  fs.mkdirSync(path.join(SEED, d), { recursive: true });
  fs.writeFileSync(path.join(SEED, d, '.gitkeep'), '');
}
git('git add .', SEED);
git('git -c user.name=seed -c user.email=seed@t commit -q -m init', SEED);
git('git push -q origin main', SEED);
seedLakeConfig(TMP, { address: BARE });
process.env.LAKE_LFS = '0';
process.env.LAKE_CACHE_DIR = CACHE;

const prisma = new PrismaClient();
const lake = await import('../../src/lib/lake');
const { StageClock, UploadCancelledError } = await import('../../src/lib/lake/stage-clock');
const { beginUploadJob, cancelUploadJob, getUploadJob, finishUploadJob } = await import('../../src/lib/lake/upload-jobs');

const SID = 'cc-cancel-it-a';

const headOf = () => git('git rev-parse main', BARE).trim();

function writeFixture(sid: string, marker: string): string {
  fs.mkdirSync(FIXTURES, { recursive: true });
  const f = path.join(FIXTURES, `${sid}.jsonl`);
  fs.writeFileSync(f, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: `baseline IT ${marker}` }, timestamp: '2026-08-28T03:00:00.000Z', source: 'claude-proxy', x_lake: { schema: 'it-wire-evidence', version: 1, data: {} } }),
    JSON.stringify({ type: 'assistant', message: { id: `m_${sid}`, role: 'assistant', content: [{ type: 'text', text: `回复 ${marker}` }], model: 'test-model', usage: { input_tokens: 10, output_tokens: 2 } }, timestamp: '2026-08-28T03:00:05.000Z' }),
  ].join('\n') + '\n');
  return f;
}

async function importFixture(sid: string, marker: string): Promise<void> {
  const f = writeFixture(sid, marker);
  await importSession(f, sid, prisma, f, 'claude-jsonl');
}

afterAll(async () => {
  try { await prisma.session.deleteMany({ where: { taskId: SID } }); } catch { /* ignore */ }
  await prisma.$disconnect();
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('上传取消', () => {
  it('开始前就已取消：任何一步都不做，直接报「已取消」', async () => {
    await importFixture(SID, 'cancel-1');
    const before = headOf();
    const abort = new AbortController();
    abort.abort();
    const clock = new StageClock({ signal: abort.signal });
    await expect(lake.uploadLakeSession(prisma, SID, '提交人: 测试者\n内容描述: 开始前取消', undefined, undefined, undefined, undefined, null, clock))
      .rejects.toBeInstanceOf(UploadCancelledError);
    expect(headOf()).toBe(before);
  });

  it('导出材料之后取消：后面的步骤不再做，远端没有新提交；报错里写明停在哪一步之前', async () => {
    await importFixture(SID, 'cancel-2');
    const before = headOf();
    const abort = new AbortController();
    const seen: string[] = [];
    const clock = new StageClock({ signal: abort.signal, onChange: snap => {
      seen.push(snap.current ?? '');
      // 「补写说明」做完（回到没有当前阶段）就取消
      if (snap.current === null && snap.stages.annotate != null) abort.abort();
    } });
    const err = await lake.uploadLakeSession(prisma, SID, '提交人: 测试者\n内容描述: 导出后取消', undefined, undefined, undefined, undefined, null, clock)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadCancelledError);
    expect((err as Error).message).toContain('敏感信息清洗之前');
    expect(clock.stages.push).toBeUndefined();
    expect(headOf()).toBe(before);
    // 阶段变化都有通知（页面进度据此更新）
    expect(seen).toContain('stage');
    expect(seen).toContain('annotate');
  });

  it('推送中途取消：git 进程被结束，远端没有新提交', async () => {
    await importFixture(SID, 'cancel-3');
    const before = headOf();
    // 让远端的接收慢下来（服务端钩子），推送有足够长的时间处在进行中
    fs.writeFileSync(path.join(BARE, 'hooks', 'pre-receive'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    try {
      const abort = new AbortController();
      const clock = new StageClock({ signal: abort.signal, onChange: snap => { if (snap.current === 'push') setTimeout(() => abort.abort(), 300); } });
      const t = Date.now();
      await expect(lake.uploadLakeSession(prisma, SID, '提交人: 测试者\n内容描述: 推送中取消', undefined, undefined, undefined, undefined, null, clock))
        .rejects.toBeInstanceOf(UploadCancelledError);
      // 没有等钩子的 30 秒：推送被及时结束
      expect(Date.now() - t).toBeLessThan(20_000);
      expect(headOf()).toBe(before);
    } finally {
      fs.rmSync(path.join(BARE, 'hooks', 'pre-receive'), { force: true });
    }
    // 取消后再传一次：正常完成
    const up = await lake.uploadLakeSession(prisma, SID, '提交人: 测试者\n内容描述: 取消后重传');
    expect(up.unchanged).toBe(false);
    expect(headOf()).not.toBe(before);
  });
});

describe('上传任务登记', () => {
  it('进度查询与取消：进行中的任务可以取消；已结束的任务取消不了、返回它的最终状态', () => {
    const job = beginUploadJob('job-cancel-it', 'session');
    expect(getUploadJob('job-cancel-it')).toBe(job);
    expect(cancelUploadJob('no-such-job')).toBe('not-found');
    expect(cancelUploadJob('job-cancel-it')).toBe('running');
    expect(job.abort.signal.aborted).toBe(true);
    finishUploadJob(job, 'done');
    expect(cancelUploadJob('job-cancel-it')).toBe('done');
    expect(() => beginUploadJob('job-cancel-it', 'session')).not.toThrow();
  });
});
