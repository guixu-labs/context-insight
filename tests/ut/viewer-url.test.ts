// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

// VIEWER_URL 单点（lib/viewer-url，V2）：insight → contextbay-viewer 的链接只靠这一个
// 环境变量（缺省 apps/viewer 的端口 21027）。锁三件事：
//   ① 未配置 → 缺省本机地址（与 context-bay 仓 apps/viewer README 的缺省端口一致）
//   ② 配置了 → 去尾斜杠后原样生效（端口 / 路径前缀都保留）
//   ③ 配置写错（空串、非 http(s)、解析不了）→ 回落缺省，不让入口变死链
import { describe, it, expect, afterEach } from 'vitest';
import { DEFAULT_VIEWER_URL, VIEWER_URL_ENV, normalizeViewerUrl, viewerUrl } from '@/lib/viewer-url';

afterEach(() => {
  delete process.env[VIEWER_URL_ENV];
});

describe('normalizeViewerUrl', () => {
  it('缺省 = 本机 viewer 端口 21027（空 / 空白 / null / undefined 同样回落）', () => {
    expect(DEFAULT_VIEWER_URL).toBe('http://127.0.0.1:21027');
    expect(normalizeViewerUrl(undefined)).toBe(DEFAULT_VIEWER_URL);
    expect(normalizeViewerUrl(null)).toBe(DEFAULT_VIEWER_URL);
    expect(normalizeViewerUrl('')).toBe(DEFAULT_VIEWER_URL);
    expect(normalizeViewerUrl('   ')).toBe(DEFAULT_VIEWER_URL);
  });

  it('配置值去首尾空白与尾斜杠后生效；带路径前缀 / 非本机端口原样保留', () => {
    expect(normalizeViewerUrl('http://127.0.0.1:21277')).toBe('http://127.0.0.1:21277');
    expect(normalizeViewerUrl('  https://bay.example.com/viewer/  ')).toBe('https://bay.example.com/viewer');
    expect(normalizeViewerUrl('https://bay.example.com///')).toBe('https://bay.example.com');
  });

  it('配置写错回落缺省：非 http(s) 协议、裸主机名、畸形串', () => {
    expect(normalizeViewerUrl('ftp://127.0.0.1:21027')).toBe(DEFAULT_VIEWER_URL);
    expect(normalizeViewerUrl('javascript:alert(1)')).toBe(DEFAULT_VIEWER_URL);
    expect(normalizeViewerUrl('127.0.0.1:21027')).toBe(DEFAULT_VIEWER_URL);
    expect(normalizeViewerUrl('http://')).toBe(DEFAULT_VIEWER_URL);
  });
});

describe('viewerUrl（读进程环境）', () => {
  it('VIEWER_URL 未设置 → 缺省；设置 → 以环境变量为准', () => {
    delete process.env[VIEWER_URL_ENV];
    expect(viewerUrl()).toBe(DEFAULT_VIEWER_URL);
    process.env[VIEWER_URL_ENV] = 'http://10.0.0.8:21027/';
    expect(viewerUrl()).toBe('http://10.0.0.8:21027');
  });

  it('显式传入 env 对象时与进程环境无关', () => {
    process.env[VIEWER_URL_ENV] = 'http://from-process:1';
    expect(viewerUrl({ VIEWER_URL: 'http://explicit:2' })).toBe('http://explicit:2');
    expect(viewerUrl({})).toBe(DEFAULT_VIEWER_URL);
  });
});
