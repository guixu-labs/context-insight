// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 多成员 run 导出 Markdown（export-md 路由，不带 member）：开头是总览，后面每个成员会话一节，
// 内容与单独导出该会话相同（标题降一级）；带 member 或 run 不存在时的行为不变。

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { parseAndIndex } from '@/lib/run/reader';
import { saveRun, type RunImportMeta } from '@/lib/run/run-store';
import { demoteIntoSection } from '@/lib/export/run-markdown-export';
import { prisma } from '@/lib/db';
import { GET as runExportMdGET } from '@/app/api/observe/run/[runId]/export-md/route';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-run-export-md-'));
const ORIG_HOME = process.env.CONTEXT_INSIGHT_HOME;

const RUN_ID = 'minidemo01';
const RUN_NAME = 'mini-bundle';
const MEMBERS = ['rmd-ses-mini-a', 'rmd-ses-mini-b', 'rmd-ses-mini-c'];
const MODEL = 'volc-gateway/glm-4.7';

const call = (runId: string, query = '') =>
  runExportMdGET(new NextRequest(`http://localhost/api/observe/run/${encodeURIComponent(runId)}/export-md${query}`), {
    params: Promise.resolve({ runId }),
  });

/** 文档里的一级 / 二级标题（按出现顺序） */
const headingsOf = (md: string, level: number) => md.split('\n').filter(l => l.startsWith(`${'#'.repeat(level)} `));

beforeAll(async () => {
  process.env.CONTEXT_INSIGHT_HOME = tmpHome;
  const rewrite = (v: unknown): unknown => {
    if (typeof v === 'string') return v.replace(/^ses_mini_/, 'rmd-ses-mini-');
    if (Array.isArray(v)) return v.map(rewrite);
    if (v != null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, rewrite(val)]));
    }
    return v;
  };
  const manifest = parseAndIndex(
    rewrite(JSON.parse(fs.readFileSync(path.resolve(__dirname, './data/run/mini-bundle/workflow.json'), 'utf-8'))) as Parameters<typeof parseAndIndex>[0],
  ).manifest;
  const meta: RunImportMeta = {
    schema: 'insight-run-import', version: 1,
    data: {
      importedAt: '2026-10-15T10:00:00+08:00', sourceDir: '/bundle/mini', manifestFile: 'workflow.json', exportDataComplete: true,
      sessions: { total: 3, imported: 3, existing: 0, missingFile: 0, failed: 0 }, failures: [], warnings: [], ownedSessions: [],
    },
  };
  saveRun(manifest, meta);
  await prisma.session.deleteMany({ where: { taskId: { in: MEMBERS } } });
  await prisma.session.createMany({
    data: MEMBERS.map((sid, i) => ({
      taskId: sid, framework: 'claude-code', version: '2.1.278', label: `rmd ${sid}`, model: MODEL,
      totalTokens: 100 + i, startTime: new Date('2026-10-13T02:00:00Z'), endTime: new Date('2026-10-13T02:10:00Z'),
    })),
  });
  const rowOf = async (taskId: string) =>
    (await prisma.session.findFirstOrThrow({ where: { taskId }, select: { id: true } })).id;
  await prisma.turn.createMany({
    data: [
      { sessionId: await rowOf(MEMBERS[0]), turnIndex: 0, role: 'assistant', content: 'rmd-a-0', createdAt_ts: new Date('2026-10-13T02:00:10Z'), model: MODEL, totalTokens: 100, latencyMs: 800 },
      { sessionId: await rowOf(MEMBERS[0]), turnIndex: 1, role: 'assistant', content: 'rmd-a-1', createdAt_ts: new Date('2026-10-13T02:01:10Z'), model: MODEL, totalTokens: 100, latencyMs: 800 },
      { sessionId: await rowOf(MEMBERS[1]), turnIndex: 0, role: 'assistant', content: 'rmd-b-0', createdAt_ts: new Date('2026-10-13T02:00:10Z'), model: MODEL, totalTokens: 100, latencyMs: 800 },
      // 第三个成员没有轮次：仍在总览里占一行、有自己的小节
    ],
  });
});

afterAll(async () => {
  await prisma.session.deleteMany({ where: { taskId: { in: MEMBERS } } });
  if (ORIG_HOME === undefined) delete process.env.CONTEXT_INSIGHT_HOME;
  else process.env.CONTEXT_INSIGHT_HOME = ORIG_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('export-md：多成员 run 不带 member → 导出整个 run', () => {
  it('200，Markdown 正文，文件名用 run 身份', async () => {
    const res = await call(RUN_ID);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="run_${RUN_ID}.md"`);
  });

  it('结构：一个一级标题（run 名）+ 总览表 + 每个成员一节；成员正文与单独导出相同，标题降一级', async () => {
    const md = await (await call(RUN_ID)).text();
    expect(headingsOf(md, 1)).toEqual([`# ${RUN_NAME}`]);
    const h2 = headingsOf(md, 2);
    expect(h2[0]).toBe('## 总览');
    expect(h2.slice(1).length).toBe(3);
    // 成员小节按成员顺序编号；总览表里三个会话 id 都在
    expect(h2.slice(1).every((h, i) => h.startsWith(`## ${i + 1}. `))).toBe(true);
    for (const sid of MEMBERS) expect(md).toContain(sid);
    // 成员正文：会话里的话在，原来的「## Stats」降成三级
    expect(md).toContain('rmd-a-0');
    expect(md).toContain('rmd-a-1');
    expect(md).toContain('rmd-b-0');
    expect(md).toContain('### Stats');
    // 总览在第一个成员小节之前，成员一的内容在成员二之前
    expect(md.indexOf('## 总览')).toBeLessThan(md.indexOf('## 1. '));
    expect(md.indexOf('rmd-a-0')).toBeLessThan(md.indexOf('rmd-b-0'));
  });

  it('带 member：仍然只导出这一个会话（与从前相同）', async () => {
    const res = await call(RUN_ID, `?member=${MEMBERS[1]}`);
    expect(res.status).toBe(200);
    const md = await res.text();
    expect(md).not.toContain('## 总览');
    expect(md).toContain('rmd-b-0');
    expect(md).not.toContain('rmd-a-0');
    expect(headingsOf(md, 1).length).toBe(1);
  });

  it('run 不存在：404', async () => {
    const res = await call('no-such-run');
    expect(res.status).toBe(404);
    expect((await res.json()).reason).toBe('run-not-found');
  });
});

describe('demoteIntoSection', () => {
  it('去掉一级标题，其余标题降一级，最深到六级；代码块里的行不动', () => {
    const src = ['# 标题', '', '## Stats', '### §2 Assistant', '###### 很深', '```md', '# 代码里的', '## 也在代码里', '```', '正文'];
    expect(demoteIntoSection(src.join('\n'))).toBe('### Stats\n#### §2 Assistant\n###### 很深\n```md\n# 代码里的\n## 也在代码里\n```\n正文');
  });
});
