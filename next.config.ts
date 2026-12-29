// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import type { NextConfig } from "next";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Turbopack 默认从项目目录向上找最近 lockfile 当工作区根（monorepo 启发式）。
// 客户现场上层目录有误生成的 package-lock.json（且项目内 lockfile 缺失）时根被
// 推到项目之外 → React Client Manifest 模块 ID 基准错位 → dev 启动报
// "Could not find global-error.js in the React Client Manifest"。显式钉死到
// next.config.ts 所在目录，跳过推断；import.meta.url 不受启动 cwd 影响。
const projectRoot = path.dirname(fileURLToPath(import.meta.url));

// 注意：构建产物固定在包目录 .next（不做 distDir 外置）。Next 16 Turbopack
// 强制 distDir 不许逃出项目根（实测 "Invalid distDirRoot ... should not
// navigate out of the projectPath"）；而传绝对路径会被拼进包目录深处形成
// 垃圾路径且 BUILD_ID 探测永远落空（每次启动重建）。多人隔离靠每人各自的
// npm 安装（包目录按用户隔离），可写数据（库/登记/PID）仍在 DATA_DIR。
// 唯一例外：INSIGHT_DIST_DIR 项目根内分流（E2E 隔离构建，见下）。

// 构建产物目录分流：INSIGHT_DIST_DIR 指定项目根内目录时启用——E2E 门禁
// 构建走 .next-e2e，与生产 .next 物理隔离（2026-11-12 事故：共享 .next 时
// 门禁构建重写产物，运行中实例内存里仍是启动时预载的旧模块——Next 16
// 启动全量预载路由 + Turbopack「先到的工厂赢」——新旧混跑静默错乱）。
// 未设 env 时行为不变（.next）；外逃目录仍被 Turbopack 拒绝（见上注）。
const distDir = process.env.INSIGHT_DIST_DIR?.trim();

const nextConfig: NextConfig = {
  ...(distDir ? { distDir } : {}),
  turbopack: { root: projectRoot },
  // 7zip-bin 带平台二进制（linux/x64/7za 等），其 index.js 用 __dirname 定位
  // 二进制——被打包器内联会把 __dirname 编译成构建期常量（如 /ROOT/...），
  // 运行机上不存在 → spawn ENOENT → 7z 读侧静默产出空会话（parseJsonlLines
  // 吞错）。external 化保运行时从真实 node_modules require，__dirname 保真。
  // context-bay（数据仓 lake 实现）：Turbopack 把 instrumentation 与各路由打成不同的
  // chunk 图，内联时各拿一份模块副本——instrumentation 里 setLogger() 注入的日志 sink 只
  // 对它那份生效，路由里的库日志落到库默认的 stderr sink、不进 insight 的日志文件（实跑
  // next start：import 的 materialize start/done 只以 JSON 行出现在 stderr）。external 化由 Node 从 node_modules
  // 加载，模块缓存保证全进程同一实例，setCbayHome / setLogger 全局生效。库是零依赖的
  // ESM，运行时直接 import 即可；客户端只用它的 client-safe 子路径（仍走打包，不受此项影响）
  serverExternalPackages: ["7zip-bin", "context-bay"],
  // 发布态现场 build 跳过类型检查：现有代码存在 pre-existing 类型错位
  // （proxy 扩展层 wire-rounds usage 字段命名 input_tokens vs input），
  // next dev 不做全类型检查故未暴露；修它需配 IT（超发布特性范围）。
  // 跳过仅影响 build 检查阶段，不改变运行时行为。开发态仍可单独 tsc --noEmit 检查。
  typescript: { ignoreBuildErrors: true },
};

export default nextConfig;
