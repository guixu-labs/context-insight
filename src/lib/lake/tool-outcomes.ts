// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License. THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND,
// EITHER EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR
// FITNESS FOR A PARTICULAR PURPOSE. See the LICENSE in the root of the software repository for
// the full text of the License.

// 工具调用成败的伴生文件。上传数据仓时，每个会话正文文件（主会话、每个子代理）
// 旁边写一份同名的 <文件名>.tool-outcomes.json，列出这次上传时判断出的失败和疑似
// 失败，给没有 insight 判断规则的读取方用。
//
// - 结论在写出时按导入时的规则重新判断（outcomeFromSourceText）：从正文推断出的
//   结论不读取行上记的，用原始的入参和结果重新算，规则更新后重新上传就是新的结论；
//   来源记录的失败，行上的类别和说明是来源给出的，正文判断不出种类时用它。
// - 文件内容只由会话内容和规则版本决定，不带生成时间：同一个会话重复上传，内容不变。
// - insight 导入会话时不读这个文件，一律按正文重新判断。
// - 正文里的工具调用编号在伴生文件里各有一条结论的才列出；没有失败的调用不列出。
//   summary 记下正文里的工具调用数，读取方据此区分「判断过、没有失败」和文件缺失。
import fs from 'node:fs';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { VERSION } from '@/lib/version';
import { readCaptureText } from '@/lib/compression';
import { outcomeFromSourceText } from '@/lib/ingest/tool-outcome/resolve';
import { blameOfErrorType } from '@/lib/ingest/tool-outcome/types';
import type { ToolCallBlame, ToolCallErrorType, ToolCallOutcome, ToolCallOutcomeBasis, ToolCallOutcomeStatus } from '@/lib/ingest/tool-outcome/types';

export const TOOL_OUTCOMES_SCHEMA = 'cc-tool-outcomes';
export const TOOL_OUTCOMES_VERSION = 1;
export const TOOL_OUTCOMES_SUFFIX = '.tool-outcomes.json';
const EVIDENCE_MAX_LENGTH = 500;

/** 一条判断结果：成功和没有结论的调用不写。 */
export interface ToolOutcomeRecord {
  status: ToolCallOutcomeStatus;
  basis: ToolCallOutcomeBasis;
  errorType: ToolCallErrorType;
  blame: ToolCallBlame | null;
  evidence: string;
}

export interface ToolOutcomesData {
  generator: 'context-insight';
  generatorVersion: string;
  summary: {
    calls: number;
    failed: number;
    suspected: number;
  };
  outcomes: Record<string, ToolOutcomeRecord>;
}

export interface ToolOutcomesFile {
  x_lake: { schema: string; version: number; data: ToolOutcomesData };
}

/** 会话正文文件对应的伴生文件路径：a.jsonl / a.jsonl.7z / a.jsonl.gz → a.tool-outcomes.json */
export function toolOutcomesFileOf(sessionTextFile: string): string {
  return sessionTextFile.replace(/\.jsonl(\.7z|\.gz)?$/, '') + TOOL_OUTCOMES_SUFFIX;
}

export function isToolOutcomesFile(file: string): boolean {
  return file.endsWith(TOOL_OUTCOMES_SUFFIX);
}

/** 目录里直接放着（不进子目录）的会话正文文件，三种形态都算。 */
function directTextFilesOf(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.jsonl(\.7z|\.gz)?$/.test(entry.name))
    .map(entry => path.join(dir, entry.name))
    .sort();
}

/** 一个会话的全部正文文件：主会话一个，子代理各一个。 */
export function sessionTextFilesOf(sessionDir: string): string[] {
  return [...directTextFilesOf(sessionDir), ...directTextFilesOf(path.join(sessionDir, 'subagents'))];
}

/** 正文里出现的工具调用编号，按出现顺序，重复的只留一个。认 claude 布局的 tool_use 和 codex 的 function_call。 */
export function toolUseIdsOfSessionText(text: string): string[] {
  const ids = new Set<string>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const record = parsed as { message?: { content?: unknown }; payload?: { type?: unknown; call_id?: unknown } } | null;
    if (typeof record?.payload?.call_id === 'string'
      && (record.payload.type === 'function_call' || record.payload.type === 'custom_tool_call')) {
      ids.add(record.payload.call_id);
    }
    const content = record?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      const block = item as { type?: unknown; id?: unknown } | null;
      if (block?.type === 'tool_use' && typeof block.id === 'string') ids.add(block.id);
    }
  }
  return [...ids];
}

function recordOf(outcome: ToolCallOutcome): ToolOutcomeRecord {
  return {
    status: outcome.status,
    basis: outcome.basis,
    errorType: outcome.errorType,
    blame: blameOfErrorType(outcome.errorType),
    evidence: outcome.evidence.length > EVIDENCE_MAX_LENGTH ? outcome.evidence.slice(0, EVIDENCE_MAX_LENGTH) : outcome.evidence,
  };
}

/** 一个正文文件的伴生内容。calls 是正文里的工具调用数；conclusions 是其中有结论的调用。 */
export function buildToolOutcomes(calls: string[], conclusions: Map<string, ToolCallOutcome>): ToolOutcomesData {
  const outcomes: Record<string, ToolOutcomeRecord> = {};
  let failed = 0;
  let suspected = 0;
  for (const id of calls) {
    const outcome = conclusions.get(id);
    if (outcome == null) continue;
    outcomes[id] = recordOf(outcome);
    if (outcome.status === 'failed') failed++;
    else suspected++;
  }
  return { generator: 'context-insight', generatorVersion: VERSION, summary: { calls: calls.length, failed, suspected }, outcomes };
}

/** 把一个会话目录里的每个正文文件都配上伴生文件。 */
export async function writeToolOutcomeFiles(sessionDir: string, sessionRowId: string, prisma: PrismaClient): Promise<void> {
  const textFiles = sessionTextFilesOf(sessionDir);
  if (textFiles.length === 0) return;
  const rows = await prisma.toolCall.findMany({
    where: { turn: { sessionId: sessionRowId } },
    select: { toolCallId: true, toolName: true, argsJson: true, resultJson: true, state: true, errorType: true, errorMessage: true },
  });
  const conclusions = new Map<string, ToolCallOutcome>();
  for (const row of rows) {
    const outcome = outcomeFromSourceText(row);
    if (outcome != null) conclusions.set(row.toolCallId, outcome);
  }
  for (const file of textFiles) {
    const data = buildToolOutcomes(toolUseIdsOfSessionText(readCaptureText(file)), conclusions);
    const body: ToolOutcomesFile = {
      x_lake: { schema: TOOL_OUTCOMES_SCHEMA, version: TOOL_OUTCOMES_VERSION, data },
    };
    fs.writeFileSync(toolOutcomesFileOf(file), JSON.stringify(body, null, 2) + '\n');
  }
}
