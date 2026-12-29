// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

// /import 深链参数契约（lib/import-deeplink）——消费侧必须逐字认得 contextbay-viewer
// 的 apps/viewer/src/lib/insight-link.ts 产出的两种地址：
//   sessionImportHref → <insightUrl>/import?sid=<sid>&recording=<capture|native>
//   bundleImportHref  → <insightUrl>/import?runId=<runId>[&paradigm=<范式>]
import { describe, it, expect } from 'vitest';
import { parseImportTarget, runHrefOf } from '@/lib/import-deeplink';

const q = (search: string) => Object.fromEntries(new URLSearchParams(search));

describe('parseImportTarget', () => {
  it('会话：sid + recording（capture / native）；recording 缺省 capture', () => {
    expect(parseImportTarget(q('sid=e2e-dl-cap0001&recording=capture'))).toEqual({ kind: 'session', sid: 'e2e-dl-cap0001', recording: 'capture' });
    expect(parseImportTarget(q('sid=e2e-dl-nat0001&recording=native'))).toEqual({ kind: 'session', sid: 'e2e-dl-nat0001', recording: 'native' });
    expect(parseImportTarget(q('sid=e2e-dl-raw0001'))).toEqual({ kind: 'session', sid: 'e2e-dl-raw0001', recording: 'capture' });
    // 未知 recording 值按缺省位（裸目录）处理——与 /api/ingest/lake import 动作的缺省一致
    expect(parseImportTarget(q('sid=x&recording=bogus'))).toEqual({ kind: 'session', sid: 'x', recording: 'capture' });
  });

  it('运行包：runId + 可选 paradigm（所在顶层目录，位置即身份）', () => {
    expect(parseImportTarget(q('runId=minidemo01&paradigm=opsbot-bundle'))).toEqual({ kind: 'bundle', runId: 'minidemo01', paradigm: 'opsbot-bundle' });
    // viewer 的 paradigm 为 null 时不带该参数 → 缺省全仓搜索
    expect(parseImportTarget(q('runId=minidemo01'))).toEqual({ kind: 'bundle', runId: 'minidemo01', paradigm: null });
    expect(parseImportTarget(q('runId=minidemo01&paradigm='))).toEqual({ kind: 'bundle', runId: 'minidemo01', paradigm: null });
  });

  it('缺参数 / 空白 → null；同带 sid 与 runId 按会话优先；首尾空白与重复键取首个', () => {
    expect(parseImportTarget({})).toBeNull();
    expect(parseImportTarget(q('sid=%20&runId=%20'))).toBeNull();
    expect(parseImportTarget(q('sid=a&recording=native&runId=b'))).toEqual({ kind: 'session', sid: 'a', recording: 'native' });
    expect(parseImportTarget(q('runId=%20minidemo01%20'))).toEqual({ kind: 'bundle', runId: 'minidemo01', paradigm: null });
    expect(parseImportTarget({ sid: ['first', 'second'] })).toEqual({ kind: 'session', sid: 'first', recording: 'capture' });
  });

  it('URL 解码后的值原样进入目标（sid / runId 不做二次转义）', () => {
    expect(parseImportTarget(q(`sid=${encodeURIComponent('ses:a/b')}&recording=native`))).toEqual({ kind: 'session', sid: 'ses:a/b', recording: 'native' });
  });
});

describe('runHrefOf', () => {
  it('运行包 → /run/<runId>（runId 转义），与资产列表的 run 行链接同形', () => {
    expect(runHrefOf('minidemo01')).toBe('/run/minidemo01');
    expect(runHrefOf('a b')).toBe('/run/a%20b');
  });
});
