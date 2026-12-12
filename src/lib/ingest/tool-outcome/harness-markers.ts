// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 工具框架写在结果开头的固定用语。这些用语只由框架产生，出现即说明这次调用失败，
// 用语本身也说明了失败的种类。

import type { ToolCallErrorType } from './types';
import { truncateEvidence } from './evidence';

export interface HarnessMarkerHit {
  errorType: ToolCallErrorType;
  evidence: string;
}

interface HarnessMarker {
  errorType: ToolCallErrorType;
  re: RegExp;
  /** 用语后面还跟着具体原因、原因不同类别不同的，按原因归类 */
  classify?: (reason: string) => ToolCallErrorType;
}

/** 「可能失败的调用」查询条件的一个片段：结果以 startsWith 开头，或者正文里有 contains 这段文字 */
export interface ToolCallErrorQueryItem {
  resultJson: { startsWith: string } | { contains: string };
}

/** 写在结果开头的固定用语。query 是命中这条规则的结果一定满足的查询条件：
 *  读取时的候选行查询（TOOL_OUTCOME_QUERY_OR）由它生成，查询条件和规则写在一起，新增用语时不会漏。 */
interface HeadHarnessMarker extends HarnessMarker {
  query: readonly ToolCallErrorQueryItem[];
}

/** 「Error executing tool …」「Subagent failed …」后面的原因各不相同：参数传错是调用方的问题，
 *  限流、连不上是外部服务的问题，用户拒绝是用户做的决定。 */
function wrappedErrorTypeOf(reason: string): ToolCallErrorType {
  if (/timed out\b/i.test(reason)) return 'timeout';
  const http = reason.match(/\bHTTP (\d{3})\b/);
  if (http != null) {
    if (http[1]!.startsWith('5') || http[1] === '429') return 'server_error';
    if (http[1] === '403') return 'permission';
    return 'bad_args';
  }
  if (/user (?:rejected|dismissed)/i.test(reason)) return 'user_declined';
  if (/unauthorized|access token|permission denied/i.test(reason)) return 'permission';
  if (/invalid ?parameter|validation error|is required|unknown |not found|does not exist|disallowed|consent/i.test(reason)) return 'bad_args';
  if (/usage limit|cannot connect|resource_unavailable|internal error|connection error/i.test(reason)) return 'server_error';
  return 'server_error';
}

// 逐条对照各框架的实际结果整理。前面的规则先匹配。
// 退出码、<tool_use_error> 这两种形态由 evidence.ts 负责，不在此重复。
export const HARNESS_MARKERS: readonly HeadHarnessMarker[] = [
  { errorType: 'interrupted', re: /^\s*\[Tool execution was interrupted\]/, query: [{ resultJson: { startsWith: '[Tool execution was interrupted' } }] },
  { errorType: 'interrupted', re: /^\s*Tool execution aborted\b/, query: [{ resultJson: { startsWith: 'Tool execution aborted' } }] },
  // 取消子任务本身成功时写的是 Task cancelled successfully，不算失败
  { errorType: 'interrupted', re: /^\s*Task cancelled\b(?! successfully)/, query: [{ resultJson: { startsWith: 'Task cancelled' } }] },
  { errorType: 'interrupted', re: /^\s*The user aborted the (?:command|request|operation)\b/i, query: [{ resultJson: { startsWith: 'The user aborted the ' } }] },
  { errorType: 'user_declined', re: /^\s*The user (?:rejected|denied) (?:permission|this (?:action|request|tool call))\b/i,
    query: [{ resultJson: { startsWith: 'The user rejected ' } }, { resultJson: { startsWith: 'The user denied ' } }] },
  { errorType: 'user_declined', re: /^\s*The user dismissed this (?:question|prompt)\b/i, query: [{ resultJson: { startsWith: 'The user dismissed this ' } }] },
  { errorType: 'timeout', re: /^\s*Request timed out\b/, query: [{ resultJson: { startsWith: 'Request timed out' } }] },
  // Claude Code 的命令工具：超时的命令被终止后，退出码后面跟着超时说明
  { errorType: 'timeout', re: /^\s*Exit code -?\d+\s*\n?Command timed out after\b/, query: [{ resultJson: { startsWith: 'Exit code' } }] },
  { errorType: 'timeout', re: /^\s*MCP error -\d+: Request timed out\b/, query: [{ resultJson: { startsWith: 'MCP error -' } }] },
  { errorType: 'permission', re: /^\s*\[permission-guard\]/, query: [{ resultJson: { startsWith: '[permission-guard]' } }] },
  { errorType: 'permission', re: /^\s*PermissionDenied:?\b/, query: [{ resultJson: { startsWith: 'PermissionDenied' } }] },
  { errorType: 'permission', re: /^\s*Permission to use [^\n]+ has been denied\b/, query: [{ resultJson: { startsWith: 'Permission to use ' } }] },
  { errorType: 'permission', re: /^\s*permission denied:/, query: [{ resultJson: { startsWith: 'permission denied:' } }] },
  { errorType: 'bad_args', re: /^\s*The arguments provided to the tool are invalid\b/, query: [{ resultJson: { startsWith: 'The arguments provided to the tool are invalid' } }] },
  // 工具名在句子中间：The Bash tool was called with invalid arguments
  { errorType: 'bad_args', re: /^\s*The [A-Za-z_]+ tool was called with invalid arguments\b/, query: [{ resultJson: { contains: ' tool was called with invalid arguments' } }] },
  { errorType: 'not_found', re: /^\s*File not found:/, query: [{ resultJson: { startsWith: 'File not found:' } }] },
  { errorType: 'not_found', re: /^\s*File does not exist\b/, query: [{ resultJson: { startsWith: 'File does not exist' } }] },
  { errorType: 'not_found', re: /^\s*Skill "[^"\n]+" not found\b/, query: [{ resultJson: { startsWith: 'Skill "' } }] },
  { errorType: 'not_found', re: /^\s*No such skill available\b/, query: [{ resultJson: { startsWith: 'No such skill available' } }] },
  { errorType: 'tool_error', re: /^\s*Could not find (?:oldString|the old string) in the file\b/, query: [{ resultJson: { startsWith: 'Could not find ' } }] },
  { errorType: 'tool_error', re: /^\s*Found multiple matches for (?:oldString|the old string)\b/, query: [{ resultJson: { startsWith: 'Found multiple matches for ' } }] },
  { errorType: 'tool_error', re: /^\s*(?:ripgrep execution failed|Cannot read binary file|cannot start stage)\b/,
    query: [{ resultJson: { startsWith: 'ripgrep execution failed' } }, { resultJson: { startsWith: 'Cannot read binary file' } }, { resultJson: { startsWith: 'cannot start stage' } }] },
  { errorType: 'server_error', re: /^\s*StatusCode: non 2xx status code\b/, query: [{ resultJson: { startsWith: 'StatusCode: non 2xx' } }] },
  { errorType: 'server_error', re: /^\s*MCP error -\d+:/, query: [{ resultJson: { startsWith: 'MCP error -' } }] },
  { errorType: 'server_error', re: /^\s*Error executing tool\b/, classify: wrappedErrorTypeOf, query: [{ resultJson: { startsWith: 'Error executing tool' } }] },
  { errorType: 'server_error', re: /^\s*Transport error \(/, query: [{ resultJson: { startsWith: 'Transport error (' } }] },
  { errorType: 'server_error', re: /^\s*Subagent failed\b/, classify: wrappedErrorTypeOf, query: [{ resultJson: { startsWith: 'Subagent failed' } }] },
];

// opencode 的命令工具把这次调用的说明放在结果末尾的 <shell_metadata> 里，
// 命令超时或被用户中止时只在这里说明，正文里没有别的标志。
const SHELL_METADATA_RE = /<shell_metadata>\s*([^<]{0,400})<\/shell_metadata>/;
const SHELL_METADATA_SIGNALS: readonly HarnessMarker[] = [
  { errorType: 'timeout', re: /shell tool terminated command after exceeding timeout/ },
  { errorType: 'interrupted', re: /User aborted the command/ },
];

/** 固定用语的候选行查询条件，由上面每条规则的 query 生成：存量数据没有记录类别，
 *  读取时按它取回可能失败的行，再逐条按规则判断。规则允许用语前面有空白，所以以空白开头的行也取回。 */
export const TOOL_OUTCOME_QUERY_OR: ToolCallErrorQueryItem[] = [
  ...HARNESS_MARKERS.flatMap(marker => marker.query.map((q): ToolCallErrorQueryItem =>
    'startsWith' in q.resultJson ? { resultJson: { startsWith: q.resultJson.startsWith } } : { resultJson: { contains: q.resultJson.contains } })),
  { resultJson: { startsWith: ' ' } }, { resultJson: { startsWith: '\n' } }, { resultJson: { startsWith: '\t' } },
];

function firstLine(text: string): string {
  const end = text.indexOf('\n');
  return end === -1 ? text : text.slice(0, end);
}

/** 在一段文本里找固定用语。head 是判断「开头」的那一段（结果的开头或结构化结果里的消息），
 *  whole 是完整结果（用于看末尾的 <shell_metadata>）。没有命中返回 null。 */
export function matchHarnessMarker(head: string, whole: string = head): HarnessMarkerHit | null {
  for (const marker of HARNESS_MARKERS) {
    if (marker.re.test(head)) {
      const line = firstLine(head).trim();
      return { errorType: marker.classify?.(line) ?? marker.errorType, evidence: truncateEvidence(line) };
    }
  }
  const tail = whole.length > 2000 ? whole.slice(-2000) : whole;
  const metadata = tail.match(SHELL_METADATA_RE);
  if (metadata != null) {
    for (const marker of SHELL_METADATA_SIGNALS) {
      if (marker.re.test(metadata[1])) {
        return { errorType: marker.errorType, evidence: truncateEvidence(metadata[1].trim()) };
      }
    }
  }
  return null;
}
