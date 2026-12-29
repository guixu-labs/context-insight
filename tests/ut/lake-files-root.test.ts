// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// lake 文件根锚定 IT（A4 切换到 context-bay 包之后）：config.json / credentials / bin /
// mirrors 全部在 context-bay 的本机目录 CBAY_HOME 下（insight、viewer、cbay 共用同一份）。
// 锚定优先级：setCbayHome() 显式注入 > CBAY_HOME 环境变量 > ~/.context-bay。
// insight 时代的 CONTEXT_PROXY_DIR / CONTEXT_INSIGHT_HOME 不再影响 lake 文件位置（e2e boot
// 与测试 setup 改设 CBAY_HOME 隔离）——本文件锁定新优先级，并锁死旧通道确实失效：
// 漏改的隔离会让测试服务读写真实 ~/.context-bay 的配置（本文件前身的同款事故）。
import { describe, it, expect, afterEach } from 'vitest'
import os from 'node:os'
import path from 'node:path'

import { serverConfigPath, lakeFilesRoot, mirrorsRoot, setCbayHome, cbayHomeRedirected } from '../../src/lib/lake/server-config'
import { authFilePath } from '../../src/lib/lake/auth'
import { privateLfsBinDir } from '../../src/lib/lake/lfs-setup'

const REAL_HOME = path.join(os.homedir(), '.context-bay')

afterEach(() => {
  setCbayHome(null)
  delete process.env.CBAY_HOME
  delete process.env.CONTEXT_PROXY_DIR
  delete process.env.CONTEXT_INSIGHT_HOME
})

describe('lake 文件根锚定：setCbayHome > CBAY_HOME > ~/.context-bay', () => {
  it('CBAY_HOME 隔离：lake 配置/凭据/bin/mirrors 全部落进隔离 home', () => {
    process.env.CBAY_HOME = '/tmp/e2e-isolated-home/context-bay'
    expect(lakeFilesRoot()).toBe('/tmp/e2e-isolated-home/context-bay')
    expect(serverConfigPath()).toBe('/tmp/e2e-isolated-home/context-bay/config.json')
    expect(authFilePath()).toBe('/tmp/e2e-isolated-home/context-bay/credentials/lake-auth.json')
    expect(privateLfsBinDir()).toBe('/tmp/e2e-isolated-home/context-bay/bin')
    expect(mirrorsRoot()).toBe('/tmp/e2e-isolated-home/context-bay/mirrors')
    // 不在缺省位置 = 沙箱：库不探测真实家目录的旧代产物、不做后台预热
    expect(cbayHomeRedirected()).toBe(true)
  })

  it('setCbayHome 显式注入优先于环境变量（测试经 lake-env 注入的通道）', () => {
    process.env.CBAY_HOME = '/tmp/env-home'
    setCbayHome('/tmp/explicit-home')
    expect(lakeFilesRoot()).toBe('/tmp/explicit-home')
    expect(serverConfigPath()).toBe('/tmp/explicit-home/config.json')
  })

  it('旧通道 CONTEXT_PROXY_DIR / CONTEXT_INSIGHT_HOME 不再影响 lake 文件根（已退役）', () => {
    process.env.CBAY_HOME = '/tmp/cbay-home'
    process.env.CONTEXT_INSIGHT_HOME = '/tmp/old-home'
    process.env.CONTEXT_PROXY_DIR = '/tmp/sandbox/proxy'
    expect(lakeFilesRoot()).toBe('/tmp/cbay-home')
    expect(serverConfigPath()).toBe('/tmp/cbay-home/config.json')
    expect(authFilePath()).toBe('/tmp/cbay-home/credentials/lake-auth.json')
  })

  it('两者均缺省：回落 ~/.context-bay（生产行为）', () => {
    expect(lakeFilesRoot()).toBe(REAL_HOME)
    expect(serverConfigPath()).toBe(path.join(REAL_HOME, 'config.json'))
    expect(cbayHomeRedirected()).toBe(false)
  })
})
