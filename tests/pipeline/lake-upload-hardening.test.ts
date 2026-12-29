// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License for the specific language governing permissions and limitations under the License.

// 会话上传加固 IT（本地 bare 湖 + 真测试库，经路由 action 与编排层）：
//   ① 提交说明的密钥治理：--description 里粘贴的密钥在落仓前遮蔽，响应带
//      redacted；commit message 与 meta 快照都用治理后的文本
//   ② 上传成功后观测缓存失效（lake 视图缓存不失效要等过期才见新会话）
//   ③ 提交失败（pre-commit 钩子拒绝）：错误带 git 的原因、凭据被遮蔽、
//      提交说明临时文件不留在镜像里；移除钩子后重传自愈成功
//   ④ 克隆 / 批量预取失败不再吞错：错误信息与返回值里带原因
// env 必须在模块加载前设置（同 lake-native-upload 纪律）。
import { describe, it, expect, afterAll, vi } from 'vitest';
import { NextRequest } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { importSession } from '../../src/lib/ingest/data-service.ts';
import { seedLakeConfig } from '../helpers/lake-env';
import type { LakeRemote } from '../../src/lib/lake/remote';

// 路由级缓存失效观察点：包住真实实现，只记录调用次数
const { mockInvalidateObservationCaches } = vi.hoisted(() => ({ mockInvalidateObservationCaches: vi.fn() }));
vi.mock('@/lib/observe/invalidation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/observe/invalidation')>();
  return {
    ...actual,
    invalidateObservationCaches: () => {
      mockInvalidateObservationCaches();
      return actual.invalidateObservationCaches();
    },
  };
});

function git(cmd: string, cwd: string): string {
  return execSync(cmd, { cwd, stdio: 'pipe', timeout: 60_000 }).toString();
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lake-upload-hardening-'));
const BARE = path.join(TMP, 'remote.git');
const FIXTURES = path.join(TMP, 'fixtures');

execSync(`git init --bare -b main "${BARE}"`, { stdio: 'pipe' });
git('git config uploadpack.allowFilter true', BARE);
git('git config uploadpack.allowAnySHA1InWant true', BARE);
{
  const seed = path.join(TMP, 'seed');
  execSync(`git clone --quiet "${BARE}" "${seed}"`, { stdio: 'pipe' });
  fs.writeFileSync(path.join(seed, 'README.md'), '# lake upload hardening\n');
  fs.mkdirSync(path.join(seed, 'others'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'others', '.gitkeep'), '');
  git('git add .', seed);
  git('git -c user.name=seed -c user.email=seed@t commit -q -m init', seed);
  git('git push -q origin main', seed);
}

process.env.LAKE_LFS = '0';
seedLakeConfig(TMP, { address: BARE });

const SID = 'cc-upload-hardening-01';
const NOW = new Date();
const T0 = new Date(NOW.getTime() - 60_000).toISOString();
const T1 = new Date(NOW.getTime() - 30_000).toISOString();
const CAPTURE = path.join(FIXTURES, `${SID}.jsonl`);
fs.mkdirSync(FIXTURES, { recursive: true });
fs.writeFileSync(CAPTURE, [
  JSON.stringify({ type: 'user', message: { role: 'user', content: '上传加固场景首问' }, timestamp: T0, source: 'claude-proxy', x_lake: { schema: 'it-wire-evidence', version: 1, data: {} } }),
  JSON.stringify({ type: 'assistant', message: { id: 'msg_uh_1', role: 'assistant', content: [{ type: 'text', text: 'ok' }], model: 'test-model', usage: { input_tokens: 10, output_tokens: 2 } }, timestamp: T1 }),
].join('\n') + '\n');

const prisma = new PrismaClient();
const lake = await import('../../src/lib/lake');
const mirror = await import('../../src/lib/lake/mirror');
const remoteMod = await import('../../src/lib/lake/remote');
const route = await import('../../src/app/api/ingest/lake/route');

afterAll(async () => {
  try { await prisma.session.deleteMany({ where: { taskId: SID } }); } catch { /* ignore */ }
  await prisma.$disconnect();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function makeRequest(body: unknown): NextRequest {
  return new NextRequest('http://localhost/api/ingest/lake', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const uploadReq = (description: string) => makeRequest({
  action: 'upload', taskId: SID, framework: 'claude-code-proxy', description, category: 'others',
});

// 三种厂家形态的密钥样例（值是编造的，只用于规则命中）
const SECRETS = [
  'sk-ant-api03-AAAA1111BBBB2222CCCC3333DDDD4444EEEE5',
  'LTAIABCD1234EFGH5678IJKL',
  'AAAABBBBCCCCDDDD12345678',
];
const DIRTY_DESC = `提交人: 张三\n内容描述: 调试时用了 ${SECRETS[0]} 和 ${SECRETS[1]}\n备注: curl -H "Authorization: Bearer ${SECRETS[2]}" http://example.invalid`;
const CLEAN_DESC = '提交人: 张三\n内容描述: 干净的提交说明';

/** 仓里该会话位置最近一次提交的说明 + meta 快照（落仓的两处提交说明） */
function committedTexts(): { message: string; meta: string } {
  const message = git(`git log -1 --format=%B main -- others/${SID}/`, BARE);
  const meta = git(`git show main:others/${SID}/${SID}.meta.json`, BARE);
  return { message, meta };
}

describe('① 提交说明密钥治理（路由 upload action）', () => {
  it('提交说明带密钥：仓里的 commit message 与 meta 快照都已遮蔽，响应 redacted=true', async () => {
    await importSession(CAPTURE, SID, prisma, CAPTURE, 'claude-jsonl');
    const res = await route.POST(uploadReq(DIRTY_DESC));
    expect(res.status).toBe(200);
    const body = await res.json() as { sid: string; redacted: boolean; folder: string };
    expect(body.sid).toBe(SID);
    expect(body.redacted).toBe(true);

    const { message, meta } = committedTexts();
    for (const s of SECRETS) {
      expect(message).not.toContain(s);
      expect(meta).not.toContain(s);
    }
    // 遮蔽保留了前 4 位与后 4 位（与会话正文清洗同一套规则）
    expect(message).toContain('sk-a…EEE5');
    expect(message).toContain('Bearer AAAA…5678');
    // 提交人仍可读
    expect(message).toContain('提交人: 张三');
    const metaJson = JSON.parse(meta) as { x_lake: { data: { submitter: string; description: string } } };
    expect(metaJson.x_lake.data.submitter).toBe('张三');
    expect(metaJson.x_lake.data.description).toContain('sk-a…EEE5');
  });

  it('提交说明干净：内容原样落仓，redacted=false', async () => {
    const res = await route.POST(uploadReq(CLEAN_DESC));
    expect(res.status).toBe(200);
    expect((await res.json() as { redacted: boolean }).redacted).toBe(false);
    const { message, meta } = committedTexts();
    expect(message).toContain(CLEAN_DESC);
    const metaJson = JSON.parse(meta) as { x_lake: { data: { description: string } } };
    expect(metaJson.x_lake.data.description).toBe('干净的提交说明');
  });
});

describe('② 上传后观测缓存失效', () => {
  it('upload 成功后调用一次 invalidateObservationCaches；参数校验拒绝的请求不调用', async () => {
    mockInvalidateObservationCaches.mockClear();
    const ok = await route.POST(uploadReq(`${CLEAN_DESC}（第二次）`));
    expect(ok.status).toBe(200);
    expect(mockInvalidateObservationCaches).toHaveBeenCalledTimes(1);

    mockInvalidateObservationCaches.mockClear();
    const bad = await route.POST(makeRequest({ action: 'upload', description: CLEAN_DESC }));
    expect(bad.status).toBe(400);
    expect(mockInvalidateObservationCaches).not.toHaveBeenCalled();
  });

  it('缺提交人的上传被网关拒绝，不调用', async () => {
    mockInvalidateObservationCaches.mockClear();
    const noSubmitter = await route.POST(uploadReq('内容描述: 没有提交人'));
    expect(noSubmitter.status).not.toBe(200);
    expect(mockInvalidateObservationCaches).not.toHaveBeenCalled();
  });
});

describe('③ 提交失败：带出原因、遮蔽凭据、不留临时文件', () => {
  const TOKEN = 'glpat-HARDENING-TOKEN-0000000000';
  const remoteWithAuth: LakeRemote = {
    ...remoteMod.resolveLakeRemote(),
    pushAuth: { username: 'oauth2', password: TOKEN },
    pullAuth: { username: 'oauth2', password: TOKEN },
    storedAuth: false,
  };
  const mirrorDir = remoteWithAuth.cacheDir;
  const msgFile = path.join(mirrorDir, '_commit_msg.txt');
  const hookPath = path.join(mirrorDir, '.git', 'hooks', 'pre-commit');
  const DESC_B = '提交人: 张三\n内容描述: 第二版说明（内容有变化）';
  const DESC_C = '提交人: 张三\n内容描述: 第三版说明（钩子移除后重传）';

  it('成功上传后镜像里没有 _commit_msg.txt', async () => {
    expect(fs.existsSync(msgFile)).toBe(false);
    const r = await lake.uploadLakeSession(prisma, SID, DESC_B, remoteWithAuth, 'others');
    expect(r.redacted).toBe(false);
    expect(fs.existsSync(msgFile)).toBe(false);
    expect(committedTexts().message).toContain('第二版说明');
  });

  it('pre-commit 钩子拒绝：错误带钩子输出的原因、推送凭据被遮蔽、临时文件已删除', async () => {
    // 钩子回显推送凭据：git 的 stderr 可能带任何内容，出错误信息前必须遮蔽
    fs.writeFileSync(hookPath, `#!/bin/sh\necho "pre-commit rejected: ${TOKEN}" >&2\nexit 1\n`, { mode: 0o755 });
    try {
      const err = await lake.uploadLakeSession(prisma, SID, DESC_C, remoteWithAuth, 'others').then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toContain('git commit failed for session');
      expect(err!.message).toContain('pre-commit rejected');
      expect(err!.message).not.toContain(TOKEN);
      expect(err!.message).toContain('***');
      expect(fs.existsSync(msgFile)).toBe(false);
      // 远端没有被这次失败的提交推进
      expect(committedTexts().message).toContain('第二版说明');
    } finally {
      fs.rmSync(hookPath, { force: true });
    }
  });

  it('移除钩子后重传成功（镜像自愈），临时文件同样不残留', async () => {
    const r = await lake.uploadLakeSession(prisma, SID, DESC_C, remoteWithAuth, 'others');
    expect(r.unchanged).toBe(false);
    expect(fs.existsSync(msgFile)).toBe(false);
    expect(committedTexts().message).toContain('第三版说明');
  });

  it('describeGitFailure：去掉地址里内嵌的凭据与已知凭据值，超长截断', () => {
    const remote: LakeRemote = {
      ...remoteWithAuth,
      pullUrl: 'https://example.invalid/team/lake.git',
      pushUrl: 'https://example.invalid/team/lake.git',
    };
    const err = Object.assign(new Error('Command failed: git push'), {
      stderr: Buffer.from(`fatal: unable to access 'https://oauth2:${TOKEN}@example.invalid/team/lake.git/': The provided password or token is incorrect\nremote: http://user:another-pass@example.invalid/x.git`),
    });
    const text = mirror.describeGitFailure(err, remote);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('another-pass');
    expect(text).toContain('fatal: unable to access');
    expect(text).toContain('https://example.invalid/team/lake.git/');

    const long = mirror.describeGitFailure(new Error('x'.repeat(5000)), null);
    expect(long).toHaveLength('…（已截断）'.length + 2000);
    expect(mirror.describeGitFailure(new Error('  plain failure  '), null)).toBe('plain failure');
  });
});

describe('④ 克隆 / 批量预取失败不吞错', () => {
  it('异步克隆失败：错误信息带 git 的报错原文', async () => {
    const missing = path.join(TMP, 'no-such-remote.git');
    const bad: LakeRemote = {
      ...remoteMod.resolveLakeRemote(),
      pullUrl: missing,
      pushUrl: missing,
      pushAuth: null,
      pullAuth: null,
      cacheDir: path.join(TMP, 'cache-missing'),
    };
    const err = await mirror.ensureMirrorAsync(bad).then(() => null, (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('git clone 失败');
    expect(err!.message).toContain('does not exist');
    expect(err!.message).not.toContain('/api/lake-status');
    fs.rmSync(bad.cacheDir, { recursive: true, force: true });
  });

  it('批量预取不存在的对象：返回失败块数与原因，不抛错', () => {
    const remote = remoteMod.resolveLakeRemote();
    const r = mirror.prefetchBlobs(remote.cacheDir, ['0'.repeat(40), 'f'.repeat(40)]);
    expect(r.failed).toBe(1);
    expect(r.lastError).toBeTruthy();
    // 非法 oid 直接忽略，不算失败
    expect(mirror.prefetchBlobs(remote.cacheDir, ['not-an-oid'])).toEqual({ failed: 0, lastError: null });
  });
});
