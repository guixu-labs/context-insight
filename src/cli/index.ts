// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import { Command } from 'commander';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { VERSION_DISPLAY } from '@/lib/version';
import { BRAND_NAME, BRAND_SLUG, BRAND_CLI_ALIAS, BRAND_DESCRIPTION } from '@/lib/branding';
import { loadConfig } from './config';
import { runTui } from './tui/App';
import { sessionsCommand } from './commands/sessions';
import { sessionCommand } from './commands/session';
import { statsCommand } from './commands/stats';
import { compareCommand } from './commands/compare';
import { searchCommand } from './commands/search';
import { turnCommand } from './commands/turn';
import { importCommand } from './commands/import';
import { deleteCommand } from './commands/delete';
import { configCommand } from './commands/config';
import { analyzeCommand } from './commands/analyze';
import { exportCommand } from './commands/export';
import { exportMdCommand } from './commands/export-md';
import { uploadCommand } from './commands/upload';
import { authCommand } from './commands/auth';
import { importBundleCommand, runsCommand } from './commands/run';
import { scoreCommand } from './commands/score';
import { InsightError } from './errors';
import { setupContextBay, wireContextBayLogger } from '@/lib/context-bay-setup';

export function createProgram(): Command {
  const program = new Command();
  program
    .name(BRAND_SLUG)
    .alias(BRAND_CLI_ALIAS)
    .description(BRAND_DESCRIPTION)
    // '-v, --version'：-v 是用户直觉输入（与 cpx 对齐）；-V 为 Commander
    // 默认旗标不保留（多短旗 Commander 不支持），bin 透传名单仍放行 -V
    // 走 Commander 的 unknown option 提示，绝不误入"无参数 → 启动 Web UI"
    .version(`${BRAND_NAME} ${VERSION_DISPLAY}`, '-v, --version')
    .option('--server <url>', 'Backend server URL (default: CONTEXT_SERVER env > config.json > port registry > http://localhost:21025)')
    .option('--timeout <ms>', 'Request timeout in ms', '15000');

  program
    .command('tui')
    .description('Launch interactive TUI mode')
    .action(async (opts, cmd) => {
      const globalOpts = cmd.parent?.opts() ?? {};
      await runTui(loadConfig(globalOpts));
    });

  const authCmd = authCommand();

  program.addCommand(sessionsCommand());
  program.addCommand(sessionCommand());
  program.addCommand(statsCommand());
  program.addCommand(compareCommand());
  program.addCommand(searchCommand());
  program.addCommand(turnCommand());
  program.addCommand(importCommand());
  program.addCommand(deleteCommand());
  program.addCommand(configCommand());
  program.addCommand(analyzeCommand());
  program.addCommand(exportCommand());
  program.addCommand(exportMdCommand());
  program.addCommand(uploadCommand());
  program.addCommand(authCmd);
  program.addCommand(importBundleCommand());
  program.addCommand(runsCommand());
  program.addCommand(scoreCommand());

  // ctxi auth 直接读写服务端配置与凭据文件：执行前接线 context-bay（幂等），服务端首次启动之前
  // 也能看到迁移后的配置与凭据。日志走 stderr——CLI 的 stdout 是用户可见输出。upload / import /
  // import-bundle / runs 走 HTTP 到运行中的服务端，不需要本地迁移，不挂。--version / --help 不经
  // 这里，不触发迁移、不写配置、不打日志。setupContextBay 自身绝不抛，这里再兜一层
  authCmd.hook('preAction', () => {
    try { setupContextBay({ logger: 'stderr' }); } catch (e) { console.error(`[lake] context-bay 接线异常（已跳过）: ${e instanceof Error ? e.message : String(e)}`); }
  });

  return program;
}

// 主流程仅"作为入口直跑"时执行（bin tsx 回退与 dist/cli.mjs 均以本文件
// 为入口）：以 argv[1] 与 import.meta.url 一致判主模块。不能用 VITEST env
// 守卫——npm-publish 测试 spawn 的 dist/cli.mjs 子进程会继承该 env，主流程
// 被误跳过（--version 空输出）。
const isCliEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (isCliEntry) {
  // context-bay 库内日志一律走 stderr（stdout 是用户可见输出）；数据仓相关命令的迁移 / 配置接线
  // 挂在各自的 preAction 上（见 createProgram），`--version` / `--help` 不触发
  wireContextBayLogger('stderr');
  const program = createProgram();
  program.parseAsync(process.argv).catch((err: Error) => {
    if (err instanceof InsightError) {
      console.error(`\n❌ ${err.message}`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
}
