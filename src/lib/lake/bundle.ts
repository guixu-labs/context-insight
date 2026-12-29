// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// bundle 编排层（lake-bundle 板块）：
// list / upload / import。bundle = opsbot workflow 包（workflow.json + report.json +
// sessions/），统一布局物理位置 <范式>/<runId>/（目录即目录，与会话资产
// 同款「位置即身份」；缺省根级，历史专区 opsbot-bundle/ 锚定规则同构兼容）。
// 上传数据流（与会话上传同款「导入后上传」——数据源 = insight，sessions/
// runs 归一基础）：已导入 run → staging（run 目录 manifest/report 落盘件 +
// 成员会话按 stageInsightSession 装配〔本机源直传优先、DB 导出兜底〕+
// 合成 bundle.meta.json）→ 治理（jsonl 全量清洗 + .json 深度清洗 + 复检熔断 +
// 大小限）→ mirror.push。导入 = 物化（mirror）→ 解压回明文 → run 域
// import-service job 管线（复用）。不涉及 cpx 捕获语义——bundle 内会话正文
// 即普通 claude-jsonl 件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listBundles, materializeBundle, uploadBundleFolder, ensureLfsBootstrapForRead, type LakeRemote, type LakeBundleEntry, type UploadResult } from './mirror';
import { defaultLakeRemote } from './remote';
import { requirePushCredentials } from './auth';
import { parseSubmitInfo } from './notes';
import { extractSubmitter } from './submit-info';
import { governText, governJsonFile, governFreeText, GovernanceError, MAX_SESSION_BYTES } from './governance';
import { xLake } from './export';
import { stageInsightSession, validateCategory, type SessionRow } from './index';
import { envelopeFields } from '../shared/envelope';
import { decompressToPlain, compressCaptureFile } from '@/lib/compression';
import { validateBundleDir, createImportJob, getImportJob, type ImportJobState } from '@/lib/run/import-service';
import { readRun, runsRoot, runDir } from '@/lib/run/run-store';
import { WORKFLOW_SCHEMA_FILE, type RunWorkflowData, type RunMember } from '@/lib/run/model';
import { createLogger } from '@/lib/logger';
import { StageClock, describeStages, type StageMs } from './stage-clock';
import type { PrismaClient } from '@prisma/client';
import { BUNDLE_MANIFEST_FILE, BUNDLE_REPORT_FILE, BUNDLE_META_FILE } from './bundle-layout';
import { getDerivedScorecard } from '@/lib/scoring';
import type { Scorecard } from '@/lib/scoring/core/types';

const bundleLog = createLogger('lake-bundle');

export type { LakeBundleEntry };

// bundle 总量上限（压缩后字节，防误传巨型包）。可变引用（测试注入小阈值
// 验证熔断路径）；生产初值经 env LAKE_MAX_BUNDLE_MB 覆写。单会话上限沿用
// MAX_SESSION_BYTES（lake/index.ts，env LAKE_MAX_SESSION_MB）。
export const MAX_BUNDLE_BYTES = { value: (() => {
  const v = Number(process.env.LAKE_MAX_BUNDLE_MB);
  return Number.isFinite(v) && v > 0 ? Math.floor(v * 1024 * 1024) : 1024 * 1024 * 1024;
})() };

// 单会话上限复用会话侧同款常量（governance.ts，env LAKE_MAX_SESSION_MB）。

export interface LakeBundleView extends LakeBundleEntry {
  imported: boolean;
}

/** bundle 列表（含 imported 标记：run-store 已有该 runId 即已导入）。 */
export function listLakeBundles(remote?: LakeRemote, root?: string): LakeBundleView[] {
  return listBundles(remote ?? defaultLakeRemote()).map(e => ({ ...e, imported: readRun(e.runId, root) != null }));
}

// ── 成员收集：manifest 全树（含子图内层）的 session 成员 → (sessionId, location) ──

function collectSessionMembers(data: RunWorkflowData): { sessionId: string; location: string }[] {
  const out: { sessionId: string; location: string }[] = [];
  const walk = (members: RunMember[]): void => {
    for (const m of members) {
      if (m.kind === 'session' && m.sessionId && m.location) {
        out.push({ sessionId: m.sessionId, location: m.location });
      }
      if (m.data?.members) walk(m.data.members);
    }
  };
  walk(data.members);
  return out;
}

/** 上传时合成 bundle.meta.json（cc-bundle-meta，x_lake 信封）：提交信息
 *  快照（与 commit message 同源同值）+ 展示快照（name/status/规模）+ opGen
 *  标注（上传表单与 session 同款必选项）。范式不入 meta——位置即身份
 *  （bundle 落 <范式>/<runId>/，列表范式由目录推导，与会话同源）。 */
function synthesizeBundleMeta(
  stagingBundle: string,
  runId: string,
  manifest: { name?: string | null },
  reportTotals: { members?: number; session_files?: number } | null,
  sessionCount: number,
  description: string | null,
  opGen?: 'success' | 'failure',
  scorecard?: Scorecard | null,
): void {
  const submit = parseSubmitInfo(description);
  const data: Record<string, unknown> = { runId, uploadedAt: new Date().toISOString() };
  if (submit.author) data.submitter = submit.author;
  if (submit.description) data.description = submit.description;
  if (submit.remark) data.remark = submit.remark;
  if (typeof manifest.name === 'string' && manifest.name) data.name = manifest.name;
  if (sessionCount > 0) data.sessionCount = sessionCount;
  if (reportTotals?.members != null) data.memberCount = reportTotals.members;
  if (opGen) data.opGen = opGen;
  const meta = scorecard?.meta;
  if (scorecard && meta) {
    data.scorecard = {
      scorerVersion: meta.scorerVersion,
      semanticUsed: meta.semanticUsed,
      sessionCount: meta.sessionCount,
      computedAt: scorecard.computedAt,
      totalScore: scorecard.framework.totalScore,
      veto: scorecard.framework.veto,
      dimensions: scorecard.dimensions.map(d => ({ dimensionId: d.dimensionId, name: d.name, score: d.score })),
    };
  }
  fs.writeFileSync(
    path.join(stagingBundle, BUNDLE_META_FILE),
    JSON.stringify(envelopeFields(xLake('cc-bundle-meta', data)), null, 2) + '\n',
  );
}

// ── 治理：jsonl 全量清洗（慢路径——bundle 会话无 cpx governed 标记）+
// .json 深度清洗（redactInPlace 结构层）+ 复检熔断 + 大小限（压缩后字节）──

function governStagedBundle(stagingBundle: string, runId: string): void {
  const listFiles = (): string[] => {
    const all = fs.readdirSync(stagingBundle, { recursive: true, withFileTypes: true });
    const out: string[] = [];
    for (const d of all) {
      if (!d.isDirectory()) out.push(path.relative(stagingBundle, path.join(d.parentPath, d.name)));
    }
    return out;
  };
  const files = listFiles();
  const unexpected = files.filter(f => !f.endsWith('.jsonl.7z') && !f.endsWith('.jsonl.gz') && !f.endsWith('.jsonl') && !f.endsWith('.json'));
  if (unexpected.length > 0) {
    throw new GovernanceError(`上传熔断：staging 存在白名单外文件（仅允许 .jsonl/.jsonl.7z/.jsonl.gz/.json）：${unexpected.join(', ')}`);
  }

  // jsonl：解压 → 清洗 → 复检 → 压回（bundle 会话 producer 非 cpx，恒走慢路径）
  const residues: string[] = [];
  for (const rel of files.filter(f => f.endsWith('.jsonl') || f.endsWith('.jsonl.7z') || f.endsWith('.jsonl.gz'))) {
    const plain = decompressToPlain(path.join(stagingBundle, rel));
    const { output, residue } = governText(fs.readFileSync(plain, 'utf8'));
    if (residue.length > 0) residues.push(...residue.map(r => `${rel}: ${r}`));
    fs.writeFileSync(plain, output);
  }
  // .json（manifest/report/meta/工具调用成败的伴生文件）：深度清洗 → 复检。
  // manifest 里的 output.text 成员输出摘要、伴生文件里的依据原文同样是不可信输入。
  // workflow.schema.json 是随包权威件（非不可信捕获内容）：redact/重格式化
  // 会破坏与 opsbot 内置权威的字节一致性，整组豁免。
  for (const rel of files.filter(f => f.endsWith('.json') && path.basename(f) !== WORKFLOW_SCHEMA_FILE)) {
    for (const hit of governJsonFile(path.join(stagingBundle, rel))) residues.push(`${rel}: ${hit}`);
  }
  if (residues.length > 0) {
    throw new GovernanceError(`上传熔断：清洗后仍检出疑似密钥残留，已拒绝上传。检出项（值已截断）：\n${residues.slice(0, 10).join('\n')}`);
  }

  // 治理通过 → jsonl 压回 7z（出仓形态），大小限按压缩后字节
  for (const rel of listFiles().filter(f => f.endsWith('.jsonl'))) {
    compressCaptureFile(path.join(stagingBundle, rel));
  }

  // 大小限（压缩后字节）：重新列目录（.jsonl 已压成 .jsonl.7z，旧清单路径失效）
  const perSession = new Map<string, number>();
  let totalBytes = 0;
  for (const rel of listFiles()) {
    const file = path.join(stagingBundle, rel);
    const size = fs.statSync(file).size;
    totalBytes += size;
    if (rel.startsWith('sessions/')) {
      const seg = rel.slice('sessions/'.length).split('/')[0];
      perSession.set(seg, (perSession.get(seg) ?? 0) + size);
    }
  }
  for (const [seg, bytes] of perSession) {
    if (bytes > MAX_SESSION_BYTES.value) {
      throw new GovernanceError(`会话 "${seg}" 超单会话上限（${(bytes / 1024 / 1024).toFixed(1)}MB > ${(MAX_SESSION_BYTES.value / 1024 / 1024).toFixed(0)}MB，压缩后）`);
    }
  }
  if (totalBytes > MAX_BUNDLE_BYTES.value) {
    throw new GovernanceError(`Bundle "${runId}" 超总量上限（${(totalBytes / 1024 / 1024).toFixed(1)}MB > ${(MAX_BUNDLE_BYTES.value / 1024 / 1024).toFixed(0)}MB，压缩后）`);
  }
}

export interface BundleUploadResult extends UploadResult {
  runId: string;
  /** 从开始到推送完成各阶段的耗时（毫秒）：导出成员会话材料、读取评分卡、清洗，再加上镜像内的各步 */
  stages?: StageMs;
  sessionCount: number;
  /** 提交说明里检出密钥、写入前已遮蔽（数据仓里的提交说明与用户填写的不完全相同） */
  redacted: boolean;
  /** manifest 引用但 insight 无会话行（导入时缺文件/已删除）——上传继续，
   *  包内缺该正文，重导入侧呈现 missingFile（与会话级容忍一致） */
  missingSessions: string[];
  warnings: string[];
}

/** 已导入 run 整包上传数据仓 <范式>/<runId>/（原子整体替换；换目录重传 =
 *  旧位置同 commit 迁移删除，runId 全仓唯一）。数据源 = insight（与会话上传
 *  同款「导入后上传」链路）：manifest/report 取 run 目录落盘件（report 回落
 *  源目录，旧 run 兼容），成员会话按 stageInsightSession 装配（本机源直传
 *  优先、DB 导出兜底）。category/opGen（上传表单与 session 同款必选项）：
 *  category 是物理落点（位置即身份），opGen 落 bundle.meta.json + commit
 *  message 范式行（与人读 git log 同源）。 */
export async function uploadLakeBundle(
  prisma: PrismaClient,
  runId: string,
  description: string | undefined,
  remote?: LakeRemote,
  category?: string,
  opGen?: 'success' | 'failure',
  // 调用方给了计时器就用它（页面上的上传任务：带取消信号和进度通知），否则新建一个只记耗时
  clock: StageClock = new StageClock(),
): Promise<BundleUploadResult> {
  if (!/^[\w.-]+$/.test(runId)) throw new Error(`Invalid bundle id: "${runId}"`);
  const { submitter, error: submitterError } = extractSubmitter(description);
  if (submitterError) throw new Error(submitterError);
  // 提交说明做密钥治理（与会话上传共用 governFreeText）：meta 快照与 commit message
  // 都用治理后的文本
  const { output: governedDescription, changed: redacted } = governFreeText(description ?? '');
  const rem = remote ?? defaultLakeRemote();
  requirePushCredentials(rem.pushUrl, rem.pushAuth);
  const categoryValue = validateCategory(rem, category);
  const stored = readRun(runId);
  if (!stored) throw new Error(`Run "${runId}" 未导入——上传数据源是已导入的 run，请先在 Runs 页导入 bundle`);

  const dir = runDir(runsRoot(), runId);
  const t0 = Date.now();
  // staging 必须在镜像缓存目录之外：首次 clone / 镜像自愈会 rmSync 整个缓存目录
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lake-bundle-${runId}-`));
  try {
    const stagingBundle = path.join(stagingRoot, runId);
    fs.mkdirSync(stagingBundle, { recursive: true });
    // manifest：run 目录落盘件原样出仓（仓内锚定名 workflow.json，字节保真）
    fs.copyFileSync(path.join(dir, 'manifest.json'), path.join(stagingBundle, BUNDLE_MANIFEST_FILE));
    // schema：随包权威原样出仓（导入时已随 manifest 落盘 run 目录）；数据仓
    // 内的 bundle 恒带 schema，重导入不再豁免。旧版本导入的 run 缺 schema
    // → 显式拒绝（存量无需兼容，用带 schema 的 bundle 重新导入即可）。
    const schemaSrc = path.join(dir, WORKFLOW_SCHEMA_FILE);
    if (!fs.existsSync(schemaSrc)) {
      throw new Error(`Run "${runId}" 缺 ${WORKFLOW_SCHEMA_FILE}（旧版本导入的 run，无随包 schema）——请用带 schema 的 bundle 重新导入后上传`);
    }
    fs.copyFileSync(schemaSrc, path.join(stagingBundle, WORKFLOW_SCHEMA_FILE));
    // report：导入时随行副本优先，旧 run 回落源目录；两处皆无 = 不带 report（可选件）
    const sourceDir = stored.meta?.data.sourceDir;
    const reportSrc = [path.join(dir, BUNDLE_REPORT_FILE), sourceDir ? path.join(sourceDir, BUNDLE_REPORT_FILE) : '']
      .find(p => p && fs.existsSync(p));
    let reportTotals: { members?: number; session_files?: number } | null = null;
    if (reportSrc) {
      fs.copyFileSync(reportSrc, path.join(stagingBundle, BUNDLE_REPORT_FILE));
      try {
        reportTotals = ((JSON.parse(fs.readFileSync(reportSrc, 'utf8')) as { totals?: { members?: number; session_files?: number } }).totals) ?? null;
      } catch { /* report 畸形：快照规模留空，不阻断上传 */ }
    }

    const missingSessions: string[] = [];
    let sessionCount = 0;
    await clock.run('stage', async () => {
    for (const { sessionId, location } of collectSessionMembers(stored.manifest.data)) {
      if (path.isAbsolute(location) || location.split('/').includes('..')) {
        throw new Error(`manifest 会话 location 越界（${sessionId}: "${location}"）`);
      }
      const session = await prisma.session.findFirst({ where: { taskId: sessionId } }) as SessionRow | null;
      if (!session) {
        missingSessions.push(sessionId);
        continue;
      }
      await stageInsightSession(session, prisma, stagingBundle, location);
      sessionCount += 1;
    }
    });

    // 评分卡快照随包（总分 / 维度分 / 评审是否跑过）：读最新缓存卡，没有就现算规则层；算不出不带
    const scorecard = await clock.run('scorecard', () => getDerivedScorecard(runId, { prisma }))
      .then(got => (got.card && got.card.status === 'completed' ? got.card : null))
      .catch(() => null);
    synthesizeBundleMeta(stagingBundle, runId, stored.manifest, reportTotals, sessionCount, governedDescription, opGen, scorecard);
    clock.sync('govern', () => governStagedBundle(stagingBundle, runId));
    // 范式行由结构化字段注入（与会话上传同款；git %s 折叠 subject，须放空行后 body）
    const commitMessage = governedDescription.trim() + (categoryValue ? `\n\n范式: ${categoryValue}` : '') + `\n\nbundle: ${runId}`;
    const result = await uploadBundleFolder(stagingRoot, runId, commitMessage, rem, categoryValue, clock);
    const warnings = missingSessions.map(sid => `成员会话 ${sid} 不在 insight（导入缺文件或已删除），包内缺该正文`);
    bundleLog.info('bundle upload done', { runId, submitter, category: categoryValue ?? '', opGen: opGen ?? null, redacted, unchanged: result.unchanged, sessions: sessionCount, missing: missingSessions.length, ms: Date.now() - t0 , stages: describeStages({ ...clock.stages, ...result.stages }) });
    return { ...result, runId, sessionCount, redacted, missingSessions, warnings, stages: { ...clock.stages, ...result.stages } };
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export interface BundleImportHandle {
  jobId: string;
  state: ImportJobState;
}

/** 从数据仓导入 bundle：物化 → 解压回明文 → run 域导入 job（fire-and-forget，
 *  轮询 getImportJob；物化目录由 job 终态自清理）。paradigm（可选）= 所在
 *  顶层目录（''=根级）：给定即精确物化；缺省 runId 全仓锚定搜索。
 *  异步：LFS 模式下物化前自举 git-lfs（materializeBundle 是同步函数无法
 *  内嵌；仓内指针 blob 的 --filters smudge 依赖它）——导入与上传同享
 *  「零手工安装」。 */
export async function importLakeBundle(
  runId: string,
  opts?: { prisma?: PrismaClient; root?: string },
  remote?: LakeRemote,
  paradigm?: string,
): Promise<BundleImportHandle> {
  if (!/^[\w.-]+$/.test(runId)) throw new Error(`Invalid bundle id: "${runId}"`);
  const rem = remote ?? defaultLakeRemote();
  if (rem.lfs) await ensureLfsBootstrapForRead();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lake-bundle-import-${runId}-`));
  let bundleDir: string;
  try {
    bundleDir = materializeBundle(runId, path.join(tmpRoot, runId), rem, paradigm);
    // 压缩态 → 明文：还原成与本地 bundle 目录同构（import-service 消费明文 .jsonl）
    for (const rel of fs.readdirSync(bundleDir, { recursive: true, withFileTypes: true })) {
      if (!rel.isDirectory() && (rel.name.endsWith('.jsonl.7z') || rel.name.endsWith('.jsonl.gz'))) {
        decompressToPlain(path.join(rel.parentPath, rel.name));
      }
    }
    const validation = validateBundleDir(bundleDir);
    if (!validation.ok || !validation.manifest) {
      throw new Error(validation.error ?? `Bundle "${runId}" 物化后校验失败`);
    }
    const jobId = createImportJob(bundleDir, validation.manifest, { ...opts, cleanupDir: tmpRoot });
    return { jobId, state: getImportJob(jobId)! };
  } catch (e) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    throw e;
  }
}
