// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 把一个 run（多成员）导出成一份 Markdown：开头是总览（run 名称 + 成员表），后面每个成员会话一节，
// 内容就是该会话单独导出 Markdown 得到的全文。单个会话的 run 不走这里（见 export-md 路由）。

import type { PrismaClient } from '@prisma/client';
import { exportSessionToMarkdown } from './markdown-exporter';
import type { ObserveScope } from '@/lib/observe/scope';
import { buildViewModel } from '@/lib/run/view-model';
import { runMemberRowsOf, type RunMemberRow } from '@/lib/run/member-rows';
import { readRun } from '@/lib/run/run-store';

function fmtDuration(ms: number | null): string {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600000) return `${(ms / 60000).toFixed(1)}min`;
  return `${(ms / 3600000).toFixed(1)}h`;
}

function fmtTokens(n: number): string {
  if (n < 1000) return `${n}`;
  if (n < 1000000) return `${(n / 1000).toFixed(1)}K`;
  return `${(n / 1000000).toFixed(1)}M`;
}

/** 单元格里不能有竖线和换行 */
function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** 成员会话的 Markdown 并进 run 文档：去掉它自己的一级标题，其余标题降一级。
 *  代码块里的行不动。 */
export function demoteIntoSection(markdown: string): string {
  const out: string[] = [];
  let inCode = false;
  let titleSkipped = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inCode = !inCode;
      out.push(line);
      continue;
    }
    const heading = inCode ? null : /^(#{1,6}) (.*)$/.exec(line);
    if (heading) {
      if (!titleSkipped && heading[1].length === 1) {
        titleSkipped = true;
        continue;
      }
      out.push(`${'#'.repeat(Math.min(6, heading[1].length + 1))} ${heading[2]}`);
      continue;
    }
    out.push(line);
  }
  return out.join('\n').replace(/^\n+/, '');
}

function overview(runId: string, runName: string | null, rows: { member: RunMemberRow; label: string | null }[]): string {
  const lines: string[] = [];
  lines.push(`# ${runName ?? runId}`);
  lines.push('');
  lines.push(`**Run:** ${runId} | **成员会话:** ${rows.length} 个`);
  lines.push('');
  lines.push('## 总览');
  lines.push('');
  lines.push('| # | 成员 | 角色 | 节点 | 轮次 | Tokens | 用时 | 会话 id |');
  lines.push('|---|------|------|------|------|--------|------|----------|');
  rows.forEach((r, i) => {
    lines.push(`| ${i + 1} | ${cell(r.member.displayName)} | ${cell(r.member.role)} | ${cell(r.member.nodeId)} | ${r.member.turns} | ${fmtTokens(r.member.totalTokens)} | ${fmtDuration(r.member.durationMs)} | ${cell(r.member.taskId)} |`);
  });
  lines.push('');
  lines.push('下面每个成员会话一节，内容与单独导出该会话得到的 Markdown 相同。');
  lines.push('');
  return lines.join('\n');
}

/** 导出整个 run 的 Markdown；调用方保证 scope 至少有一个成员 */
export async function exportRunToMarkdown(runId: string, prisma: PrismaClient, scope: ObserveScope): Promise<string> {
  const stored = scope.kind === 'run' ? readRun(runId) : null;
  const indexRows = stored ? runMemberRowsOf(buildViewModel(stored.index)) : [];
  const rowKey = (taskId: string, framework: string) => `${taskId}\u0000${framework}`;

  const members = [];
  for (const m of scope.members) {
    const row = indexRows.find(r => rowKey(r.taskId, r.framework) === rowKey(m.taskId, m.framework));
    const session = await prisma.session.findFirst({
      where: { taskId: m.taskId, framework: m.framework },
      select: { id: true, label: true },
    });
    members.push({
      m,
      session,
      member: row ?? {
        taskId: m.taskId, framework: m.framework, version: null, displayName: m.label ?? m.taskId, role: '',
        nodeId: '', generation: 0, attempt: 0, model: null, turns: 0, totalTokens: 0, totalCost: null,
        durationMs: null, contextPeakPct: null, sourcePath: null,
      },
    });
  }

  const parts = [overview(runId, stored?.manifest.name ?? null, members.map(x => ({ member: x.member, label: x.session?.label ?? null })))];
  for (const [i, x] of members.entries()) {
    const sessionId = x.session?.id;
    if (!sessionId) {
      parts.push(`## ${i + 1}. ${x.member.displayName}`);
      parts.push('');
      parts.push('这个成员没有对应的会话记录（没有导入，或者导入时缺正文）。');
      parts.push('');
      continue;
    }
    const body = demoteIntoSection(await exportSessionToMarkdown(x.m.taskId, prisma, x.m.framework));
    parts.push(`## ${i + 1}. ${x.member.displayName}`);
    parts.push('');
    parts.push(body);
    parts.push('');
    parts.push('---');
    parts.push('');
  }
  return `${parts.join('\n').replace(/(\n---\n)+$/, '')}\n`;
}

/** 文件名：run 用 run_<id>.md；id 里只保留字母数字、下划线、点和短横线 */
export function runMarkdownFileName(runId: string): string {
  const safe = runId.replace(/[^\w.-]+/g, '_');
  return `run_${safe}.md`;
}
