// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// opencode 来源会话没有捕获 jsonl，上传前由 insight DB 导出 claude-jsonl。
// 输出 = lake 仓库布局（sessions/<sid>/<sid>.jsonl + sessions/<sid>/subagents/），
// 重新导入经 claude-jsonl adapter 走标准管线。保真边界：turns/toolCalls/token
// 级数据齐全，会话的工作目录随 cc-session-meta 带出；system prompt / Full
// Context 不含（opencode 原生 db 没有）。
// 工具调用是否失败的结论不写在这里：导入时按正文和现行规则重新判断，供其他
// 读取方使用的结论写在同目录的伴生文件里（tool-outcomes.ts）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { envelopeFields } from '../shared/envelope';
import { isFailureState } from '../tool-call-errors';

interface ExportTurn {
  id: string;
  turnIndex: number;
  role: string;
  content: string | null;
  model: string | null;
  modelId: string | null;
  providerId: string | null;
  temperature: number | null;
  maxTokens: number | null;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  isSubagent: boolean;
  subagentSessionId: string | null;
  subagentName: string | null;
  latencyMs: number;
  ttftMs: number | null;
  finishReason: string | null;
  createdAt_ts: Date | null;
  createdAt: Date;
}

interface ExportToolCall {
  turnId: string;
  toolCallId: string;
  toolName: string;
  argsJson: string | null;
  resultJson: string | null;
  state: string;
  errorType: string | null;
  errorMessage: string | null;
  durationMs: number;
  startedAt: Date | null;
  completedAt: Date | null;
}

interface ExportBridge {
  dispatchToolCallId: string | null;
  subagentSessionId: string | null;
  subagentType: string | null;
  subagentName: string | null;
}

type MinimalPrisma = {
  session: { findFirst(args: { where: Record<string, string> }): Promise<{ id: string; taskId: string; framework: string; version: string | null; directory: string | null } | null> };
  turn: { findMany(args: { where: { sessionId: string }; orderBy: { turnIndex: 'asc' } }): Promise<ExportTurn[]> };
  toolCall: { findMany(args: { where: { turn: { sessionId: string } } }): Promise<ExportToolCall[]> };
  interactionBridge: { findMany(args: { where: { sessionId: string } }): Promise<ExportBridge[]> };
};

// 信封构造（键名与双写统一经 shared/envelope——ENVELOPE_KEY 常量族），
// 双轨期与 legacy 顶层字段（source/duration_ms/stopReason）并存，读方按
// readEnvelope 双名优先级解析。
export function xLake(schema: string, data: Record<string, unknown>) {
  return { schema, version: 1, data };
}

function toISO(d: Date | null): string {
  return (d ?? new Date(0)).toISOString();
}

// 消息编号由轮次决定，不用随机数：同一个会话每次导出的正文完全相同，重复上传
// 才能判定为内容不变。形态仍是 UUID。
function messageIdOf(turnId: string): string {
  const h = crypto.createHash('sha256').update(turnId).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function toolResultText(tc: ExportToolCall): string {
  if (tc.resultJson == null) return '';
  try {
    const parsed: unknown = JSON.parse(tc.resultJson);
    if (typeof parsed === 'string') return parsed;
    return JSON.stringify(parsed);
  } catch {
    return tc.resultJson;
  }
}

// 一组 turn → claude 行。assistant 行带 tool_use 块（后续紧跟一条 user 行收
// tool_result，claude-jsonl 的 collectAllToolResults 从 user 行读结果）。
function turnGroupToLines(turns: ExportTurn[], toolCallsByTurn: Map<string, ExportToolCall[]>): string[] {
  const lines: string[] = [];
  for (const t of turns) {
    const ts = toISO(t.createdAt_ts ?? t.createdAt);
    const tcs = toolCallsByTurn.get(t.id) ?? [];

    if (t.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = [];
      if (t.content) blocks.push({ type: 'text', text: t.content });
      for (const tc of tcs) {
        let input: Record<string, unknown> = {};
        try { input = tc.argsJson ? JSON.parse(tc.argsJson) : {}; } catch { input = { raw: tc.argsJson }; }
        blocks.push({ type: 'tool_use', id: tc.toolCallId, name: tc.toolName, input });
      }
      lines.push(JSON.stringify({
        type: 'assistant',
        message: {
          id: messageIdOf(t.id),
          role: 'assistant',
          content: blocks.length > 0 ? blocks : (t.content ?? ''),
          model: t.model ?? undefined,
          usage: t.totalTokens > 0 ? {
            input_tokens: t.inputTokens,
            output_tokens: t.outputTokens,
            cache_read_input_tokens: t.cacheReadTokens || undefined,
            cache_creation_input_tokens: t.cacheWriteTokens || undefined,
          } : undefined,
        },
        timestamp: ts,
        // source 标记声明"本行由 insight 导出生成、duration_ms 承载真实 latency"。
        // 专用值 'insight-export'（不以 -proxy 结尾）：adapter 侧同源识别让
        // duration_ms 生效，但 proxySourceOf 不认 → version/徽标不误标成代理捕获。
        // 无任何标记时 adapter 走 native 分支，时间戳差算 latency 覆盖 duration_ms。
        source: 'insight-export',
        duration_ms: t.latencyMs || undefined,
        stopReason: t.finishReason ?? undefined,
        ...envelopeFields(xLake('cc-db-turn', {
          latencyMs: t.latencyMs,
          ttftMs: t.ttftMs ?? undefined,
          stopReason: t.finishReason ?? undefined,
          reasoningTokens: t.reasoningTokens || undefined,
          modelId: t.modelId ?? undefined,
          providerId: t.providerId ?? undefined,
          temperature: t.temperature ?? undefined,
          maxTokens: t.maxTokens ?? undefined,
          // 来源记录的失败：把来源给出的类别和说明一起带出（codex 命令的退出码
          // 不在输出文本里，导入时正文判断不出来）。状态正常的调用即使行上记了
          // 类别也不带：那是从正文推断出的结论，导入时按现行规则重新判断
          toolCalls: tcs.map(tc => ({
            toolUseId: tc.toolCallId,
            state: tc.state,
            ...(isFailureState(tc.state) ? { errorType: tc.errorType ?? undefined, errorMessage: tc.errorMessage ?? undefined } : {}),
            durationMs: tc.durationMs || undefined,
            startedAt: tc.startedAt ? tc.startedAt.toISOString() : undefined,
            completedAt: tc.completedAt ? tc.completedAt.toISOString() : undefined,
          })),
          turnKind: (t.role as string) === 'system' ? 'system' : 'normal',
        })),
      }));
      if (tcs.length > 0) {
        lines.push(JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: tcs.map(tc => ({
              type: 'tool_result',
              tool_use_id: tc.toolCallId,
              content: toolResultText(tc),
              // is_error 只表示来源记录的失败。根据结果内容判断出的失败与疑似失败
              // 不写在这里，它们写在同目录的工具调用成败伴生文件里
              is_error: isFailureState(tc.state),
            })),
          },
          timestamp: ts,
        }));
      }
    } else if (t.role === 'user' && t.content != null) {
      lines.push(JSON.stringify({
        type: 'user',
        message: { role: 'user', content: t.content },
        timestamp: ts,
      }));
    } else if (t.role === 'system' && t.content != null) {
      // skill 注入 / 命令消息被管线重分类为 system turn —— type:'system' 行
      // 在 adapter 的 system 分支还原（缺这条分支时 system turn 导出即蒸发）
      lines.push(JSON.stringify({
        type: 'system',
        message: { role: 'system', content: t.content },
        timestamp: ts,
      }));
    }
  }
  return lines;
}

// 导出为 lake 仓库布局文件，返回写出的相对路径（相对 outDir）。
// framework：同 sid 双行（方案一）消歧——不带时裸 taskId findFirst 在双行下
// 取行不确定，可能把他行的轮次导出上传到错误记录类的目录（错误数据出机器）
export async function exportSessionToClaudeJsonl(
  prisma: MinimalPrisma,
  taskId: string,
  outDir: string,
  framework?: string | null,
): Promise<string[]> {
  const where: Record<string, string> = { taskId };
  if (framework) where.framework = framework;
  const session = await prisma.session.findFirst({ where });
  if (!session) throw new Error(`Session not found: "${taskId}"`);

  const turns = await prisma.turn.findMany({
    where: { sessionId: session.id },
    orderBy: { turnIndex: 'asc' },
  });
  const toolCalls = await prisma.toolCall.findMany({ where: { turn: { sessionId: session.id } } });
  const bridges = await prisma.interactionBridge.findMany({ where: { sessionId: session.id } });

  const toolCallsByTurn = new Map<string, ExportToolCall[]>();
  for (const tc of toolCalls) {
    const list = toolCallsByTurn.get(tc.turnId) ?? [];
    list.push(tc);
    toolCallsByTurn.set(tc.turnId, list);
  }

  const sid = session.taskId;
  const written: string[] = [];
  const sessionDir = path.join(outDir, 'sessions', sid);
  fs.mkdirSync(sessionDir, { recursive: true });

  const mainTurns = turns.filter(t => !t.isSubagent);
  const mainFile = path.join(sessionDir, `${sid}.jsonl`);
  fs.writeFileSync(mainFile, turnGroupToLines(mainTurns, toolCallsByTurn).join('\n') + '\n');
  written.push(path.posix.join('sessions', sid, `${sid}.jsonl`));

  // cc-session-meta：文件级 producer/framework/version 声明（修复重导入
  // framework 错变 claude-code、version 丢失）。工作目录是会话的属性而不是
  // 某一行的属性，jsonl 行里没有它的位置，也在这里带出——评分按它区分改动的
  // 是不是工作目录里的代码
  fs.writeFileSync(
    path.join(sessionDir, `${sid}.meta.json`),
    JSON.stringify({
      ...envelopeFields(xLake('cc-session-meta', {
        producer: 'insight-export',
        framework: session.framework,
        ccVersion: session.version ?? undefined,
        directory: session.directory ?? undefined,
        sid,
      })),
    }, null, 2) + '\n',
  );
  written.push(path.posix.join('sessions', sid, `${sid}.meta.json`));

  // 子会话分组 → subagents/<subId>.jsonl + meta.json（toolUseId 从桥接数据取）
  const subGroups = new Map<string, ExportTurn[]>();
  for (const t of turns) {
    if (!t.isSubagent || !t.subagentSessionId) continue;
    const list = subGroups.get(t.subagentSessionId) ?? [];
    list.push(t);
    subGroups.set(t.subagentSessionId, list);
  }
  for (const [subId, subTurns] of subGroups) {
    const subFile = path.join(sessionDir, 'subagents', `${subId}.jsonl`);
    fs.mkdirSync(path.dirname(subFile), { recursive: true });
    fs.writeFileSync(subFile, turnGroupToLines(subTurns, toolCallsByTurn).join('\n') + '\n');
    written.push(path.posix.join('sessions', sid, 'subagents', `${subId}.jsonl`));

    const bridge = bridges.find(b => b.subagentSessionId === subId) ?? null;
    // 名字以轮次上记的为准（opencode 会话的轮次记的是代理类型），派发关系里的
    // 任务标题只在轮次没有名字时兜底——重新导入后子代理的名字与导出前一致
    const name = subTurns.find(t => t.subagentName)?.subagentName ?? bridge?.subagentName ?? null;
    const meta = {
      toolUseId: bridge?.dispatchToolCallId ?? null,
      name,
      agentType: bridge?.subagentType ?? null,
      ...envelopeFields(xLake('cc-subagent-meta', {
        toolUseId: bridge?.dispatchToolCallId ?? null,
        name,
        agentType: bridge?.subagentType ?? null,
        subagentSessionId: subId,
      })),
    };
    const metaFile = path.join(sessionDir, 'subagents', `${subId}.meta.json`);
    fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n');
    written.push(path.posix.join('sessions', sid, 'subagents', `${subId}.meta.json`));
  }

  return written;
}
