// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 单源架构测试种子：远端配置只从 context-bay 的 <CBAY_HOME>/config.json 来（env 地址/
// 凭据通道已退役）。A4 起 lake 文件根 = CBAY_HOME（insight 时代是 dirname(CONTEXT_PROXY_DIR)）：
// 把 CBAY_HOME 注入临时目录——setCbayHome 覆盖当前进程里的库实例，环境变量覆盖子进程——
// config.json / credentials/ / bin/ / mirrors/ 全部隔离在 tmp 下（防读到开发机真实配置）。
// writeServerLakeConfig 写入当前远端。在 lake 模块首次调用前执行（测试文件模块顶层）。
import path from 'node:path';
import { setCbayHome, writeServerLakeConfig } from '../../src/lib/lake/server-config';

/** 把 context-bay 的本机目录隔离进 <tmp>/context-bay；返回该目录 */
export function isolateCbayHome(tmp: string): string {
  const home = path.join(tmp, 'context-bay');
  process.env.CBAY_HOME = home;
  setCbayHome(home);
  return home;
}

/** 隔离 CBAY_HOME 并写入当前远端；返回 CBAY_HOME */
export function seedLakeConfig(tmp: string, cfg: { address: string; branch?: string; directory?: string }): string {
  const home = isolateCbayHome(tmp);
  writeServerLakeConfig(cfg);
  return home;
}

/** 切换当前远端（同文件多远端场景：每个用例/阶段按需改写服务端配置） */
export function switchLakeConfig(cfg: { address: string; branch?: string; directory?: string }): void {
  writeServerLakeConfig(cfg);
}
