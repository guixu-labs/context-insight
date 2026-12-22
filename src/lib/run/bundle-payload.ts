// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// bundle 会话载荷识别：sessions/ 目录布局 → 会话正文文件（jsonl）→ 源类型（sourceType）。
//
// 布局沿用 lake 双记录约定（sessionFolderOf/parseSessionFolder 语义）：一个会话
// 一个目录 <sid>.native/（容错无后缀目录），目录内 <sid>.jsonl 是该会话的正文，
// 明文、.gz、.7z 三种落盘形态都认。
//
// 正文只收 jsonl。以数据库落盘的会话（opencode 的 opencode.db）不把库文件放进
// bundle：先导入 insight，再导出成 jsonl（lake/export.ts，与上传数据仓是同一份
// 导出），bundle 导入与单会话导入、数据仓三者拿到的就是同一种文件。
//
// 源类型不在这里写死：只给一个缺省声明（claude-jsonl 布局），再经
// registry.resolveSource 按文件内容纠偏（如 rollout-*.jsonl 落到 codex）。bundle
// 导入由此与单会话导入共用同一格式轴单点：新源接入只需在 registry 注册适配器，
// 本模块不感知具体框架。

import fs from 'node:fs';
import path from 'node:path';
import { bundleSessionId } from '@/lib/ingest/dsh-bridge/native/source';
import { resolveSource } from '@/lib/ingest/adapters/registry';

/** 会话目录后缀（lake 双记录布局的捕获位标记） */
const NATIVE_SUFFIX = '.native';

/** 正文的落盘形态，声明序 = 同目录多形态并存时的选取优先级 */
const PAYLOAD_EXTENSIONS = ['.jsonl', '.jsonl.gz', '.jsonl.7z'] as const;

/** 缺省源类型：只作 resolveSource 的声明值，不是最终判定 */
const DEFAULT_SOURCE_TYPE = 'claude-jsonl';

/** 会话目录内的正文文件（已定位、未定源类型） */
export interface BundlePayloadFile {
  path: string;
  format: 'jsonl';
}

/** 会话正文 + 解析它所需的源类型（importSession 的 sourceType 实参） */
export interface BundleSessionPayload extends BundlePayloadFile {
  sourceType: string;
}

export interface BundleSessionEntry {
  sid: string;
  dir: string;
  /** null = 目录里没有可导入的正文文件 */
  payload: BundleSessionPayload | null;
}

/** sessions/ 下的目录名 → sid（<sid>.native/ 去后缀；无后缀目录整名即 sid） */
export function sessionDirToSid(dirName: string): string {
  return dirName.endsWith(NATIVE_SUFFIX) ? dirName.slice(0, -NATIVE_SUFFIX.length) : dirName;
}

/** 定位会话目录内的正文文件：只认以 <sid> 命名的 jsonl（文件名即会话身份）。
 *  目录里别的文件（数据库、按其他名字命名的导出件）不是这个会话的正文，不认领。 */
export function findSessionPayload(dir: string, sid: string): BundlePayloadFile | null {
  for (const ext of PAYLOAD_EXTENSIONS) {
    const name = `${sid}${ext}`;
    let isFile = false;
    try {
      isFile = fs.statSync(path.join(dir, name)).isFile();
    } catch {
      // 不存在
    }
    if (isFile) return { path: path.join(dir, name), format: 'jsonl' };
  }
  return null;
}

/** 正文文件 → 源类型：缺省声明 + registry 内容纠偏（格式轴单点）。
 *  探测本身异常（不可读/损坏文件）时回落缺省声明，交给适配器给出具体报错。 */
export function resolvePayloadSource(file: BundlePayloadFile): string {
  if (bundleSessionId(file.path)) return 'dsh-native';
  try {
    return resolveSource(DEFAULT_SOURCE_TYPE, file.path).sourceType;
  } catch {
    return DEFAULT_SOURCE_TYPE;
  }
}

export function resolveSessionPayload(dir: string, sid: string): BundleSessionPayload | null {
  const file = findSessionPayload(dir, sid);
  if (!file) return null;
  return { ...file, sourceType: resolvePayloadSource(file) };
}

/** 枚举 sessions/ 下的会话目录（只认目录，文件忽略），按 sid 排序保证导入序稳定 */
export function enumerateBundleSessions(sessionsDir: string): BundleSessionEntry[] {
  const entries: BundleSessionEntry[] = [];
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return entries;
  }
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const dir = path.join(sessionsDir, dirent.name);
    const sid = sessionDirToSid(dirent.name);
    if (sid.length === 0) continue;
    entries.push({ sid, dir, payload: resolveSessionPayload(dir, sid) });
  }
  return entries.sort((a, b) => a.sid.localeCompare(b.sid));
}
