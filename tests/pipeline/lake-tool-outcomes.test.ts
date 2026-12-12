// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License. THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND,
// EITHER EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR
// FITNESS FOR A PARTICULAR PURPOSE. See the LICENSE in the root of the software repository for
// the full text of the License.

// 工具调用成败伴生文件：上传 → 数据仓 → 导入 的完整过程（本地 bare 远端）。
// env 必须在 lake 模块加载前设置（mirror.ts 在模块顶层读取 env）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { importSession } from '../../src/lib/ingest/data-service.ts';
import { outcomeOfStoredCall } from '../../src/lib/ingest/tool-outcome/resolve.ts';
import { blameOfErrorType } from '../../src/lib/ingest/tool-outcome/types.ts';
import { VERSION } from '../../src/lib/version.ts';
import { seedLakeConfig } from '../helpers/lake-env';

function git(cmd: string, cwd: string): void {
  execSync(cmd, { cwd, stdio: 'pipe', timeout: 60_000 });
}

/** 把 seed 目录里的新会话推到远端：远端可能已有上传产生的提交，先同步再推 */
function pushSeed(): void {
  const who = '-c user.name=seed -c user.email=seed@t';
  git(`git ${who} pull -q --no-rebase origin main`, SEED);
  git(`git ${who} add .`, SEED);
  git(`git ${who} commit -q -m "seed session"`, SEED);
  git('git push -q origin main', SEED);
}

const GIT_PIPELINE_TIMEOUT_MS = 120_000;

// ── 本地 bare 远端 ──
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lake-outcomes-it-'));
const BARE = path.join(TMP, 'remote.git');
const SEED = path.join(TMP, 'seed');
execSync(`git init --bare -b main "${BARE}"`, { stdio: 'pipe' });
execSync(`git clone --quiet "${BARE}" "${SEED}"`, { stdio: 'pipe' });
fs.writeFileSync(path.join(SEED, 'README.md'), '# lake test\n');
fs.mkdirSync(path.join(SEED, 'others'), { recursive: true });
fs.writeFileSync(path.join(SEED, 'others', '.gitkeep'), '');
git('git add .', SEED);
git('git -c user.name=seed -c user.email=seed@t commit -q -m init', SEED);
git('git push -q origin main', SEED);

seedLakeConfig(TMP, { address: BARE });
process.env.LAKE_LFS = '0';
process.env.LAKE_CACHE_DIR = path.join(TMP, 'cache');

// ── 会话原件（claude 布局）：主会话 5 次调用（派发 / 输出里有异常 / 来源记录的失败 /
// 有兜底的报错 / 成功），子代理 2 次调用（失败 / 成功）──
const FIXTURES = path.join(process.cwd(), 'tests', 'data', 'lake-tool-outcomes');
const SID = 'cc-lake-outcome-0001';
const SUB_ID = 'sub-outcome-aaa';
const RAW_KEY = 'LTAIABCD1234EFGH5678IJKL';
const FAILED_IDS = ['toolu_out_fail_build', 'toolu_out_read_missing'];
const SUSPECTED_IDS = ['toolu_out_suspect_fallback'];
const SUB_FAILED_IDS = ['toolu_out_sub_make_fail'];
const DESCRIPTION = '提交人: 测试者\n内容描述: 伴生文件 round-trip';

// 数据库导出路径用的会话：opencode 来源，本机没有原件
const EXPORT_SID = 'cc-lake-outcome-export-0002';

interface OutcomeRecord { status: string; basis: string; errorType: string; blame: string | null; evidence: string }
interface OutcomesFile { x_lake: { schema: string; version: number; data: { generator: string; generatorVersion: string; summary: { calls: number; failed: number; suspected: number }; outcomes: Record<string, OutcomeRecord> } } }

const prisma = new PrismaClient();
const lake = await import('../../src/lib/lake');

function remoteFile(rel: string): string {
  return execSync(`git -C "${BARE}" show "main:${rel}"`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

function remoteNames(): string[] {
  return execSync(`git -C "${BARE}" ls-tree -r --name-only main`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).split('\n').filter(Boolean);
}

function readOutcomes(rel: string): OutcomesFile {
  return JSON.parse(remoteFile(rel)) as OutcomesFile;
}

/** 库里这个会话的全部结论：编号 → 结论 */
async function storedOutcomes(taskId: string): Promise<Map<string, { status: string; errorType: string }>> {
  const rows = await prisma.toolCall.findMany({ where: { turn: { session: { taskId } } } });
  const out = new Map<string, { status: string; errorType: string }>();
  for (const row of rows) {
    const outcome = outcomeOfStoredCall(row);
    if (outcome) out.set(row.toolCallId, { status: outcome.status, errorType: outcome.errorType });
  }
  return out;
}

beforeAll(async () => {
  await importSession(path.join(FIXTURES, `${SID}.jsonl`), SID, prisma, path.join(FIXTURES, `${SID}.jsonl`), 'claude-jsonl');
});

afterAll(async () => {
  await prisma.$disconnect();
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('伴生文件：上传到数据仓', () => {
  it('主会话和子代理各有一份，内容与按现行规则判断的结果一致', async () => {
    const up = await lake.uploadLakeSession(prisma, SID, DESCRIPTION, undefined, 'others');
    expect(up.unchanged).toBe(false);

    const base = `others/${SID}.native`;
    const names = remoteNames();
    expect(names).toContain(`${base}/${SID}.jsonl.7z`);
    expect(names).toContain(`${base}/${SID}.tool-outcomes.json`);
    expect(names).toContain(`${base}/subagents/${SUB_ID}.tool-outcomes.json`);

    const stored = await storedOutcomes(SID);
    const expectRecords = (file: OutcomesFile, failedIds: string[], suspectedIds: string[], calls: number): void => {
      expect(file.x_lake.schema).toBe('cc-tool-outcomes');
      expect(file.x_lake.version).toBe(1);
      const { data } = file.x_lake;
      expect(data.generator).toBe('context-insight');
      expect(data.generatorVersion).toBe(VERSION);
      // 不带生成时间：同一个会话重复上传，文件内容不变
      expect('generatedAt' in data).toBe(false);
      expect(data.summary).toEqual({ calls, failed: failedIds.length, suspected: suspectedIds.length });
      expect(Object.keys(data.outcomes).sort()).toEqual([...failedIds, ...suspectedIds].sort());
      for (const [id, raw] of Object.entries(data.outcomes)) {
        const record = raw as OutcomeRecord;
        expect(record.status, id).toBe(failedIds.includes(id) ? 'failed' : 'suspected');
        expect(record.errorType, id).toBe(stored.get(id)!.errorType);
        expect(record.blame, id).toBe(blameOfErrorType(record.errorType));
        expect(['source', 'harness', 'exit_code', 'output']).toContain(record.basis);
        expect(record.evidence.length, id).toBeGreaterThan(0);
        expect(record.evidence.length, id).toBeLessThanOrEqual(500);
      }
    };

    // 主会话
    expectRecords(
      readOutcomes(`${base}/${SID}.tool-outcomes.json`),
      FAILED_IDS, SUSPECTED_IDS, 5,
    );
    const main = readOutcomes(`${base}/${SID}.tool-outcomes.json`).x_lake.data.outcomes;
    // 依据按真实的判断方式写：来源记录的失败是 source，输出里的报错不是
    expect((main.toolu_out_read_missing as OutcomeRecord).basis).toBe('source');
    expect((main.toolu_out_fail_build as OutcomeRecord).basis).not.toBe('source');
    expect((main.toolu_out_suspect_fallback as OutcomeRecord).errorType).toBe('suspected');

    // 子代理：只列子代理正文里的调用
    const sub = readOutcomes(`${base}/subagents/${SUB_ID}.tool-outcomes.json`).x_lake.data;
    expect(Object.keys(sub.outcomes)).toEqual(SUB_FAILED_IDS);
    expect(sub.summary).toEqual({ calls: 2, failed: 1, suspected: 0 });
  }, GIT_PIPELINE_TIMEOUT_MS);

  it('依据原文里的密钥不出仓', () => {
    for (const rel of remoteNames().filter(n => n.endsWith('.tool-outcomes.json'))) {
      expect(remoteFile(rel)).not.toContain(RAW_KEY);
    }
  });

  it('同一个会话重复上传：内容不变，不产生新提交', async () => {
    const again = await lake.uploadLakeSession(prisma, SID, DESCRIPTION, undefined, 'others');
    expect(again.unchanged).toBe(true);
  }, GIT_PIPELINE_TIMEOUT_MS);

  it('没有原件的会话（数据库导出）同样带伴生文件', async () => {
    await prisma.session.deleteMany({ where: { taskId: EXPORT_SID } });
    const session = await prisma.session.create({ data: { taskId: EXPORT_SID, framework: 'opencode', version: '2.0.28' } });
    const turn = await prisma.turn.create({
      data: { sessionId: session.id, turnIndex: 1, role: 'assistant', content: '编译', latencyMs: 100, createdAt_ts: new Date('2026-12-12T03:10:00.000Z') },
    });
    await prisma.toolCall.createMany({
      data: [
        {
          turnId: turn.id, toolCallId: 'toolu_export_fail', toolName: 'Bash',
          argsJson: JSON.stringify({ command: 'make' }), resultJson: 'make: *** [Makefile:91: all] Error 2',
          state: 'completed', durationMs: 5,
        },
        {
          turnId: turn.id, toolCallId: 'toolu_export_ok', toolName: 'Read',
          argsJson: JSON.stringify({ file_path: 'a.ts' }), resultJson: 'export const a = 1', state: 'completed', durationMs: 2,
        },
        {
          // codex 形态：命令以非零状态退出，退出码由适配器从原始记录里读出后
          // 记在出错说明上，输出文本里没有可判断的依据
          turnId: turn.id, toolCallId: 'toolu_export_codex_exit', toolName: 'shell',
          argsJson: JSON.stringify({ cmd: 'bash init.sh' }),
          resultJson: '[validate][warn] 工作树还有未提交的改动\n[validate] 校验失败，未执行任何操作。',
          state: 'exec_failed', errorType: 'exec_failed', errorMessage: 'Process exited with code 1: setup failed', durationMs: 9,
        },
      ],
    });

    const up = await lake.uploadLakeSession(prisma, EXPORT_SID, DESCRIPTION, undefined, 'others');
    expect(up.unchanged).toBe(false);
    const base = `others/${EXPORT_SID}.native`;
    expect(remoteNames()).toContain(`${base}/${EXPORT_SID}.jsonl.7z`);
    const file = readOutcomes(`${base}/${EXPORT_SID}.tool-outcomes.json`);
    expect(file.x_lake.data.summary).toEqual({ calls: 3, failed: 2, suspected: 0 });
    expect(Object.keys(file.x_lake.data.outcomes)).toEqual(['toolu_export_fail', 'toolu_export_codex_exit']);
    expect((file.x_lake.data.outcomes.toolu_export_fail as OutcomeRecord).status).toBe('failed');
    expect(file.x_lake.data.outcomes.toolu_export_codex_exit).toMatchObject({ status: 'failed', basis: 'source', errorType: 'exec_failed' });

    // 数据库导出的正文每次相同：会话没有改动时，重复上传不产生新提交
    const again = await lake.uploadLakeSession(prisma, EXPORT_SID, DESCRIPTION, undefined, 'others');
    expect(again.unchanged).toBe(true);

    // 导入回来：输出文本里没有依据的失败，采用导出件里声明的类别和说明，不丢
    await prisma.session.deleteMany({ where: { taskId: EXPORT_SID } });
    await lake.importLakeSession(EXPORT_SID, prisma, undefined, 'native');
    const back = new Map((await prisma.toolCall.findMany({ where: { turn: { session: { taskId: EXPORT_SID } } } })).map(r => [r.toolCallId, r]));
    expect(back.get('toolu_export_codex_exit')).toMatchObject({ state: 'exec_failed', errorType: 'exec_failed' });
    expect(back.get('toolu_export_codex_exit')!.errorMessage).toContain('Process exited with code 1');
    expect(back.get('toolu_export_fail')!.errorType).not.toBeNull();
    expect(back.get('toolu_export_ok')!.errorType).toBeNull();
  }, GIT_PIPELINE_TIMEOUT_MS);
});

describe('伴生文件：从数据仓导入', () => {
  it('导入不读伴生文件，结论按正文重新判断，结果与伴生文件一致', async () => {
    await prisma.session.deleteMany({ where: { taskId: SID } });
    const result = await lake.importLakeSession(SID, prisma, undefined, 'native');
    expect(result.imported).toBe(true);

    const stored = await storedOutcomes(SID);
    expect([...stored.keys()].sort()).toEqual([...FAILED_IDS, ...SUSPECTED_IDS, ...SUB_FAILED_IDS].sort());
    // 来源记录的失败：状态是来源记下的 error；输出里判断出的失败：状态不变，只记类别
    const rows = await prisma.toolCall.findMany({ where: { turn: { session: { taskId: SID } } } });
    const byId = new Map(rows.map(r => [r.toolCallId, r]));
    expect(byId.get('toolu_out_read_missing')!.state).toBe('error');
    expect(byId.get('toolu_out_fail_build')!.state).not.toBe('error');
    expect(byId.get('toolu_out_fail_build')!.errorType).not.toBeNull();
    expect(byId.get('toolu_out_ok_echo')!.errorType).toBeNull();
    expect(byId.get('toolu_out_ok_echo')!.state).not.toBe('error');
  }, GIT_PIPELINE_TIMEOUT_MS);

  it('已上传的旧数据（没有伴生文件）照常导入，结论按正文判断', async () => {
    const legacy = 'cc-lake-outcome-legacy-0003';
    const dir = path.join(SEED, 'others', legacy);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, `${SID}.jsonl`), path.join(dir, `${legacy}.jsonl`));
    pushSeed();

    const result = await lake.importLakeSession(legacy, prisma);
    expect(result.imported).toBe(true);
    const stored = await storedOutcomes(legacy);
    expect([...stored.keys()].sort()).toEqual([...FAILED_IDS, ...SUSPECTED_IDS].sort());
  }, GIT_PIPELINE_TIMEOUT_MS);

  it('伴生文件损坏的会话照常导入', async () => {
    const broken = 'cc-lake-outcome-broken-0004';
    const dir = path.join(SEED, 'others', broken);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, `${SID}.jsonl`), path.join(dir, `${broken}.jsonl`));
    fs.writeFileSync(path.join(dir, `${broken}.tool-outcomes.json`), '{ this is not json');
    pushSeed();

    const result = await lake.importLakeSession(broken, prisma);
    expect(result.imported).toBe(true);
    const stored = await storedOutcomes(broken);
    expect([...stored.keys()].sort()).toEqual([...FAILED_IDS, ...SUSPECTED_IDS].sort());
  }, GIT_PIPELINE_TIMEOUT_MS);
});

describe('导入只看正文：不采用文件里声明的错误类别', () => {
  it('声明里写着失败、正文说明没有失败：不算失败；来源记下的失败状态保留', async () => {
    const declared = 'cc-lake-outcome-declared-0005';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-outcomes-declared-'));
    try {
      // 第一行声明这次调用失败（按旧规则得出的结论），正文却是正常输出；
      // 第二次调用的正文是来源记录的失败
      const lines = [
        { type: 'user', message: { role: 'user', content: '跑一下' }, timestamp: '2026-12-12T03:20:00.000Z' },
        {
          type: 'assistant',
          message: {
            id: 'msg_d1', role: 'assistant', model: 'test-model',
            content: [
              { type: 'tool_use', id: 'toolu_declared_ok', name: 'Bash', input: { command: 'echo hello' } },
              { type: 'tool_use', id: 'toolu_declared_source_fail', name: 'Read', input: { file_path: 'docs/missing.md' } },
              { type: 'tool_use', id: 'toolu_declared_codex_exit', name: 'Bash', input: { command: 'bash init.sh' } },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
          timestamp: '2026-12-12T03:20:01.000Z',
          x_lake: {
            schema: 'cc-db-turn', version: 1,
            data: { toolCalls: [
              { toolUseId: 'toolu_declared_ok', state: 'completed', errorType: 'exec_failed', errorMessage: 'stale conclusion' },
              { toolUseId: 'toolu_declared_source_fail', state: 'error', errorType: 'exec_failed', errorMessage: 'stale category' },
              { toolUseId: 'toolu_declared_codex_exit', state: 'exec_failed', errorType: 'exec_failed', errorMessage: 'Process exited with code 1: setup failed' },
            ] },
          },
        },
        {
          type: 'user', message: { role: 'user', content: [
            { type: 'tool_result', tool_use_id: 'toolu_declared_ok', content: 'hello' },
            { type: 'tool_result', tool_use_id: 'toolu_declared_source_fail', content: 'File does not exist. Please check the file path and try again.', is_error: true },
            { type: 'tool_result', tool_use_id: 'toolu_declared_codex_exit', content: '[validate][warn] 工作树还有未提交的改动\n[validate] 校验失败，未执行任何操作。' },
          ] }, timestamp: '2026-12-12T03:20:02.000Z',
        },
      ];
      const file = path.join(dir, `${declared}.jsonl`);
      fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');

      await prisma.session.deleteMany({ where: { taskId: declared } });
      await importSession(file, declared, prisma, file, 'claude-jsonl');
      const rows = await prisma.toolCall.findMany({ where: { turn: { session: { taskId: declared } } } });
      const byId = new Map(rows.map(r => [r.toolCallId, r]));
      expect(byId.get('toolu_declared_ok')!.errorType).toBeNull();
      expect(byId.get('toolu_declared_ok')!.errorMessage).toBeNull();
      expect(byId.get('toolu_declared_source_fail')!.state).toBe('error');
      // 类别按正文重新判断，不照搬声明里的 exec_failed
      expect(byId.get('toolu_declared_source_fail')!.errorType).toBe('not_found');
      // 正文里没有可判断的依据（codex 命令的退出码不在输出文本里）：采用来源给出的类别和说明
      expect(byId.get('toolu_declared_codex_exit')!.state).toBe('exec_failed');
      expect(byId.get('toolu_declared_codex_exit')!.errorType).toBe('exec_failed');
      expect(byId.get('toolu_declared_codex_exit')!.errorMessage).toContain('Process exited with code 1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
