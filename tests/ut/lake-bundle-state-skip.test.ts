// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 带 state.tar.gz 的运行包（axcor with_state 导出，A4 / 设计稿 §4.4、§5.5 第五层）：对 insight 的
// 导入、列表与不带状态时完全一样，且**不取** state.tar.gz——
//   ① HTTP 面 action=bundle-import：交给导入 job 的物化目录里没有它（其余文件逐字节在）；
//      run 目录里也没有它
//   ② 镜像里它的 blob 仍缺失（partial clone 的 missing-blob 计数不变 = 没有预取；断言方式照
//      context-bay tests/lake/materialize-state-skip.test.ts）
//   ③ 同一运行包带与不带 state.tar.gz：导入 job 的结果一致；bundle-list 条目除 fileCount
//      多 1（它只是外围包里的一个文件，listBundles 不变）外字段一致
// 夹具：真实本地裸仓 + 两个逐字节同构的运行包（run-plain01 / run-state01）+ 真测试库。
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';
import { seedLakeConfig } from '../helpers/lake-env';
import type { ImportJobState } from '../../src/lib/run/import-service';

function git(cmd: string, cwd: string): string {
  return execSync(cmd, { cwd, stdio: 'pipe', timeout: 60_000 }).toString();
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lake-bundle-state-skip-'));
const BARE = path.join(TMP, 'remote.git');
const SEED = path.join(TMP, 'seed');
const HOME = path.join(TMP, 'home');
const PARADIGM = 'elementwise';
const PLAIN = 'run-plain01';
const STATE = 'run-state01';
const STATE_FILE = 'state.tar.gz';

execSync(`git init --bare -b main "${BARE}"`, { stdio: 'pipe' });
git('git config uploadpack.allowFilter true', BARE);
git('git config uploadpack.allowAnySHA1InWant true', BARE);
execSync(`git clone --quiet "${BARE}" "${SEED}"`, { stdio: 'pipe' });
fs.writeFileSync(path.join(SEED, 'README.md'), '# lake bundle state skip\n');
fs.writeFileSync(path.join(SEED, '.gitattributes'), '*.jsonl filter=lfs diff=lfs merge=lfs -text\n');
fs.mkdirSync(path.join(SEED, PARADIGM), { recursive: true });
fs.writeFileSync(path.join(SEED, PARADIGM, '.gitkeep'), '');

// 人造的状态归档：不透明字节流（不是 tar 也不是 gzip）——insight / context-bay 都不打开它
const STATE_BYTES = Buffer.from(`not-a-real-tar-gz: ${'x'.repeat(2048)}\n`);
const SESSION_LINES = [
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'state skip 导入' }, timestamp: '2026-10-10T03:00:00.000Z' }),
  JSON.stringify({ type: 'assistant', message: { id: 'msg_ss1', role: 'assistant', content: [{ type: 'text', text: '完成' }], model: 'test-model', usage: { input_tokens: 10, output_tokens: 2 } }, timestamp: '2026-10-10T03:00:05.000Z' }),
].join('\n') + '\n';

/** 一个运行包的全部文件（相对运行包根）：两个包除 id 与 state.tar.gz 外逐字节同构 */
function bundleFiles(runId: string, sid: string, withState: boolean): Record<string, string | Buffer> {
  const files: Record<string, string | Buffer> = {
    'workflow.json': `${JSON.stringify({
      schema: 'workflow-bundle', version: 1, id: runId, kind: 'workflow', name: `run ${runId}`, startedAt: null, finishedAt: null,
      data: {
        exportDataComplete: true,
        members: [{ id: sid, kind: 'session', name: `${sid} 执行`, startedAt: null, finishedAt: null, sessionId: sid, location: `sessions/${sid}` }],
        relations: [],
      },
    }, null, 2)}\n`,
    'workflow.schema.json': fs.readFileSync(path.resolve(__dirname, 'data/run/workflow-bundle.v1.schema.json'), 'utf-8'),
    'report.json': `${JSON.stringify({ graph_id: runId, status: 'passed', exportDataComplete: true, totals: { members: 1, relations: 0, session_files: 1 } })}\n`,
    'bundle.meta.json': `${JSON.stringify({ x_lake: { schema: 'cc-bundle-meta', version: 1, data: { runId, uploadedAt: '2026-10-10T03:00:00.000Z', submitter: 'state-skip', description: 'state.tar.gz 跳过', name: `run ${runId}`, sessionCount: 1, memberCount: 1 } } }, null, 2)}\n`,
    [`sessions/${sid}/${sid}.jsonl`]: SESSION_LINES,
    [`sessions/${sid}/${sid}.meta.json`]: `${JSON.stringify({ x_lake: { schema: 'cc-session-meta', version: 1, data: { producer: 'insight-export', framework: 'opencode', ccVersion: '1.19.0', sid } } })}\n`,
  };
  if (withState) files[STATE_FILE] = STATE_BYTES;
  return files;
}

const PLAIN_FILES = bundleFiles(PLAIN, 'ss-plain1', false);
const STATE_FILES = bundleFiles(STATE, 'ss-state1', true);
for (const [runId, files] of [[PLAIN, PLAIN_FILES], [STATE, STATE_FILES]] as const) {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(SEED, PARADIGM, runId, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}
git('git add .', SEED);
git('git -c user.name=seed -c user.email=seed@t commit -q -m "two bundles, one with state"', SEED);
git('git push -q origin main', SEED);
fs.rmSync(SEED, { recursive: true, force: true });

seedLakeConfig(TMP, { address: BARE });
process.env.LAKE_LFS = '0';
process.env.CONTEXT_INSIGHT_HOME = HOME;

const prisma = new PrismaClient();
const importService = await import('../../src/lib/run/import-service');
const { resolveLakeRemote } = await import('../../src/lib/lake/remote');
const { ensureMirror, localObjectOids } = await import('../../src/lib/lake/mirror');
const lakeRoute = await import('../../src/app/api/ingest/lake/route');

/** 夹具运行包在仓内的 blob：路径 → oid */
function bundleOids(runId: string): Map<string, string> {
  const out = new Map<string, string>();
  const prefix = `${PARADIGM}/${runId}`;
  for (const line of git(`git ls-tree -r main -- ${prefix}/`, BARE).split('\n')) {
    const m = line.match(/^\d+ blob ([0-9a-f]{40})\t(.+)$/);
    if (m) out.set(m[2].slice(prefix.length + 1), m[1]);
  }
  return out;
}

/** 运行包的 blob 里镜像仍缺的个数（partial clone 刚建时全部缺失；物化只拉它取用的） */
function missingCount(runId: string): { missing: number; stateMissing: boolean } {
  const oids = bundleOids(runId);
  const local = localObjectOids(resolveLakeRemote().cacheDir);
  const missing = [...oids.values()].filter(o => !local.has(o)).length;
  return { missing, stateMissing: oids.has(STATE_FILE) ? !local.has(oids.get(STATE_FILE)!) : false };
}

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(d => !d.isDirectory())
    .map(d => path.relative(dir, path.join(d.parentPath, d.name)))
    .sort();
}

// 交给导入 job 的物化目录是短命的（job 终态自清理）：在 createImportJob 的交接点给它拍快照
const materialized = new Map<string, string[]>();
const realCreateImportJob = importService.createImportJob;
vi.spyOn(importService, 'createImportJob').mockImplementation((dir, manifest, opts) => {
  materialized.set(manifest.id, listFiles(dir));
  return realCreateImportJob(dir, manifest, opts);
});

function post(body: unknown): Promise<Response> {
  return lakeRoute.POST(new NextRequest('http://localhost/api/ingest/lake', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
}

async function importBundle(runId: string): Promise<ImportJobState> {
  const res = await post({ action: 'bundle-import', runId, paradigm: PARADIGM });
  expect(res.status).toBe(200);
  const { jobId } = await res.json() as { jobId: string };
  const deadline = Date.now() + 30_000;
  for (;;) {
    const state = importService.getImportJob(jobId);
    if (state && (state.step === 'done' || state.step === 'error')) return state;
    if (Date.now() > deadline) throw new Error(`import job ${jobId} timeout (step=${state?.step})`);
    await new Promise(r => setTimeout(r, 100));
  }
}

/** 导入结果的可比字段（jobId / 时间戳 / 目录除外） */
function outcome(s: ImportJobState) {
  return { step: s.step, total: s.total, imported: s.imported, existing: s.existing, missingFile: s.missingFile, failed: s.failed, error: s.error, warnings: s.warnings };
}

/** 两个包各自的首次导入结果（重导入 existing 计数不同，不参与对比） */
let firstStateImport: ImportJobState | null = null;

const SIDS = ['ss-plain1', 'ss-state1'];
beforeAll(async () => {
  // 直接 vitest（绕过 pretest 重建库）重跑时清掉上次导入的夹具行
  await prisma.session.deleteMany({ where: { taskId: { in: SIDS } } });
});
afterAll(async () => {
  await prisma.session.deleteMany({ where: { taskId: { in: SIDS } } }).catch(() => {});
  await prisma.$disconnect().catch(() => {});
  vi.restoreAllMocks();
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('带 state.tar.gz 的运行包：导入 / 列表与不带状态一样，不取它', () => {
  it('夹具：两个运行包除 id / 会话目录名 / state.tar.gz 外同构；镜像刚建（partial clone）时包内 blob 全部缺失', () => {
    const shape = (files: Record<string, string | Buffer>, sid: string) => Object.keys(files).map(k => k.split(sid).join('<sid>')).sort();
    expect(shape(STATE_FILES, 'ss-state1')).toEqual([...shape(PLAIN_FILES, 'ss-plain1'), STATE_FILE].sort());
    ensureMirror();
    // 轨迹 6 个 blob + state.tar.gz 1 个
    expect(missingCount(STATE)).toEqual({ missing: 7, stateMissing: true });
    expect(missingCount(PLAIN).missing).toBe(6);
  });

  it('HTTP 面 bundle-import：交给导入 job 的物化目录没有 state.tar.gz，其余文件齐；job 完成', async () => {
    firstStateImport = await importBundle(STATE);
    expect(firstStateImport.step).toBe('done');
    expect(firstStateImport.error).toBeNull();
    // 物化目录在 job 终态自清理，所以锁的是交接点的文件清单：没有它、其余文件齐
    // （物化字节一致性由 lake_viewer/bundles.test.ts 的导入链路与 context-bay 的
    // materialize-state-skip 各自覆盖）
    expect(materialized.get(STATE)).toEqual(Object.keys(STATE_FILES).filter(f => f !== STATE_FILE).sort());
  });

  it('镜像里 state.tar.gz 的 blob 仍缺失（没有预取），轨迹 blob 已取回', () => {
    const r = missingCount(STATE);
    expect(r.stateMissing).toBe(true);
    expect(r.missing).toBe(1);
  });

  it('run 目录只有 manifest / report / schema 落盘，没有 state.tar.gz', () => {
    const runDir = path.join(HOME, 'runs', STATE);
    expect(fs.existsSync(path.join(runDir, 'manifest.json'))).toBe(true);
    const walk = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(d => !d.isDirectory()).map(d => path.join(d.parentPath, d.name));
    expect(walk(runDir).some(f => path.basename(f) === STATE_FILE)).toBe(false);
  });

  it('同一运行包不带 state.tar.gz：导入 job 的结果一致', async () => {
    const plain = await importBundle(PLAIN);
    expect(plain.step).toBe('done');
    expect(outcome(plain)).toEqual(outcome(firstStateImport!));
    expect(materialized.get(PLAIN)).toEqual(Object.keys(PLAIN_FILES).sort());
  });

  it('bundle-list：响应形状与切换前相同（无库 A3 新增的 hasState / parentRunId），两条目字段一致、只 fileCount 多 1', async () => {
    const res = await post({ action: 'bundle-list' });
    expect(res.status).toBe(200);
    const { items } = await res.json() as { items: Array<Record<string, unknown>> };
    const a = items.find(e => e.runId === PLAIN)!;
    const b = items.find(e => e.runId === STATE)!;
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    // HTTP 面形状锁：切换前 LakeBundleEntry 的 14 个键 + imported，不多不少
    expect(Object.keys(b).sort()).toEqual([
      'runId', 'name', 'status', 'exportDataComplete', 'memberCount', 'sessionCount', 'submitter', 'description', 'remark',
      'paradigm', 'opGen', 'uploadedAt', 'fileCount', 'commitTime', 'imported',
    ].sort());
    expect(b.fileCount).toBe((a.fileCount as number) + 1);
    const strip = (e: Record<string, unknown>) => Object.fromEntries(Object.entries(e).filter(([k]) => !['runId', 'fileCount', 'name', 'commitTime'].includes(k)));
    expect(strip(b)).toEqual(strip(a));
  });
});
