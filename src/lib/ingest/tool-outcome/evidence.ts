// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 失败证据的提取与分类：从结果原文里找出能说明失败的片段，并归到错误类别。
// 这里的判断只看结果的固定形态（开头的退出码、工具框架的错误外壳、Codex 的失败形态），
// 不依赖具体协议。

import { codexExecFailureEvidenceOf } from '@/lib/tool-conventions';
import type { ToolCallErrorType } from './types';

const EVIDENCE_MAX = 200;

export function truncateEvidence(text: string, max: number = EVIDENCE_MAX): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

// 否定写法：no errors / 无错误；计数为零的汇总行不是失败原因（「FAIL 0」是通过）
const REASON_NEGATIVE_RE = /no (errors?|issues?|problems?|failures?|exceptions?)|(?:无|没有)(?:错误|失败|异常)|\bFAIL(?:ED|S)?\s*[：:]?\s*0\b|\b0\s*(?:failed|failures?|errors?)\b|失败\s*[：:]?\s*0|错误\s*[：:]?\s*0/i;
// 一看就是失败原因的行
const REASON_STRONG_RE = /^(?:make: \*\*\*|npm ERR!|Traceback |fatal:|panic:|Assertion |Segmentation fault|core dumped|Killed|✕|✗|FAIL(?:ED)?\b|\d+ (?:failed|error)s?\b)/i;
// 带有错误关键词的行。中文错误行和写成 CamelCase 的异常类名单独列出（两边没有词边界）
const REASON_KEYWORD_RE = /\b(?:error|fatal|fail|failed|failure|exception|panic|assertion|segfault|segmentation fault|command not found|no such file or directory|permission denied|invalid|aborted|could not|cannot|can't|unable to)\b|"status":\s*"(?:UNKNOWN|ERROR|FAILED|BUSY)"|[A-Za-z]{0,24}(?:Error|Exception)\s*:|失败|错误|异常|必须(?:给|提供|指定|设置|包含)|缺少(?:参数|字段)|参数(?:错误|缺失|不合法)/i;

/** 从输出结尾往前找失败原因。构建工具、测试框架、运行时的错误都写在输出末尾
 *  （异常的最后一行、make 和 pytest 的汇总行）。只看最后 4KB，找不到返回 null。 */
export function terminalErrorReasonOf(output: string | null | undefined): string | null {
  if (!output) return null;
  const tail = output.length > 4096 ? output.slice(-4096) : output;
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line === '' || REASON_NEGATIVE_RE.test(line)) continue;
    if (REASON_STRONG_RE.test(line) || REASON_KEYWORD_RE.test(line)) {
      return line.length > 120 ? `${line.slice(0, 120)}…` : line;
    }
  }
  return null;
}

/** 结果开头的退出码（`Exit code N`）。只在开头才算：正文里出现的 «Exit code» 多半是在
 *  引用别处的输出。没有匹配返回 null；N 为 0（成功）也返回 0 而非 null——旧数据重判
 *  靠 `=== 0` 区分「开头写明成功」与「开头没有退出码」，结尾退出码函数对 0 返回 null。 */
export function exitHeadCodeOf(resultJson: string): number | null {
  const m = resultJson.match(/^Exit code:?\s*(\d+)/);
  return m != null ? Number(m[1]) : null;
}

/** 结果结尾的退出码（`Exited with code N`）。有的工具框架把退出码写在结尾而不是开头。
 *  只认最后一行：正文中间出现的多半是在引用别处的输出。N 为 0 是成功，返回 null。 */
export function exitTailCodeOf(resultJson: string): number | null {
  const tail = resultJson.length > 2000 ? resultJson.slice(-2000) : resultJson;
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line === '') continue;
    const m = line.match(/^Exited with code (-?\d+)$/);
    return m != null && Number(m[1]) !== 0 ? Number(m[1]) : null;
  }
  return null;
}

/** 结果原文里的失败证据。没有返回 null。 */
export function extractErrorEvidence(resultJson: string | null | undefined): string | null {
  if (!resultJson) return null;
  const failure = codexExecFailureEvidenceOf(resultJson);
  if (failure != null) return failure.evidence;
  if (resultJson.includes('<tool_use_error>')) return truncateEvidence(resultJson);
  const code = exitHeadCodeOf(resultJson);
  if (code != null && code !== 0) {
    const reason = terminalErrorReasonOf(resultJson);
    return reason != null
      ? truncateEvidence(`Command failed: Exit code ${code}: ${reason}`)
      : truncateEvidence(`Command failed: ${resultJson}`);
  }
  return null;
}

const EXIT_EVIDENCE_RE = /(?:exit code|exited with code|process exited with code) (-?\d+)/i;

/** 按证据文本归到错误类别。返回 null 表示没有匹配的类别。 */
export function evidenceBucketOf(message: string): ToolCallErrorType | null {
  const m = message.toLowerCase();
  if (m.includes('failed to parse function arguments')) return 'bad_args';
  if (m.includes('sandbox rejected')) return 'sandbox_rejected';
  if (m.includes('unexpected eof') || m.includes('unterminated quoted')
    || m.includes('command not found') || m.includes('syntax error')) return 'shell_syntax';
  if (m.includes('timeout') || m.includes('timed out') || m.includes('deadline exceeded')) return 'timeout';
  if (m.includes('permission') || m.includes('denied') || m.includes('forbidden')
    || m.includes('unauthorized')) return 'permission';
  if (m.includes('format') || m.includes('invalid') || m.includes('parse')) return 'format';
  const exitMatch = m.match(EXIT_EVIDENCE_RE);
  if (exitMatch != null && exitMatch[1] !== '0') return 'exec_failed';
  if (m.includes('rate limit') || m.includes('internal error') || m.includes('overloaded')
    || m.includes('unavailable') || m.includes('econnrefused') || /\b5\d{2}\b/.test(m)) return 'server_error';
  return null;
}

/** 来源已经说明失败、但没有给出类别时，按证据文本归类。
 *  - 来源说成功，但正文里有失败证据：按证据归类，归不进任何一类的记为 tool_error
 *  - 来源说失败：按证据归类，归不进任何一类的记为 exec_failed；没有证据记为 unknown */
export function classifyToolCallError(
  state: string | null | undefined,
  errorMessage: string | null | undefined,
): ToolCallErrorType | null {
  const ok = state === 'ok' || state === 'completed';
  const message = errorMessage != null && errorMessage !== '' ? errorMessage : null;
  if (ok) return message == null ? null : (evidenceBucketOf(message) ?? 'tool_error');
  return message == null ? 'unknown' : (evidenceBucketOf(message) ?? 'exec_failed');
}

export interface ToolCallFailureSemantics {
  kind: ToolCallErrorType;
  evidence: string;
}

/** Codex 命令执行的失败结论。退出码写在传输外壳的头部，剥掉外壳后就没了，
 *  所以适配器在剥外壳之前调用这里，把结论保存下来。 */
export function codexExecFailureOf(
  raw: string,
  exitCode: number | null,
  terminalOutput?: string | null,
): ToolCallFailureSemantics | null {
  const failure = codexExecFailureEvidenceOf(raw);
  if (failure != null) {
    return {
      kind: failure.form === 'spawn_rejected' ? 'sandbox_rejected'
        : failure.form === 'bad_args' ? 'bad_args' : 'exec_failed',
      evidence: failure.evidence,
    };
  }
  if (exitCode != null && exitCode !== 0) {
    const reason = terminalErrorReasonOf(terminalOutput);
    return {
      kind: 'exec_failed',
      evidence: reason != null
        ? `Process exited with code ${exitCode}: ${reason}`
        : `Process exited with code ${exitCode}`,
    };
  }
  return null;
}
