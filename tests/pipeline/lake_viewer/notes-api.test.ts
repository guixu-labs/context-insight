// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// notes 路由 e2e：本地 bare 湖 + 真测试库评分卡（进程内 getScorecard：库内会话
// × SCORING_DATA_DIR 缓存）→ POST note/scorecard/opgen（plumbing push 到 bare）
// → GET 读回类型化记录 → 提交信息解析。push 必须指向本地 bare（env 覆写）——
// 默认 pushUrl 带真实共享凭据，漏设会把测试记录推到线上数据湖。
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import { PrismaClient } from '@prisma/client';
import { makeBareLake } from '../../ut/lake_viewer/helpers/makeLake';
import { SCORER_VERSION, SCORECARD_SCHEMA, type Scorecard } from '../../../src/lib/scoring';
import { seedLakeConfig, switchLakeConfig } from '../../helpers/lake-env';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lake-viewer-notes-'));
const BARE = path.join(TMP, 'lake.git');
seedLakeConfig(TMP, { address: BARE });
process.env.SCORING_DATA_DIR = path.join(TMP, 'scorecards');

const prisma = new PrismaClient();

beforeAll(async () => {
  makeBareLake(BARE, [
    {
      time: '2026-09-01T10:00:00+08:00',
      message: '提交人: zhang3 内容描述: 冒烟会话首跑 日志路径: /tmp/ses_x.jsonl.gz 备注: 空跑验证 框架: claude-code 时间: 2026-09-01 09:55',
      sessions: [
        { sid: 'ele-note0001', paradigm: 'elementwise', framework: 'claude-code', ccVersion: '1.2.3' },
        { sid: 'ele-base0009', paradigm: 'elementwise', baseline: true, framework: 'opencode' },
      ],
    },
  ]);

  // 库内只有 ele-note0001（带 87 分卡）；ele-base0009 不在库 → 无评分卡 → 409 路径
  await prisma.session.deleteMany({ where: { taskId: { in: ['ele-note0001', 'ele-base0009'] } } });
  await prisma.session.create({
    data: {
      taskId: 'ele-note0001',
      framework: 'claude-code',
      version: '1.2.3',
      startTime: new Date('2026-09-01T09:55:00+08:00'),
      endTime: new Date('2026-09-01T10:25:00+08:00'),
      totalTokens: 60_000,
    },
  });
  const card: Scorecard = {
    schemaVersion: SCORECARD_SCHEMA,
    // 卡按评分对象存：一个会话单独评 = 只有一个会话的 run（solo:<taskId>）
    subject: { kind: 'run', id: 'solo:ele-note0001' },
    meta: { semanticUsed: false, scorerVersion: SCORER_VERSION, rootTaskId: 'ele-note0001', sessionCount: 1 },
    taskType: 'operator',
    computedAt: '2026-09-16T09:00:00+08:00',
    status: 'completed',
    framework: { totalScore: 87, veto: null, coverage: 1, weightsUsed: {} },
    dimensions: [
      { dimensionId: 'correctness', name: '正确性', english: 'correctness', role: 'weighted', status: 'scored', score: 0.9, items: [] },
      { dimensionId: 'efficiency', name: '效率', english: 'efficiency', role: 'weighted', status: 'scored', score: 0.84, items: [] },
      { dimensionId: 'completeness', name: '完整性', english: 'completeness', role: 'weighted', status: 'scored', score: 0.87, items: [] },
      { dimensionId: 'robustness', name: '健壮性', english: 'robustness', role: 'weighted', status: 'scored', score: 0.8, items: [] },
      { dimensionId: 'readability', name: '可读性', english: 'readability', role: 'weighted', status: 'scored', score: 0.92, items: [] },
      { dimensionId: 'maintainability', name: '可维护性', english: 'maintainability', role: 'weighted', status: 'scored', score: 0.89, items: [] },
    ],
    judgeCost: null,
  };
  const { scorecardStore } = await import('../../../src/lib/scoring');
  await scorecardStore().put(card);
});

afterAll(async () => {
  await prisma.session.deleteMany({ where: { taskId: { in: ['ele-note0001', 'ele-base0009'] } } });
  await prisma.$disconnect();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ }
});

// 刀4 收敛：旧 /lake_viewer/api/runs/[sid]/notes 与 paradigms/[name]/target
// 路由并入 /api/ingest/lake 的 lake-notes / paradigm-target action。读 = 无
// kind / 无 baselineMs·expectedMs 键；写 = 带 kind / 带键。动态 import 每次
// 现取（vi.resetModules 换湖后拿到新模块实例）
const lakePOST = async () => (await import('../../../src/app/api/ingest/lake/route')).POST;
const notesReq = (sid: string, payload?: Record<string, unknown>) => new NextRequest('http://localhost/api/ingest/lake', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'lake-notes', sid, ...(payload ?? {}) }),
});
const targetReq = (name: string, payload?: Record<string, unknown>) => new NextRequest('http://localhost/api/ingest/lake', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'paradigm-target', name, ...(payload ?? {}) }),
});

function bareTree(): string {
  return execSync(`git -C "${BARE}" ls-tree -r --name-only main`).toString('utf8');
}

interface ApiRecord { ts: string; type: string; text?: string; totalScore?: number | null; dimensions?: Array<{ name: string; score: number | null }> }

describe('notes api（本地 bare 湖 + 真测试库评分卡）', () => {
  it('POST note → 湖里出现 <sid>.notes.jsonl；读回记录并解析提交信息', async () => {
    const POST = await lakePOST();
    const res = await POST(notesReq('ele-note0001', { kind: 'note', text: '首轮 87 分，loss 收敛' }));
    expect(res.status).toBe(200);
    const { records } = await res.json() as { records: ApiRecord[] };
    expect(records).toHaveLength(1);
    expect(records[0]?.type).toBe('note');
    expect(records[0]?.text).toBe('首轮 87 分，loss 收敛');

    expect(bareTree()).toContain('elementwise/ele-note0001/ele-note0001.notes.jsonl');

    const get = await POST(notesReq('ele-note0001'));
    const data = await get.json() as {
      records: ApiRecord[];
      submit: { author: string | null; description: string | null; remark: string | null };
    };
    expect(data.records).toHaveLength(1);
    expect(data.submit.author).toBe('zhang3');
    expect(data.submit.description).toBe('冒烟会话首跑');
    expect(data.submit.remark).toBe('空跑验证');
  });

  it('POST scorecard → 6 维评分快照入湖并可读回', async () => {
    const POST = await lakePOST();
    const res = await POST(notesReq('ele-note0001', { kind: 'scorecard' }));
    expect(res.status).toBe(200);
    const { records } = await res.json() as { records: ApiRecord[] };
    expect(records).toHaveLength(2);
    const card = records[1];
    expect(card?.type).toBe('scorecard');
    expect(card?.totalScore).toBe(87);
    expect(card?.dimensions).toHaveLength(6);

    const get = await POST(notesReq('ele-note0001'));
    const data = await get.json() as { records: ApiRecord[] };
    expect(data.records.filter(r => r.type === 'scorecard')).toHaveLength(1);
  });

  it('POST scorecard 覆盖语义：再次上传替换旧快照（记录流只留最新一份，note 不动）', async () => {
    const POST = await lakePOST();
    // 第一次上传（上面用例已传过一份），改卡后再传 → scorecard 仍只 1 条且为新值
    const { scorecardStore } = await import('../../../src/lib/scoring');
    const stored = await scorecardStore().get({ kind: 'run', id: 'solo:ele-note0001' });
    await scorecardStore().put({ ...stored!, framework: { ...stored!.framework, totalScore: 0.42 } });
    const res = await POST(notesReq('ele-note0001', { kind: 'scorecard' }));
    expect(res.status).toBe(200);
    const { records } = await res.json() as { records: ApiRecord[] };
    const cards = records.filter(r => r.type === 'scorecard');
    expect(cards).toHaveLength(1);                       // 旧的被覆盖，不堆积
    expect(cards[0]?.totalScore).toBe(0.42);
    expect(records.some(r => r.type === 'note')).toBe(true);   // note 记录不受影响
  });

  it('baseline 会话记录落到 baseline/ 路径', async () => {
    const POST = await lakePOST();
    const res = await POST(notesReq('ele-base0009', { kind: 'note', text: '基准备注' }));
    expect(res.status).toBe(200);
    expect(bareTree()).toContain('elementwise/baseline/ele-base0009/ele-base0009.notes.jsonl');
  });

  it('opgen：修正任务结果标注（meta.json 落湖），清除后字段移除', async () => {
    const POST = await lakePOST();
    const metaRef = 'main:elementwise/ele-note0001/ele-note0001.meta.json';
    const metaJson = () => JSON.parse(execSync(`git -C "${BARE}" show "${metaRef}"`).toString('utf8')) as { x_lake: { data: Record<string, unknown> } };

    expect(metaJson().x_lake.data.opGen).toBeUndefined(); // 夹具未标注

    const ok = await POST(notesReq('ele-note0001', { kind: 'opgen', value: 'success' }));
    expect(ok.status).toBe(200);
    expect(metaJson().x_lake.data.opGen).toBe('success');
    // envelope 其余字段不被破坏
    expect(metaJson().x_lake.data.framework).toBe('claude-code');

    const clear = await POST(notesReq('ele-note0001', { kind: 'opgen', value: null }));
    expect(clear.status).toBe(200);
    expect(metaJson().x_lake.data.opGen).toBeUndefined();

    const bad = await POST(notesReq('ele-note0001', { kind: 'opgen', value: 'maybe' }));
    expect(bad.status).toBe(400);
  });

  it('回归防护：viewer 自身提交（note/opgen）不顶掉描述与作者', async () => {
    const { listRuns } = await import('../../../src/lib/collection/lake-view/runs');
    const r = await listRuns({ paradigm: 'elementwise' });
    const row = r.items.find(x => x.sid === 'ele-note0001');
    // 此前已追加过 note / scorecard / opgen 提交（notes(viewer): …），描述/作者仍取原始上传 commit
    expect(row?.description).toBe('冒烟会话首跑');
    expect(row?.author).toBe('zhang3');
  });

  it('归属取首传 commit：外部维护提交（普通提交人格式，非 viewer 前缀）不顶掉描述与作者', async () => {
    // 模拟 meta 指标回填类维护提交：普通「提交人: … 内容描述: …」subject 触碰
    // 会话目录——归属若按「最后触碰」取，会被这类维护信息顶掉（回填事故实测）
    const work = path.join(TMP, 'maint-clone');
    fs.rmSync(work, { recursive: true, force: true });
    execSync(`git clone --quiet "${BARE}" "${work}"`, { stdio: 'pipe' });
    const metaPath = path.join(work, 'elementwise', 'ele-note0001', 'ele-note0001.meta.json');
    fs.writeFileSync(metaPath, `${fs.readFileSync(metaPath, 'utf8')}\n`);
    execSync('git add elementwise/ele-note0001', { cwd: work, stdio: 'pipe' });
    execSync('git -c user.name=maint -c user.email=maint@localhost commit -m "提交人: 维护者 内容描述: meta 指标回填（模拟维护提交）"', { cwd: work, stdio: 'pipe' });
    execSync('git push --quiet origin main', { cwd: work, stdio: 'pipe' });
    fs.rmSync(work, { recursive: true, force: true });

    const { listRuns, invalidateCaches } = await import('../../../src/lib/collection/lake-view/runs');
    invalidateCaches();
    const r = await listRuns({ paradigm: 'elementwise' });
    const row = r.items.find(x => x.sid === 'ele-note0001');
    expect(row?.description).toBe('冒烟会话首跑');
    expect(row?.author).toBe('zhang3');

    // NotesDialog 的「提交信息（上传时填写）」面板同口径：readSubmitInfo 也取
    // 首传，不被维护提交顶掉（与列表列一致）
    const POST = await lakePOST();
    const notes = await (await POST(notesReq('ele-note0001'))).json() as {
      submit: { author: string | null; description: string | null };
    };
    expect(notes.submit.author).toBe('zhang3');
    expect(notes.submit.description).toBe('冒烟会话首跑');
  });

  it('paradigm target：基线/期望配置落湖（<范式>/<范式>.jsonl）并可读回', async () => {
    const POST = await lakePOST();

    const empty = await POST(targetReq('elementwise'));
    expect((await empty.json() as { target: unknown }).target).toBeNull();

    const save = await POST(targetReq('elementwise', { baselineMs: 5_400_000, expectedMs: 1_800_000 }));
    expect(save.status).toBe(200);
    expect(bareTree()).toContain('elementwise/elementwise.jsonl');
    expect(await (await POST(targetReq('elementwise'))).json() as { target: { baselineMs: number; expectedMs: number } }).toMatchObject({
      target: { baselineMs: 5_400_000, expectedMs: 1_800_000 },
    });

    const badName = await POST(targetReq('a/b'));
    expect(badName.status).toBe(400);
    const badValue = await POST(targetReq('elementwise', { baselineMs: -1 }));
    expect(badValue.status).toBe(400);
  });

  it('target 防误清空：畸形 body / 非数值键值 → 拒绝或按读处理，不吞成全 null 覆盖', async () => {
    const POST = await lakePOST();

    const before = await (await POST(targetReq('elementwise'))).json() as { target: { baselineMs: number } };

    // 畸形 JSON：lake action 顶层解析失败 → 500（同样拒绝写入，不清空目标）
    const badJson = await POST(new NextRequest('http://localhost/api/ingest/lake', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    }));
    expect(badJson.status).toBe(500);
    // 两键俱缺 = 读契约（action 收敛后不带键根本不触发写；旧路由此处 400 的
    // 「防误清空」危险在新契约下结构性不存在）
    const noKeys = await POST(targetReq('elementwise', { unrelated: 1 }));
    expect(noKeys.status).toBe(200);
    // 键存在但值类型错误（字符串/布尔）→ 400：静默收敛成 null 同样会追加全
    // null 记录抹掉参考线（review #190172787）
    const strVal = await POST(targetReq('elementwise', { baselineMs: '5400000' }));
    expect(strVal.status).toBe(400);
    const boolVal = await POST(targetReq('elementwise', { expectedMs: true }));
    expect(boolVal.status).toBe(400);

    // 被拒后既有目标原样保留（末条生效的追加式存储未被污染）
    const after = await (await POST(targetReq('elementwise'))).json() as { target: { baselineMs: number } };
    expect(after.target.baselineMs).toBe(before.target.baselineMs);

    // 显式带键的 null 是合法清除语义
    const explicitNull = await POST(targetReq('elementwise', { baselineMs: null, expectedMs: 120_000 }));
    expect(explicitNull.status).toBe(200);
  });

  it('并发写入恢复：外部客户端 push 后再写记录（fetch 换父提交重试）', async () => {
    const POST = await lakePOST();
    // 外部客户端向 bare 推一笔新提交：viewer 镜像的 origin/main 落后（非 FF）
    const ext = path.join(TMP, 'ext-clone');
    execSync(`git clone --quiet "${BARE}" "${ext}"`, { stdio: 'pipe' });
    fs.writeFileSync(path.join(ext, `external-${Date.now()}.stamp`), 'external write');
    execSync('git add .', { cwd: ext, stdio: 'pipe' });
    execSync('git -c user.name=ext -c user.email=ext@t commit -q -m "external: advance main"', { cwd: ext, stdio: 'pipe' });
    execSync('git push -q origin main', { cwd: ext, stdio: 'pipe' });
    fs.rmSync(ext, { recursive: true, force: true });

    // 旧实现：重试用同一 stale 父提交 → 三连拒 → 502；修复后 fetch 换父提交成功
    const res = await POST(notesReq('ele-note0001', { kind: 'note', text: '并发写入后的恢复记录' }));
    expect(res.status).toBe(200);
    const { records } = await res.json() as { records: ApiRecord[] };
    expect(records.some(r => r.text === '并发写入后的恢复记录')).toBe(true);
  });

  it('空文本 400 / 未知 sid 404 / 无评分卡 409', async () => {
    const POST = await lakePOST();
    const empty = await POST(notesReq('ele-note0001', { kind: 'note', text: '   ' }));
    expect(empty.status).toBe(400);
    const unknown = await POST(notesReq('no-such-sid'));
    expect(unknown.status).toBe(404);
    // ele-base0009 不在测试库 → 无评分卡
    const noCard = await POST(notesReq('ele-base0009', { kind: 'scorecard' }));
    expect(noCard.status).toBe(409);
  });

  it('edit：按 ts+原文定位改写文本，保留原 ts；原文失配 409', async () => {
    const POST = await lakePOST();
    const before = await (await POST(notesReq('ele-note0001'))).json() as { records: ApiRecord[] };
    const target = before.records.find(r => r.type === 'note' && r.text === '首轮 87 分，loss 收敛');
    expect(target).toBeTruthy();

    const res = await POST(notesReq('ele-note0001', { kind: 'edit', ts: target?.ts, text: target?.text, newText: '首轮 87 分（修订：含 warmup）' }));
    expect(res.status).toBe(200);
    const { records } = await res.json() as { records: ApiRecord[] };
    const edited = records.find(r => r.ts === target?.ts);
    expect(edited?.text).toBe('首轮 87 分（修订：含 warmup）');
    // 行数不变（改写非追加），评分卡记录仍在
    expect(records.filter(r => r.type === 'note')).toHaveLength(before.records.filter(r => r.type === 'note').length);
    expect(records.filter(r => r.type === 'scorecard')).toHaveLength(1);

    // 原文已被改掉 → 再按旧文本编辑失配 409
    const stale = await POST(notesReq('ele-note0001', { kind: 'edit', ts: target?.ts, text: target?.text, newText: 'x' }));
    expect(stale.status).toBe(409);
  });

  it('存量裸目录（单记录位）带 recording 参数：回落现存捕获位不 404，评分卡照常入湖', async () => {
    const POST = await lakePOST();
    // ele-note0001 是存量裸目录会话（DB 行 framework=claude-code 无 -proxy），
    // 客户端按框架推断会带 recording=native——仓内只有捕获位，应回落到它而
    // 不是 404；评分卡取数也不按 capture→-proxy 启发式把已评分会话误判 409
    //（回归：2026-10 review ②，存量数据写入评分快照永久 409/404）
    const get = await POST(notesReq('ele-note0001', { recording: 'native' }));
    expect(get.status).toBe(200);

    const post = await POST(notesReq('ele-note0001', { recording: 'native', kind: 'scorecard' }));
    expect(post.status).toBe(200);
    const { records } = await post.json() as { records: ApiRecord[] };
    expect(records.filter(r => r.type === 'scorecard')).toHaveLength(1);
    // 不钉具体分值：前面的「覆盖语义」用例已把卡改写为 0.42，本用例回归点是
    // 状态码（404/409 不再发生）与快照入湖成功
    expect(typeof records.filter(r => r.type === 'scorecard')[0]?.totalScore).toBe('number');
  });
});

describe('归属取当前位置首传（跨位置迁移）', () => {
  it('cpx 自动上传 others/ → 人工范式上传 → 维护提交：作者=放进范式的人，不被 bot/维护顶掉', async () => {
    // 独立 bare + 镜像：others/ 首传（cann-robot 自动上传）→ 迁入 elementwise/
    //（zhang3）→ 普通格式维护提交触碰（回填形态）——归属必须落在 zhang3
    const BARE2 = path.join(TMP, 'lake-mig.git');
    makeBareLake(BARE2, [
      {
        time: '2026-09-10T10:00:00+08:00',
        message: '提交人: cann-robot 日志路径: /tmp/cpx-ele-mig0001.jsonl 备注: 框架 opencode',
        sessions: [{ sid: 'ele-mig0001', paradigm: 'others', framework: 'opencode' }],
      },
      {
        time: '2026-09-11T10:00:00+08:00',
        message: '提交人: zhang3 内容描述: 范式上传',
        rmDirs: ['others/ele-mig0001'],
        sessions: [{ sid: 'ele-mig0001', paradigm: 'elementwise', framework: 'opencode' }],
      },
      {
        time: '2026-09-12T10:00:00+08:00',
        message: '提交人: 维护者 内容描述: meta 指标回填（模拟维护提交）',
        sessions: [{ sid: 'ele-mig0001', paradigm: 'elementwise', framework: 'opencode' }],
      },
    ]);
    // 换湖走服务端 config.json（单源；env 地址通道已退役，翻 env 不生效）。config 每次
    // 调用现读、镜像目录按远端地址分（<CBAY_HOME>/mirrors/<hash>，新湖 = 新镜像）；runs.ts
    // 模块级 TTL 缓存必须 resetModules 后再导入
    switchLakeConfig({ address: BARE2 });
    try {
      vi.resetModules();
      const { listRuns } = await import('../../../src/lib/collection/lake-view/runs');
      const r = await listRuns({ paradigm: 'elementwise' });
      const row = r.items.find(x => x.sid === 'ele-mig0001');
      expect(row?.author).toBe('zhang3');
      expect(row?.description).toBe('范式上传');
      // lake-notes 读通路（提交信息面板）同口径：readSubmitInfo 按 sessionDir
      //（当前位置）限定 log，others/ 时代的 cann-robot 更老也不参与
      const POST = await lakePOST();
      const notes = await (await POST(notesReq('ele-mig0001'))).json() as {
        submit: { author: string | null; description: string | null };
      };
      expect(notes.submit.author).toBe('zhang3');
      expect(notes.submit.description).toBe('范式上传');
    } finally {
      switchLakeConfig({ address: BARE });
      vi.resetModules();
    }
  });
});

describe('导入列表归属（/api/ingest/lake list → listSessionsIn）', () => {
  const listEntry = async (sid: string) => {
    const route = await import('../../../src/app/api/ingest/lake/route');
    const res = await route.POST(new NextRequest('http://localhost/api/ingest/lake', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'list' }),
    }));
    expect(res.status).toBe(200);
    const { sessions } = await res.json() as { sessions: Array<{ sid: string; submitter: string; description: string; commitTime: string }> };
    return sessions.find(s => s.sid === sid);
  };

  it('viewer 记录/保存不顶掉导入列表归属：提交人/描述/时间仍取上传 commit', async () => {
    // ele-base0009：上传 commit（zhang3 / 2026-09-01）之后只被 viewer 触碰。
    // 导入侧按最后触碰归属，必须跳过 notes(viewer): 维护提交——否则提交人
    // 显示 lake-viewer、描述显示 notes(viewer): …、时间平移到保存时刻
    // （真机 op-fusion/ses_f4c5b0289ffedrT2tJz1GovhyE 污染同源）
    const POST = await lakePOST();
    const note = await POST(notesReq('ele-base0009', { kind: 'note', text: '导入归属回归锚点' }));
    expect(note.status).toBe(200);

    const entry = await listEntry('ele-base0009');
    expect(entry?.submitter).toBe('zhang3');
    expect(entry?.description).toContain('冒烟会话首跑');
    expect(entry?.description).not.toContain('notes(viewer)');
    expect(entry?.commitTime).toBe('2026-09-01T10:00:00+08:00');
  });

  it('覆盖重传（普通格式提交）仍更新导入列表归属；viewer 页保持首传口径', async () => {
    // 模拟覆盖重传：普通「提交人: …」格式提交触碰会话目录（重传的真实提交
    // 形态）。导入侧 = 最后一条非 viewer 提交 → 描述更新为 v2；viewer 页
    // readSubmitInfo = 首传 → 仍 v1。两边口径的刻意分工由此锁定
    const work = path.join(TMP, 'reupload-clone');
    fs.rmSync(work, { recursive: true, force: true });
    execSync(`git clone --quiet "${BARE}" "${work}"`, { stdio: 'pipe' });
    const metaPath = path.join(work, 'elementwise', 'baseline', 'ele-base0009', 'ele-base0009.meta.json');
    fs.writeFileSync(metaPath, `${fs.readFileSync(metaPath, 'utf8')}\n`);
    execSync('git add elementwise/baseline/ele-base0009', { cwd: work, stdio: 'pipe' });
    execSync('git -c user.name=reup -c user.email=reup@localhost commit -q -m "提交人: zhang3 内容描述: v2 重传描述"', { cwd: work, stdio: 'pipe' });
    execSync('git push -q origin main', { cwd: work, stdio: 'pipe' });
    fs.rmSync(work, { recursive: true, force: true });

    // 重传之后再存 viewer note：归属仍是 v2（最后一条非 viewer 提交）
    const POST = await lakePOST();
    const note = await POST(notesReq('ele-base0009', { kind: 'note', text: '重传后的备注' }));
    expect(note.status).toBe(200);

    const entry = await listEntry('ele-base0009');
    expect(entry?.submitter).toBe('zhang3');
    expect(entry?.description).toBe('v2 重传描述');
    expect(entry?.commitTime).not.toBe('2026-09-01T10:00:00+08:00');

    // viewer 页提交信息面板仍取首传（与导入侧口径分工）
    const notes = await (await POST(notesReq('ele-base0009'))).json() as {
      submit: { author: string | null; description: string | null };
    };
    expect(notes.submit.author).toBe('zhang3');
    expect(notes.submit.description).toBe('冒烟会话首跑');
  });
});

// D 根治层（viewer 侧）：meta 带 submitter/description/remark 时，三个归属
// 消费面（运行表/备注面板/导入列表）一律 meta 优先。夹具刻意让 meta 值
//（li4）≠ 上传 commit 的 subject（zhang3）≠ 维护提交 subject（维护者）——
// 任何一个面显示 log 推导值都说明权威源没切到 meta
describe('归属 meta 快照优先（D 根治层）', () => {
  it('meta 快照赢过上传与维护两代 commit：运行表/备注面板/导入列表都显示 meta 值', async () => {
    const BARE3 = path.join(TMP, 'lake-dsnap.git');
    makeBareLake(BARE3, [
      {
        time: '2026-09-15T10:00:00+08:00',
        message: '提交人: zhang3 内容描述: 上传时刻描述',
        sessions: [{ sid: 'ele-dsnap01', paradigm: 'elementwise', framework: 'claude-code', submitter: 'li4', description: 'D 快照权威', remark: 'meta 备注' }],
      },
      {
        // 维护提交：普通格式 subject（无 notes(viewer): 前缀——A 的跳过层
        // 管不到），meta 读改写保留快照字段（真实回填工具行为）；jsonlLines
        // 变化保证 commit 真实触碰会话目录（同内容重写不进 path log）
        time: '2026-09-16T10:00:00+08:00',
        message: '提交人: 维护者 内容描述: meta 指标回填（模拟维护提交）',
        sessions: [{ sid: 'ele-dsnap01', paradigm: 'elementwise', framework: 'claude-code', jsonlLines: 3, submitter: 'li4', description: 'D 快照权威', remark: 'meta 备注' }],
      },
    ]);
    // 单源：换湖 = 改 config.json（每次调用现读；镜像目录按远端地址分）；runs.ts 模块级
    // TTL 缓存必须 resetModules（与迁移 describe 同款）
    switchLakeConfig({ address: BARE3 });
    try {
      vi.resetModules();
      // 运行表（旧代码 = 首传 log 推导 zhang3）
      const { listRuns } = await import('../../../src/lib/collection/lake-view/runs');
      const r = await listRuns({ paradigm: 'elementwise' });
      const row = r.items.find(x => x.sid === 'ele-dsnap01');
      expect(row?.author).toBe('li4');
      expect(row?.description).toBe('D 快照权威');

      // 备注面板「提交信息（上传时填写）」同口径
      const POST = await lakePOST();
      const notes = await (await POST(notesReq('ele-dsnap01'))).json() as {
        submit: { author: string | null; description: string | null; remark: string | null };
      };
      expect(notes.submit.author).toBe('li4');
      expect(notes.submit.description).toBe('D 快照权威');
      expect(notes.submit.remark).toBe('meta 备注');

      // 导入列表（同步侧；旧代码 = 最后非 viewer 提交 log 推导 维护者）
      const route = await import('../../../src/app/api/ingest/lake/route');
      const res = await route.POST(new NextRequest('http://localhost/api/ingest/lake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'list' }),
      }));
      expect(res.status).toBe(200);
      const { sessions } = await res.json() as { sessions: Array<{ sid: string; submitter: string; description: string }> };
      const entry = sessions.find(s => s.sid === 'ele-dsnap01');
      expect(entry?.submitter).toBe('li4');
      expect(entry?.description).toBe('D 快照权威');
    } finally {
      switchLakeConfig({ address: BARE });
      vi.resetModules();
    }
  });
});

// 备注与编辑写入前的密钥治理：实验记录常粘贴命令、日志与配置片段，原样推送
// 会把密钥带进团队共享仓。写入前按与会话正文同一套规则遮蔽，响应带 redacted；
// 清洗后仍有残留则拒绝写入（422 + governance）
describe('备注密钥治理（appendNote / editNote）', () => {
  const NOTE_SECRETS = [
    'sk-ant-api03-AAAA1111BBBB2222CCCC3333DDDD4444EEEE5',
    'LTAIABCD1234EFGH5678IJKL',
    'AAAABBBBCCCCDDDD12345678',
  ];
  const SESSION = 'ele-base0009';
  const notesBlob = () => execSync(`git -C "${BARE}" show "main:elementwise/baseline/${SESSION}/${SESSION}.notes.jsonl"`).toString('utf8');

  it('带密钥的备注：仓内文本已遮蔽，响应 redacted=true', async () => {
    const POST = await lakePOST();
    const text = `导出命令 ANTHROPIC_API_KEY=${NOTE_SECRETS[0]} 阿里云 ${NOTE_SECRETS[1]}，请求头 Authorization: Bearer ${NOTE_SECRETS[2]}`;
    const res = await POST(notesReq(SESSION, { kind: 'note', text }));
    expect(res.status).toBe(200);
    const body = await res.json() as { records: ApiRecord[]; redacted: boolean };
    expect(body.redacted).toBe(true);
    const stored = body.records.filter(r => r.type === 'note').slice(-1)[0]?.text ?? '';
    for (const s of NOTE_SECRETS) {
      expect(stored).not.toContain(s);
      expect(notesBlob()).not.toContain(s);
    }
    // 前后各留 4 位，其余遮蔽
    expect(stored).toContain('sk-a…EEE5');
    expect(stored).toContain('Bearer AAAA…5678');
  });

  it('干净的备注：原文落仓，redacted=false', async () => {
    const POST = await lakePOST();
    const res = await POST(notesReq(SESSION, { kind: 'note', text: '干净的备注，不含密钥' }));
    expect(res.status).toBe(200);
    expect((await res.json() as { redacted: boolean }).redacted).toBe(false);
    expect(notesBlob()).toContain('干净的备注，不含密钥');
  });

  it('编辑成带密钥的文本：同样遮蔽后再落仓，redacted=true', async () => {
    const POST = await lakePOST();
    const before = await (await POST(notesReq(SESSION))).json() as { records: ApiRecord[] };
    const target = before.records.find(r => r.type === 'note' && r.text === '干净的备注，不含密钥');
    expect(target).toBeTruthy();

    const res = await POST(notesReq(SESSION, {
      kind: 'edit', ts: target?.ts, text: target?.text, newText: `改成带密钥的 DASHSCOPE_API_KEY=${NOTE_SECRETS[1]}`,
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as { records: ApiRecord[]; redacted: boolean };
    expect(body.redacted).toBe(true);
    const edited = body.records.find(r => r.ts === target?.ts);
    expect(edited?.text).toBe('改成带密钥的 DASHSCOPE_API_KEY=LTAI…IJKL');
    expect(notesBlob()).not.toContain(NOTE_SECRETS[1]);
  });

  it('清洗后仍有残留：拒绝写入（422 + governance），仓内记录不变', async () => {
    const POST = await lakePOST();
    const before = notesBlob();
    // 残留形态由治理层判定，这里让路由直接依赖的 appendNote 抛 GovernanceError，锁路由的
    // 拒绝分支（治理函数在 context-bay 包内部被调用，对 insight 侧转出模块的 spy 够不着）
    const notes = await import('../../../src/lib/lake/notes');
    const { GovernanceError } = await import('../../../src/lib/lake/governance');
    const spy = vi.spyOn(notes, 'appendNote').mockImplementationOnce(() => {
      throw new GovernanceError('拒绝写入：清洗后仍检出疑似密钥残留。');
    });
    try {
      const res = await POST(notesReq(SESSION, { kind: 'note', text: '无法完全清洗的文本' }));
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ governance: true });
    } finally {
      spy.mockRestore();
    }
    expect(notesBlob()).toBe(before);
  });
});
