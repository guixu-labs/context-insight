// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You should not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 服务端启动自报（Next instrumentation，register 每个服务实例引导时执行一次）：
// 打一行当前生效的日志配置（开关/级别/输出方式/输出位置），经 logger 双通道
// 落文件 + 上屏——启动终端立刻能看到日志去哪了，不用翻配置猜。构建阶段
// （NEXT_PHASE=phase-production-build）也会触发 register，跳过免噪。
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const { logInfo, logWarn, loggerConfigSnapshot } = await import('@/lib/logger');
  // BigInt JSON 垫片：roll-up BigInt 列配套，先于任何路由/序列化装上（幂等）
  await import('@/lib/bigint-json');
  const cfg = loggerConfigSnapshot();
  logInfo('logger', 'boot 日志配置', { enabled: cfg.enabled, level: cfg.level, file: cfg.file, stdout: cfg.stdout, dir: cfg.dir });
  // 数据仓 lake 实现（context-bay 包）接线：本机目录 CBAY_HOME（缺省 ~/.context-bay）、库内日志
  // 接进本 logger、首次启动从 insight 旧目录复制远端配置与凭据（一次性）、补 legacyConfigDirs（幂等）。
  // setupContextBay 自身绝不抛（各步失败只告警、记进 failures）；这里再兜一层，接线问题不挡启动
  const { setupContextBay } = await import('@/lib/context-bay-setup');
  try {
    const bay = setupContextBay();
    // migrated = 本次真的从旧目录复制到了东西（config 或凭据任一非 missing）
    const m = bay.migrated;
    logInfo('lake', 'boot context-bay', {
      home: bay.home,
      migrated: m != null && (m.config !== 'missing' || m.auth !== 'missing'),
      ...(m ? { config: m.config, credentials: m.auth } : {}),
      failures: bay.failures.map(f => `${f.step}:${f.category}`).join(',') || undefined,
    });
  } catch (e) {
    logWarn('lake', 'context-bay 接线异常（已跳过，不影响启动）', { error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
  }
  // 构建标识自报（进程身份锚点）：version 是构建期常量、BUILD_ID 取启动时
  // 刻磁盘态——boot 行与事后磁盘对不上即混代进程实锤（2026-11-12 事故补位）
  const { readBuildIdentity } = await import('@/lib/build-identity');
  logInfo('logger', 'boot 构建标识', { ...readBuildIdentity(), pid: process.pid });
  // wire 工具时长预热（性能层，后台不阻塞启动）：捕获冷读是秒级同步阻塞，
  // 不预热则重启后第一个踩中的请求为整段买单（详见 tool-timing-warm 模块头）
  const { prisma } = await import('@/lib/db');
  const { warmWireTimings } = await import('@/lib/tool-timing-warm');
  void warmWireTimings(prisma)
    .then(summary => logInfo('tool-timing', 'wire 预热完成', { ...summary }))
    .catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      logInfo('tool-timing', 'wire 预热失败（请求路径冷读兜底）', { message });
    });
  // 会话失败数预热（后台，页面请求的计算排在它前面）：首页 Errors 指标卡和会话
  // 详情要用全部会话的失败数，不预热则重启后第一次打开要等全部算完（详见
  // session-error-count 模块头）
  const { warmSessionErrorCounts } = await import('@/lib/collection/session-error-count');
  void warmSessionErrorCounts(prisma)
    .then(summary => logInfo('session-errors', '失败数预热完成', { ...summary }))
    .catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      logInfo('session-errors', '失败数预热失败（请求路径现算兜底）', { message });
    });
  // 列表活跃时间预热：最新的 100 个会话先算好，打开首页、翻前几页不用现算
  const { warmSessionActivity } = await import('@/lib/collection/session-activity');
  void warmSessionActivity(prisma)
    .then(summary => logInfo('session-activity', '活跃时间预热完成', { ...summary }))
    .catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      logInfo('session-activity', '活跃时间预热失败（请求路径现算兜底）', { message });
    });
}
