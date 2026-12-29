// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import fs from 'node:fs';
import path from 'node:path';
import Ajv from 'ajv';
import { readCaptureBuffer, readCaptureHead } from '@/lib/compression';
import { createLogger } from '@/lib/logger';
import { truncateUtf16Safe } from '@/lib/shared/text-strip';
import type { RawInteraction, SessionListItem } from '@/lib/shared/types';
import type { SourceDescriptor } from './contract';

const log = createLogger('raw-interaction');
const nullableText = { type: ['string', 'null'], default: null };
const nonempty = { type: 'string', pattern: '\\S' };
const tokens = { type: 'integer', minimum: 0, maximum: 2147483647, default: 0 };
const millis = { type: 'integer', minimum: -8640000000000000, maximum: 8640000000000000 };
const optionalMillis = { ...millis, type: ['integer', 'null'] };
const validate = new Ajv({ useDefaults: true, strictNumbers: true, format: 'full' }).compile({
  type: 'object',
  required: ['role', 'content', 'timestamp'],
  properties: {
    role: nonempty,
    content: { type: ['string', 'null'] },
    timestamp: { type: 'string', format: 'date-time' },
    timeInfo: {
      type: ['object', 'null'], required: ['created'],
      properties: { created: millis, completed: millis },
    },
    agent: nullableText, subagent_name: nullableText, subagent_session_id: nullableText,
    subagent_type: nullableText, model: nullableText, modelID: nullableText,
    providerID: nullableText, finish_reason: nullableText,
    latency: { type: ['integer', 'null'], default: null, minimum: 0, maximum: 2147483647 },
    usage: {
      type: ['object', 'null'], default: null,
      properties: {
        total: tokens, input: tokens, output: tokens, reasoning: tokens,
        cacheRead: tokens, cacheWrite: tokens, inputMessagesTokens: tokens,
        cost: { type: 'number', default: 0 },
      },
    },
    tool_calls: {
      type: ['array', 'null'], default: null,
      items: {
        type: 'object', required: ['toolCallId', 'toolName', 'state'],
        properties: {
          toolCallId: nonempty, toolName: nonempty, state: nonempty,
          argsJson: nullableText, resultJson: nullableText,
          errorType: nullableText, errorMessage: nullableText,
          startedAt: optionalMillis, completedAt: optionalMillis,
        },
      },
    },
  },
});

export class InvalidRawInteractionError extends Error {}

export function looksLikeRawInteraction(value: unknown): boolean {
  return !!value && typeof value === 'object' && 'role' in value && typeof value.role === 'string'
    && 'content' in value && 'timestamp' in value && !('type' in value);
}

function* lines(buffer: Buffer) {
  let start = 0;
  let number = 0;
  while (start < buffer.length) {
    const newline = buffer.indexOf(10, start);
    const end = newline < 0 ? buffer.length : newline;
    const text = buffer.toString('utf8', start, end).trim();
    number++;
    if (text) yield { number, text, complete: newline >= 0 };
    start = end + 1;
  }
}

function detectContent(file: string): boolean | null {
  try {
    for (let limit = 16 * 1024; ; limit *= 2) {
      const head = readCaptureHead(file, limit);
      const first = lines(head).next().value;
      if (first && !first.text.startsWith('{')) return false;
      if (first?.complete || head.length !== limit) {
        return first ? looksLikeRawInteraction(JSON.parse(first.text)) : null;
      }
    }
  } catch {
    return null;
  }
}

function parseFile(file: string): RawInteraction[] {
  const rows: RawInteraction[] = [];
  for (const { number, text } of lines(readCaptureBuffer(file))) {
    const location = `RawInteraction ${path.basename(file)} 第 ${number} 行`;
    let row: RawInteraction;
    try {
      row = JSON.parse(text);
    } catch {
      throw new InvalidRawInteractionError(`${location}：JSON 语法错误`);
    }
    if (!validate(row)) {
      const error = validate.errors?.[0];
      throw new InvalidRawInteractionError(`${location}：${error?.dataPath ?? ''} ${error?.message ?? '字段无效'}`);
    }
    const created = Date.parse(row.timestamp);
    if (!Number.isFinite(created)) throw new InvalidRawInteractionError(`${location}：timestamp 无效`);
    row.timeInfo ??= { created };
    rows.push(row);
  }
  if (!rows.length) throw new InvalidRawInteractionError(`${path.basename(file)} 没有 RawInteraction 记录`);
  return rows;
}

function deriveSessionId(file: string): string | null {
  return /^(.+)\.jsonl(?:\.7z|\.gz)?$/i.exec(path.basename(file))?.[1] ?? null;
}

function* sessionFiles(source: string, id?: string): Generator<string> {
  const stat = fs.statSync(source, { throwIfNoEntry: false });
  if (stat?.isFile()) {
    yield source;
    return;
  }
  if (!stat?.isDirectory()) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(source, { withFileTypes: true });
  } catch (error) {
    log.warn('Skipping unreadable directory', { source, error: String(error) });
    return;
  }
  for (const entry of entries) {
    const file = path.join(source, entry.name);
    if (entry.isDirectory() && entry.name !== 'subagents') yield* sessionFiles(file, id);
    if (!entry.isFile()) continue;
    const candidate = deriveSessionId(entry.name);
    if (candidate && (id === undefined || candidate === id) && detectContent(file)) yield file;
  }
}

function listSessions(source: string): SessionListItem[] {
  const sessions: SessionListItem[] = [];
  for (const file of sessionFiles(source)) {
    const id = deriveSessionId(file);
    if (!id) continue;
    try {
      const rows = parseFile(file);
      const query = rows.find(r => !r.subagent_session_id && r.role === 'user' && r.content)?.content;
      sessions.push({
        id, createdAt: rows[0].timestamp, endedAt: rows[rows.length - 1].timestamp,
        firstQuery: query ? truncateUtf16Safe(query, 200) : null,
        turnCount: rows.length,
        modelName: rows.find(r => !r.subagent_session_id && r.role === 'assistant' && r.model)?.model ?? null,
        totalTokens: rows.reduce((sum, r) => sum + (r.usage?.total ?? 0), 0),
      });
    } catch (error) {
      if (file === source) throw error;
      log.warn('Skipping invalid session', { file, error: String(error) });
    }
  }
  return sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export const rawInteractionSource: SourceDescriptor = {
  sourceType: 'raw-interaction',
  framework: 'raw-interaction',
  detectContent,
  deriveSessionId,
  listSessions,
  readSession(source, id) {
    const file = sessionFiles(source, id).next().value;
    return file ? parseFile(file) : [];
  },
  listSessionFiles(source, id) {
    const filePath = sessionFiles(source, id).next().value;
    return filePath ? [{ role: 'main', filePath, relPath: path.basename(filePath) }] : [];
  },
};
