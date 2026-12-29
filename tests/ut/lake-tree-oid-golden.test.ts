// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 树 OID 金样（设计稿 §5.5 第三层「写出的数据」：目录、文件名、提交信息、作者、LFS 规则不变）。
// 做法只有一种：固定 staging 目录（夹具字节固定）、固定作者与 GIT_AUTHOR_DATE /
// GIT_COMMITTER_DATE，把会话 / 带 baseline 会话 / 运行包各推一次到本地裸仓，断言
// 推送结果的树 OID、提交 OID、提交信息、作者等于记录值。
//
// 记录值来自 insight 本地 lake 实现（main @ 6375861，A4 切换到 context-bay 包之前）。
// 切换后同一夹具、同一作者与时间，经 context-bay 包的 uploadFolder / uploadBundleFolder
// 与 message 构造函数必须给出相同的值——这就是「原样搬移、行为不变」的直接证据。值若变化，只有两种可能：写出
// 的数据变了（目录/文件名/字节/提交信息/作者），或 git 对相同输入产生了不同对象——
// 后者不会发生，所以红即回退。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { LakeRemote } from '../../src/lib/lake/remote';
import { uploadFolder, uploadBundleFolder } from '../../src/lib/lake/mirror';
import { BRAND_GIT_IDENT } from '../../src/lib/branding';
import { bundleCommitMessage, sessionCommitMessage } from 'context-bay/lake';

// ── 固定输入 ───────────────────────────────────────────────────────────────
const DATE = '2026-01-01T00:00:00+00:00';
/** git 的 %aI / %cI 把 +00:00 规范成 Z */
const DATE_GIT = '2026-01-01T00:00:00Z';
const CATEGORY = 'elementwise';
const DESCRIPTION = '提交人: 金样\n内容描述: tree oid golden';

/** 记录值（insight main @ 6375861 的本地实现；2026-12-30 在切换到 context-bay 包之前记录） */
const GOLDEN = {
  session: { tree: '91173c133859890f9a6705382d7f3a0e56f0eee7', commit: '66206eb328f81cbdc18e68dea3273809b1152547', folderTree: 'ab32019421451e00a4b0869640fa52d9bfecc66e' },
  baseline: { tree: '315959e001c3964e7f3807f2452c28ddb7ee8d16', commit: '211c76ae5e208a43ab7c80be4a00c85a6b3e6d18', folderTree: 'befec2f0482611d31397ce79b5b3940b636b4bd8' },
  bundle: { tree: '161989b27942c346a706e668e7ca3f502dc9bafd', commit: '16942ef1e4610f23c32ea64b57054bcabdab6551', folderTree: '42684a4cb38e9f37e8ea627af4cdc27fe73dd4a2' },
};

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lake-tree-oid-golden-'));
afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function git(cmd: string, cwd: string): string {
  // 全部 git 调用（含 seed 提交）固定作者/提交时间：推送结果的 commit OID 以 seed 提交为父，父不固定则 commit OID 跨次运行漂移
  return execSync(cmd, { cwd, stdio: 'pipe', timeout: 60_000, env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_AUTHOR_DATE: DATE, GIT_COMMITTER_DATE: DATE } }).toString();
}

/** 会话正文（两行 claude-jsonl 形态，字节固定） */
const SESSION_LINES = [
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'golden fixture' }, timestamp: '2026-01-01T00:00:00.000Z' }),
  JSON.stringify({ type: 'assistant', message: { id: 'msg_golden', role: 'assistant', content: [{ type: 'text', text: '完成' }], model: 'test-model', usage: { input_tokens: 10, output_tokens: 2 } }, timestamp: '2026-01-01T00:00:05.000Z' }),
].join('\n') + '\n';
const SUB_LINES = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'sub' }, timestamp: '2026-01-01T00:00:01.000Z' })}\n`;

function sessionMeta(sid: string): string {
  return `${JSON.stringify({ x_lake: { schema: 'cc-session-meta', version: 1, data: { producer: 'insight-upload', framework: 'claude-code', sid } } }, null, 2)}\n`;
}

/** 固定 staging：sessions/<sid>/ = 正文 + meta + 工具成败伴生文件 + subagents/（uploadFolder 契约） */
function writeSessionStaging(root: string, sid: string): string {
  const dir = path.join(root, 'sessions', sid);
  fs.mkdirSync(path.join(dir, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), SESSION_LINES);
  fs.writeFileSync(path.join(dir, `${sid}.meta.json`), sessionMeta(sid));
  fs.writeFileSync(path.join(dir, `${sid}.tool-outcomes.json`), `${JSON.stringify({ x_lake: { schema: 'cc-tool-outcomes', version: 1, data: { sid, failed: [], suspected: [] } } }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'subagents', `${sid}-sub1.jsonl`), SUB_LINES);
  fs.writeFileSync(path.join(dir, 'subagents', `${sid}-sub1.meta.json`), sessionMeta(`${sid}-sub1`));
  return root;
}

const RUN_ID = 'run-golden01';
const BUNDLE_SID = 'golden-b1';
/** 固定 staging：staging-bundle/<runId>/ = 运行包（uploadBundleFolder 契约；bundle.meta.json 用固定字节，不在这里合成） */
function writeBundleStaging(root: string): string {
  const dir = path.join(root, RUN_ID);
  fs.mkdirSync(path.join(dir, 'sessions', BUNDLE_SID), { recursive: true });
  fs.writeFileSync(path.join(dir, 'workflow.json'), `${JSON.stringify({
    schema: 'workflow-bundle', version: 1, id: RUN_ID, kind: 'workflow', name: 'golden bundle', startedAt: null, finishedAt: null,
    data: { exportDataComplete: true, members: [{ id: BUNDLE_SID, kind: 'session', name: `${BUNDLE_SID} 执行`, startedAt: null, finishedAt: null, sessionId: BUNDLE_SID, location: `sessions/${BUNDLE_SID}` }], relations: [] },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'workflow.schema.json'), '{"type":"object"}\n');
  fs.writeFileSync(path.join(dir, 'report.json'), `${JSON.stringify({ graph_id: RUN_ID, status: 'passed', exportDataComplete: true, totals: { members: 1, relations: 0, session_files: 1 } })}\n`);
  fs.writeFileSync(path.join(dir, 'bundle.meta.json'), `${JSON.stringify({ x_lake: { schema: 'cc-bundle-meta', version: 1, data: { runId: RUN_ID, uploadedAt: '2026-01-01T00:00:00.000Z', submitter: '金样', description: 'tree oid golden', name: 'golden bundle', sessionCount: 1, memberCount: 1 } } }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'sessions', BUNDLE_SID, `${BUNDLE_SID}.jsonl`), SESSION_LINES);
  fs.writeFileSync(path.join(dir, 'sessions', BUNDLE_SID, `${BUNDLE_SID}.meta.json`), sessionMeta(BUNDLE_SID));
  return root;
}

/** 本地裸仓 + 固定 seed（README / 含 filter=lfs 行的 .gitattributes / 范式目录与 baseline 占位） */
function makeLake(name: string): { bare: string; remote: LakeRemote } {
  const bare = path.join(TMP, `${name}.git`);
  const seed = path.join(TMP, `${name}-seed`);
  execSync(`git init --bare -b main "${bare}"`, { stdio: 'pipe' });
  git('git config uploadpack.allowFilter true', bare);
  git('git config uploadpack.allowAnySHA1InWant true', bare);
  execSync(`git clone --quiet "${bare}" "${seed}"`, { stdio: 'pipe' });
  fs.writeFileSync(path.join(seed, 'README.md'), '# golden lake\n');
  // 非 LFS 模式：uploadFolder 把 filter=lfs 行剔掉并随同一提交写回——这条路径也在金样里
  fs.writeFileSync(path.join(seed, '.gitattributes'), '*.jsonl.7z filter=lfs diff=lfs merge=lfs -text\n');
  fs.mkdirSync(path.join(seed, CATEGORY, 'baseline'), { recursive: true });
  fs.writeFileSync(path.join(seed, CATEGORY, '.gitkeep'), '');
  fs.writeFileSync(path.join(seed, CATEGORY, 'baseline', '.gitkeep'), '');
  git('git add .', seed);
  git(`git -c user.name=seed -c user.email=seed@t commit -q -m init`, seed);
  git('git push -q origin main', seed);
  fs.rmSync(seed, { recursive: true, force: true });
  const url = `file://${bare}`;
  return {
    bare,
    remote: { pullUrl: url, pushUrl: url, pushAuth: null, pullAuth: null, branch: 'main', rootDir: '', cacheDir: path.join(TMP, `${name}-mirror`), lfs: false },
  };
}

/** 推送结果的四件事：根树 / 落点子树 / 提交 / 提交信息与作者（提交时间固定） */
function pushed(bare: string, folder: string, message: string): { tree: string; commit: string; folderTree: string } {
  const tree = git('git rev-parse main^{tree}', bare).trim();
  const commit = git('git rev-parse main', bare).trim();
  // <rev>:<dir> 对目录解析出的就是该子目录的树 OID（不能再接 ^{tree}）
  const folderTree = git(`git rev-parse "main:${folder}"`, bare).trim();
  expect(git('git log -1 --format=%B main', bare).trimEnd()).toBe(message);
  expect(git('git log -1 --format="%an <%ae>|%cn <%ce>|%aI|%cI" main', bare).trim()).toBe(`context-insight <insight@localhost>|context-insight <insight@localhost>|${DATE_GIT}|${DATE_GIT}`);
  return { tree, commit, folderTree };
}

describe('树 OID 金样：固定 staging + 固定作者/时间，推送结果等于记录值', () => {
  it('会话：落 <范式>/<sid>/，提交信息 <描述>\\n\\n范式: <cat>', async () => {
    const { bare, remote } = makeLake('session');
    const sid = 'golden-s1';
    const staging = writeSessionStaging(path.join(TMP, 'staging-session'), sid);
    // 提交信息经 context-bay 的构造函数（从 lake/index.ts 原样抽出）——与原内联拼法字节相同
    const message = sessionCommitMessage(DESCRIPTION, CATEGORY, false);
    expect(message).toBe(DESCRIPTION + `\n\n范式: ${CATEGORY}`);
    process.env.GIT_AUTHOR_DATE = DATE;
    process.env.GIT_COMMITTER_DATE = DATE;
    const result = await uploadFolder(staging, sid, message, remote, CATEGORY, false, 'capture', undefined, BRAND_GIT_IDENT);
    expect(result).toEqual({ folder: `${CATEGORY}/${sid}/`, unchanged: false, gitattributesFixed: true, stages: expect.anything() });
    const got = pushed(bare, `${CATEGORY}/${sid}`, message);
    expect(got).toEqual(GOLDEN.session);
  });

  it('带 baseline 会话：落 <范式>/baseline/<sid>/，提交信息范式行带（baseline），原占位 .gitkeep 移除', async () => {
    const { bare, remote } = makeLake('baseline');
    const sid = 'golden-s2';
    const staging = writeSessionStaging(path.join(TMP, 'staging-baseline'), sid);
    const message = sessionCommitMessage(DESCRIPTION, CATEGORY, true);
    expect(message).toBe(DESCRIPTION + `\n\n范式: ${CATEGORY}（baseline）`);
    process.env.GIT_AUTHOR_DATE = DATE;
    process.env.GIT_COMMITTER_DATE = DATE;
    const result = await uploadFolder(staging, sid, message, remote, CATEGORY, true, 'capture', undefined, BRAND_GIT_IDENT);
    expect(result).toEqual({ folder: `${CATEGORY}/baseline/${sid}/`, unchanged: false, gitattributesFixed: true, stages: expect.anything() });
    expect(git(`git ls-tree main ${CATEGORY}/baseline/`, bare)).not.toContain('.gitkeep');
    const got = pushed(bare, `${CATEGORY}/baseline/${sid}`, message);
    expect(got).toEqual(GOLDEN.baseline);
  });

  it('运行包：落 <范式>/<runId>/，提交信息 <描述>\\n\\n范式: <cat>\\n\\nbundle: <runId>', async () => {
    const { bare, remote } = makeLake('bundle');
    const staging = writeBundleStaging(path.join(TMP, 'staging-bundle'));
    const message = bundleCommitMessage(DESCRIPTION, CATEGORY, RUN_ID);
    expect(message).toBe(DESCRIPTION + `\n\n范式: ${CATEGORY}\n\nbundle: ${RUN_ID}`);
    process.env.GIT_AUTHOR_DATE = DATE;
    process.env.GIT_COMMITTER_DATE = DATE;
    const result = await uploadBundleFolder(staging, RUN_ID, message, remote, CATEGORY, undefined, BRAND_GIT_IDENT);
    expect(result).toEqual({ folder: `${CATEGORY}/${RUN_ID}/`, unchanged: false, gitattributesFixed: true, stages: expect.anything() });
    const got = pushed(bare, `${CATEGORY}/${RUN_ID}`, message);
    expect(got).toEqual(GOLDEN.bundle);
  });
});
