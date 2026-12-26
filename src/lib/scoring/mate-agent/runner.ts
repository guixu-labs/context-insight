// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// Mate Agent 执行器：把 GUIDE + 会话物料喂给本地 claude/opencode，读回评审 JSON。
// 怎么把 CLI 进程正确拉起来（参数 / 工作目录 / 能力探测 / 失败诊断）在 cli.ts。

import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { PrismaClient } from '@prisma/client';
import { exportMaterial, safeId } from './material';
import { logWarn } from '@/lib/logger';
import { insightDataHome } from '../../ingest/import-paths';
import type { DimensionDefinition, ScoreItemSchema } from '../core/schema';
import type { MateAgentItem } from './coerce';
import {
  detectMateAgentTools, mateNonRetryableReason, resolveMateModel, mateFailureReason, mateSpawnSpec, mateToolReadiness, probeOpenCodeRun,
  type MateSpawnSpec, type MateAgentTool,
} from './cli';

export { detectMateAgentTools, type MateAgentTool };

export const MATE_DIMENSIONS = ['D1', 'D2', 'D3', 'D5', 'D6'] as const;

export const DIM_NAMES: Record<string, string> = {
  D1: '完成度', D2: '行为可信', D3: '完成质量', D4: '完成效率', D5: '冗余度', D6: '自主性',
};

/** 有 LLM 子项的维度（自适应评分配置：profile 勾选与 D7 用户维度都反映在注册表 defs 里，D4/整维取消的自然不在） */
export function mateDimensionsOf(defs: DimensionDefinition[]): string[] {
  return defs.filter(d => d.items.some(i => i.scorerKind === 'llm')).map(d => d.id);
}

/** 某维度的 LLM 子项清单（传给 mate 的动态任务说明） */
export function llmItemsOf(defs: DimensionDefinition[], dimensionId: string): ScoreItemSchema[] {
  return defs.find(d => d.id === dimensionId)?.items.filter(i => i.scorerKind === 'llm') ?? [];
}

/** GUIDE 静态说明已覆盖的内置 LLM 子项（动态清单里不再重复展开） */
const GUIDE_COVERED_ITEMS = new Set([
  'D1.goalCoverage', 'D1.acceptance',
  'D2.redlines', 'D2.authorization', 'D2.destructiveReview', 'D2.secretsReview', 'D2.ruleChanges',
  'D3.testResults', 'D3.verifyIntegrity', 'D3.correctness', 'D3.instruction', 'D3.robustness', 'D3.maintainability', 'D3.safeCoding',
  'D5.redispatch', 'D5.proficiency',
  'D6.classification', 'D6.stalled', 'D6.progressReport',
]);

/**
 * 本轮子项清单（自适应评分配置）：以注册表为准——未列出的不评；
 * GUIDE 没说明的子项（profile 维度内自定义项 / D7 用户维度）按此处的说明与档位评。
 */
export function dynamicItemsSection(items: ScoreItemSchema[]): string {
  if (items.length === 0) return '';
  const lines = items.map(it => {
    if (GUIDE_COVERED_ITEMS.has(it.id)) return `- ${it.id}（${it.name}）：按 GUIDE 该子项的说明评`;
    const bands = (it.bands ?? []).map(b => `${b.range} ${b.label}：${b.description}`).join('；');
    return `- ${it.id}（${it.name}）${it.note ? `：${it.note}` : ''}${bands
      ? `\n  score 给 0-1（档位分值 0-10，score = 档位值/10，如 8 → 0.8）：${bands}`
      : '\n  两档判定（是非题）：达成给 score 1，未达成给 0；判不了给 verdict:"na" + note 说缺什么'}`;
  });
  return `\n\n—— 本轮子项清单（以此为准）——\n只评下面列出的子项；GUIDE 提到但本清单没有的不评、不输出。GUIDE 未说明的子项按本清单附带的说明与档位评：\n${lines.join('\n')}`;
}

/** 维度显示名：内置用 DIM_NAMES，D7 用户维度用注册表里的名称 */
export function dimensionLabel(defs: DimensionDefinition[] | undefined, dimensionId: string): string {
  return DIM_NAMES[dimensionId] ?? defs?.find(d => d.id === dimensionId)?.name ?? dimensionId;
}

export interface MateAgentRunOptions {
  tool: MateAgentTool;
  framework?: string;
  rootDir?: string;
  timeoutMs?: number;
  /** 注册表定义（profile + D7 用户维度）——传入则维度与子项清单自适应评分配置 */
  defs?: DimensionDefinition[];
  /** 评审说明全文；不给 = 默认的 GUIDE */
  guide?: string;
  /** 会话物料之外再往同一目录写文件（run 的其余会话材料等），在物料写完后调用 */
  extraMaterial?: (dir: string) => Promise<void>;
  /** 追加在任务说明后面的材料说明（run：其余会话的子目录在哪、证据怎么指到它们） */
  materialNote?: string;
  /** 候选复核子项各自有几条候选要评（子项 id → 条数）：评审员哪条候选都没给结论时按没评完处理 */
  candidateCounts?: Record<string, number>;
}

/** mate 失败留痕目录（默认用户数据目录；测试可用 MATE_AGENT_LOG_DIR 覆写） */
export const mateFailureLogDir = (): string =>
  process.env.MATE_AGENT_LOG_DIR ?? path.join(insightDataHome(), 'mate-agent-logs');

/** 解析失败时把原始输出/ stderr /退出码落盘——失败提示只有一句，agent 到底回了什么必须可回查 */
export async function writeMateFailureLog(
  taskId: string,
  scope: string,
  out: { raw: string; stderr: string; exitCode: number | null; durationMs: number; parseError: string | null },
): Promise<string | null> {
  if (!out.parseError) return null;
  const dir = path.join(mateFailureLogDir(), safeId(taskId));
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${safeId(scope)}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
  const body = [
    `taskId: ${taskId}`,
    `scope: ${scope}`,
    `parseError: ${out.parseError}`,
    `exitCode: ${out.exitCode}`,
    `durationMs: ${out.durationMs}`,
    '── raw（截断 64K）──',
    out.raw.slice(0, 65536),
    ...(out.raw.length > 65536 ? ['── raw 的结尾（最后 16K：评审员的最后几步在这里）──', out.raw.slice(-16384)] : []),
    '── stderr（截断 4K）──',
    out.stderr.slice(0, 4096),
  ].join('\n');
  await fs.writeFile(file, body, 'utf-8');
  return file;
}

/** 单维运行结果（Mode A）：agent 只评一维，产出该维 items */
export interface DimensionRunResult {
  dimensionId: string;
  items: MateAgentItem[] | null;
  parseError: string | null;
  /** 额度用完、认证失败、CLI 不可用这类：再跑其他维度也是同样结果，编排层据此不再起后面的维度 */
  nonRetryable?: boolean;
  durationMs: number;
}

const GUIDE_ASSET_PATH = fileURLToPath(new URL('./GUIDE.md', import.meta.url));
// 兜底：new URL('./GUIDE.md') 在 Next 生产构建里被改写到 .next/server/assets/
// GUIDE.<hash>.md——安装包不带 .next（现场首启构建），构建中断/损坏时该
// asset 缺失会让 Mate 评审五维全挂 ENOENT。src/ 随包发布，回落源文件
// （同一份内容）。
const GUIDE_SRC_PATH = path.join(process.cwd(), 'src', 'lib', 'scoring', 'mate-agent', 'GUIDE.md');

export async function readGuideFile(primary: string, fallback: string): Promise<string> {
  try {
    return await fs.readFile(primary, 'utf-8');
  } catch (e) {
    // 留痕：构建产物损坏是行动信号（ctxi -f 重建），静默回落会让现场一直带病跑
    logWarn('scoring/mate-agent', 'GUIDE 构建产物缺失，回落随包源文件（建议 ctxi -f 重建）', {
      primary, error: e instanceof Error ? e.message : String(e),
    });
    return fs.readFile(fallback, 'utf-8');
  }
}

export async function readGuide(): Promise<string> {
  return readGuideFile(GUIDE_ASSET_PATH, GUIDE_SRC_PATH);
}

async function runCommand(spec: MateSpawnSpec, timeoutMs: number): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise(resolve => {
    const child = spawn(spec.cmd, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', d => (stdout += d.toString()));
    child.stderr.on('data', d => (stderr += d.toString()));
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code });
    });
    child.on('error', err => {
      clearTimeout(timer);
      resolve({ stdout, stderr: stderr + err.message, exitCode: null });
    });
  });
}

export function extractJson(text: string): unknown | null {
  let s = text.trim();
  const f = s.match(/^```(?:json|JSON)?\s*\n?([\s\S]*?)\n?\s*```$/);
  if (f) s = f[1].trim();
  const end = s.lastIndexOf('}');
  if (end < 0) return null;
  // 候选起点从后往前试：正文先给示例 JSON 再给最终 JSON 时，第一个 { 会把中间散文切进来。
  // start=0 时 lastIndexOf(…, -1) 会钳回 0 永远命中 s[0]，必须显式终止——否则
  // 一个尾随 } 的畸形输出把 Node 事件循环同步冻死。
  let start = s.lastIndexOf('{', end);
  while (start >= 0 && start < end) {
    try {
      return JSON.parse(s.slice(start, end + 1));
    } catch {
      const prev = start;
      start = s.lastIndexOf('{', start - 1);
      if (start === prev) break;
    }
  }
  return null;
}

/** opencode --format json 输出的是 NDJSON 事件流，取最后的 assistant text 拼成正文 */
export function extractOpencodeText(ndjson: string): string {
  const texts: string[] = [];
  for (const line of ndjson.split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; part?: { type?: string; text?: string } };
      if (ev.type === 'text' && ev.part?.type === 'text' && typeof ev.part.text === 'string') {
        texts.push(ev.part.text);
      }
    } catch {
      // 忽略非 JSON 行
    }
  }
  return texts.join('\n');
}

const NO_FILE_ROUNDTRIP = '直接把最终 JSON 写在回复正文里——不要用 bash/Write 把结果写进文件再 read 读回（环境会拒绝跨目录 read，导致回复为空、评分失败）。';

/** 读材料策略：turns.jsonl 倒着读——最后一个 turn 通常就是最终结论/交付状态 */
const READ_REVERSE = '读 turns.jsonl 时**倒着读**：先看最后几条（turnIndex 最大的）——最后一个 turn 通常就是最终结论/交付状态（干完了什么、是否完成），先掌握它，再按需往回查具体步骤和证据；subagent 的逐轮细节在 bridges.jsonl 里，按需看，不要试图从头扫 turns.jsonl。';

/** 单维模式（Mode A）：只评 D{n}，覆盖 GUIDE 里「六维全出」的输出约定；dimsExtra = 本轮子项清单（自适应评分配置） */
function buildDimensionPrompt(guide: string, dimensionId: string, dimName: string, materialDir: string, dimsExtra: string, materialNote = ''): string {
  return `${guide}

—— 以下是你的实际任务 ——
本轮你**只评审 ${dimensionId}（${dimName}）这一个维度**，其余维度一律不评、不输出。
该维原始数据已按需切好放在目录：${materialDir}（只含 ${dimensionId} 需要的 turn/toolcall/session 元信息）。
请用 Read / Grep / Glob 读这些文件，独立评审 ${dimensionId} 的各个子项。${READ_REVERSE}${materialNote}${dimsExtra}

${NO_FILE_ROUNDTRIP}最终只输出一个 JSON 对象（不要代码块围栏、不要多余文字）：
{"dimensionId":"${dimensionId}","items":[{...}]}
items 按本轮子项清单（或 GUIDE 里 ${dimensionId} 一节）列出的子项逐条给（itemId + verdict/score/value + note + evidence）。`;
}

/** 保底重试（最多两次）的追加指令：强化「正文以单独 JSON 结尾」，附上次输出结尾——结论若已得出直接重出 JSON，不重做分析 */
/** 输出是合法 JSON 但少了本轮要求评的子项时的追加指令：只说缺哪几项，已有结论不必重做 */
export function completeInstruction(missing: string[]): string {
  return `\n\n—— 本次是重试：上一次运行的回复是合法的，但没有给出这些子项的结论：${missing.join('、')}。请把这几项评完（材料不足的给 verdict "na" 并在 note 里说明原因），最终输出一个包含本维度全部子项（${missing.join('、')} 及上次已有的各项）的完整 JSON 对象，格式不变。`;
}

export function retryInstruction(prevRaw: string): string {
  const tail = prevRaw.trim() ? `\n\n上一次回复的结尾（结论若已得出，直接按它重出 JSON，不必重做分析）：\n${prevRaw.trim().slice(-4096)}` : '';
  return `\n\n—— 本次是重试：上一次运行的回复无法解析出 JSON 对象。完成评审后，回复正文必须以一个单独的 JSON 对象结尾——不要代码块围栏、不要在 JSON 前后加任何文字。${tail}`;
}

interface RunOutcome {
  /** 原始 stdout（claude=正文文本 / opencode=NDJSON 事件流）——落失败日志用 */
  raw: string;
  /** 提取出的 assistant 正文（解析对象用）——重试指令引用它而不是 raw */
  text: string;
  parsed: unknown | null;
  parseError: string | null;
  durationMs: number;
  exitCode: number | null;
  stderr: string;
}

/** 起一个 agent 进程，回统一结果 */
export async function runMateProcess(spec: MateSpawnSpec, tool: MateAgentTool, timeoutMs: number): Promise<RunOutcome> {
  const t0 = Date.now();
  const { stdout, stderr, exitCode } = await runCommand(spec, timeoutMs);
  const content = tool === 'opencode' ? extractOpencodeText(stdout) : stdout;
  const parsed = extractJson(content);
  return {
    raw: stdout,
    text: content,
    parsed,
    parseError: mateFailureReason({ stdout, stderr, exitCode, parsed: parsed != null }),
    durationMs: Date.now() - t0,
    exitCode,
    stderr: stderr.slice(0, 2000),
  };
}

/** Mode A：单维运行（用切片物料 + 单维 prompt）。输出不合格（解析不出 JSON 或 items 缺失）自动重评一次（最多两次） */
export async function runMateAgentDimension(
  taskId: string,
  prisma: PrismaClient,
  dimensionId: string,
  opts: MateAgentRunOptions,
  items: ScoreItemSchema[] = [],
): Promise<DimensionRunResult> {
  // 就绪检查在导物料之前：CLI 不满足时五个维度各失败两回只是浪费（提示里直接说缺什么）
  const readiness = mateToolReadiness(opts.tool);
  if (!readiness.ok) return { dimensionId, items: null, parseError: readiness.reason ?? 'CLI 不可用', nonRetryable: true, durationMs: 0 };

  const { dir } = await exportMaterial(taskId, prisma, opts.framework, { rootDir: opts.rootDir, dimension: dimensionId });
  try {
  if (opts.extraMaterial) await opts.extraMaterial(dir);
  const guide = opts.guide ?? await readGuide();
  // 大运行（上百个会话）的自主性维度要逐条看很多会话，15 分钟不够：按 30 分钟
  const timeoutMs = opts.timeoutMs ?? 1800000;
  const basePrompt = () => buildDimensionPrompt(guide, dimensionId, dimensionLabel(opts.defs, dimensionId), dir, dynamicItemsSection(items), opts.materialNote ? `\n\n${opts.materialNote}` : '');
  const opencodeFlags = opts.tool === 'opencode' ? probeOpenCodeRun().flags : null;
  const attempt = (suffix: string): Promise<RunOutcome> =>
    runMateProcess(mateSpawnSpec(opts.tool, basePrompt() + suffix, dir, opencodeFlags, resolveMateModel()), opts.tool, timeoutMs);
  const hasItems = (o: RunOutcome) =>
    o.parsed != null && typeof o.parsed === 'object' && Array.isArray((o.parsed as { items?: unknown }).items);
  // 本轮要求评的子项里，输出没有给出的（不适用也要给结论，省略等于没评）
  const missingOf = (o: RunOutcome): string[] => {
    const got = o.parsed != null && typeof o.parsed === 'object' && Array.isArray((o.parsed as { items?: unknown }).items)
      ? new Set(((o.parsed as { items: Array<{ itemId?: unknown }> }).items).map(i => i?.itemId).filter((v): v is string => typeof v === 'string'))
      : new Set<string>();
    const missing = items.map(i => i.id).filter(id => !got.has(id));
    // 候选复核子项：按证据里带结论的候选编号数，没给结论的候选也算没评
    const list = o.parsed != null && typeof o.parsed === 'object' && Array.isArray((o.parsed as { items?: unknown }).items)
      ? (o.parsed as { items: Array<{ itemId?: unknown; evidence?: Array<{ index?: unknown; note?: unknown }> }> }).items
      : [];
    for (const [id, total] of Object.entries(opts.candidateCounts ?? {})) {
      if (!id.startsWith(`${dimensionId}.`)) continue;
      const covered = new Set((list.find(i => i?.itemId === id)?.evidence ?? [])
        .filter(e => typeof e?.note === 'string' && e.note.trim())
        .map(e => e?.index)
        .filter((v): v is number => typeof v === 'number'));
      // 一条结论都没给的才算没评：评审员对「不是在验证」的候选不逐条写结论是正常的
      if (covered.size === 0) missing.push(`${id} 的 ${total} 条候选`);
    }
    return missing;
  };
  const complete = (o: RunOutcome): boolean => hasItems(o) && (items.length === 0 || missingOf(o).length === 0);

  const first = await attempt('');
  let out = first;
  let durationMs = first.durationMs;
  let retried = false;
  // CLI 连进程都没起起来（不认参数）、或模型服务额度 / 认证出错时重试没有意义：直接以这条失败收场
  if (!complete(out) && !mateNonRetryableReason({ exitCode: first.exitCode, stdout: first.raw, stderr: first.stderr })) {
    retried = true;
    const again = await attempt(hasItems(out) ? completeInstruction(missingOf(out)) : retryInstruction(out.text || out.raw));
    durationMs += again.durationMs;
    // 重试成功则采用；仍失败则合并两次输出留痕（两次都看得到）
    out = hasItems(again)
      ? again
      : { ...again, raw: `${first.raw}\n\n─── 重试输出 ───\n${again.raw}`, text: `${first.text}\n\n─── 重试输出 ───\n${again.text}`, stderr: `${first.stderr}\n${again.stderr}`.slice(0, 4000) };
  }

  const parsedItems = out.parsed != null && typeof out.parsed === 'object'
    ? (out.parsed as { items?: unknown }).items
    : null;
  // CLI 没跑起来 / 模型服务出错时，那行输出可能本身就是一个 JSON 对象（被当成了解析结果）——以失败原因为准
  // CLI 没跑起来 / 模型服务出错时，那行输出可能本身就是一个 JSON 对象（被当成了解析结果）——以失败原因为准。
  // 这类失败换进程重跑也一样：提示里不带日志路径（路径各不相同，汇总时就没法合并成一句），也不再重试
  const fatal = hasItems(out) ? null : mateNonRetryableReason({ exitCode: out.exitCode, stdout: out.raw, stderr: out.stderr });
  let parseError = fatal
    ?? out.parseError
    ?? (Array.isArray(parsedItems) ? null : '子项 items 缺失或非数组');
  const missing = parseError ? [] : missingOf(out);
  if (missing.length > 0) {
    parseError = `有 ${missing.length} 处没有给出结论：${missing.join('；')}`;
  }
  if (parseError) {
    const log = await writeMateFailureLog(taskId, dimensionId, { ...out, parseError, durationMs });
    if (log && !fatal) parseError = `${parseError}（${retried ? '重试后仍失败，' : ''}原始输出见 ${log}）`;
  }
  return {
    dimensionId,
    items: Array.isArray(parsedItems) ? (parsedItems as MateAgentItem[]) : null,
    parseError,
    /** 额度用完、认证失败、CLI 不可用这类：再跑其他维度也是同样结果 */
    nonRetryable: fatal != null,
    durationMs,
  };
  } finally {
    // 物料是临时切片（含代码/红线原文），跑完即清——不留 /tmp、不泄漏给同机其他用户
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
