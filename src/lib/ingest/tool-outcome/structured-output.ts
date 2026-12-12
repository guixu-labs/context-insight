// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 结构化的工具结果：有的来源把结果写成一个 JSON 对象，说明文字放在其中某个字段里
// （例如 opencode 的 `{"type":"tool.execution","message":"…"}`）。这里只负责把说明文字取出来，
// 不判断成败。

const MAX_PARSE_LENGTH = 65536;

// 依次查找的字段
const TEXT_KEYS = ['error', 'message', 'output', 'content', 'text', 'result'] as const;

export interface StructuredResult {
  text: string;
}

/** 结果是 JSON 对象、且其中带有说明文字时返回这段文字；否则返回 null（按普通文本处理）。 */
export function unwrapStructuredResult(resultJson: string): StructuredResult | null {
  const first = resultJson[0];
  if (first !== '{' && first !== '[') return null;
  if (resultJson.length > MAX_PARSE_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultJson);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    const parts: string[] = [];
    for (const item of parsed) {
      if (item != null && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
        parts.push((item as { text: string }).text);
      }
    }
    return parts.length > 0 ? { text: parts.join('\n') } : null;
  }
  if (parsed == null || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  for (const key of TEXT_KEYS) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim() !== '') return { text: value };
  }
  return null;
}
