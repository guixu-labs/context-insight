// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// context-bay（数据仓 lake 实现）在 insight 进程里的接线：
//   ① 日志：库内的日志经 setLogger 接出去。服务端（instrumentation）接进 insight 既有的 logger
//      （文件 + 上屏，设置页可调）；命令行接 stderr——CLI 的 stdout 是用户可见输出，不能被日志
//      污染（走库自带的 stderr JSON lines sink，debug 级缺省不输出）
//   ② 本机目录：CBAY_HOME 环境变量 > 缺省 ~/.context-bay（config.json / credentials/ bin /
//      mirrors 都在其下；insight、viewer、cbay 共用同一份）。insight 时代的 LAKE_CACHE_DIR /
//      LAKE_VIEWER_CACHE_DIR / CONTEXT_PROXY_DIR 不再影响 lake 文件位置
//   ③ 迁移（一次性）：标记文件 <CBAY_HOME>/.legacy-imported 不存在 → 从 insight 的旧数据目录
//      **复制**远端配置与推送凭据（不移动源文件），跑过（无论复制到没有）就写标记。之后用户在设置页
//      「恢复默认」删掉远端，重启或跑 ctxi auth 都不会把旧远端再导回来。源目录候选：
//      insight 数据目录（CONTEXT_INSIGHT_HOME，缺省 ~/.context-insight）→ dirname(CONTEXT_PROXY_DIR)
//      （切换前 lakeFilesRoot() 认的第二条锚定），逐个试到有文件为止
//   ④ legacyConfigDirs：git-lfs 私有件跨代复用的探测清单（context-bay 拼成 <home>/<dir>/bin/git-lfs，
//      版本 pin 相同就拷贝复用、不重新下载）——缺省 = insight 自己的数据目录（切换前 insight 把
//      私有件自举在那里）+ 品牌更名前的旧目录（BRAND_LEGACY_CONFIG_DIRS）。缺则补，已有值不覆盖
//   ③ ④ 各自包在 try/catch 里：失败只告警（带错误类别，不带 stack），setupContextBay() 绝不抛——
//   服务端 register() 与 CLI 命令照常继续。失败的迁移不写标记，下次启动重试（修好配置即迁）
// 服务端 instrumentation 调 setupContextBay()（幂等）；命令行只有 auth 在执行前调
// setupContextBay({ logger: 'stderr' })——`ctxi --version` / `--help` 之类不能有迁移 / 写配置 / 打日志
// 的副作用。纯注入日志、零副作用的 wireContextBayLogger 供测试 setup 用。
import fs from 'node:fs';
import path from 'node:path';
import { createLogger, setLogger, stderrLoggerSink } from 'context-bay';
import { cbayHome, importLegacyConfig, readConfigFile, setCbayHome, setConfigValue, type LegacyImportResult } from 'context-bay/lake';
import { BRAND_CONFIG_DIR_SUFFIX, BRAND_LEGACY_CONFIG_DIRS } from './branding';
import { insightDataHome } from './ingest/import-paths';
import { logLine } from './logger';

/** 库内日志的去向：insight logger（服务端）或 stderr（命令行） */
export type ContextBayLoggerMode = 'insight' | 'stderr';

/** context-bay 的 LoggerSink 与 insight logLine 同形（级别 / scope / 消息 / 字段） */
export function wireContextBayLogger(mode: ContextBayLoggerMode = 'insight'): void {
  setLogger(mode === 'insight' ? logLine : stderrLoggerSink);
}

/** legacyConfigDirs 的缺省清单（去重保序）：cannbot 变体里两项目录同名，合成一个 */
export function defaultLegacyConfigDirs(): string[] {
  return [...new Set([BRAND_CONFIG_DIR_SUFFIX, ...BRAND_LEGACY_CONFIG_DIRS])];
}

/** 迁移源候选：insight 数据目录 → dirname(CONTEXT_PROXY_DIR)（切换前 lakeFilesRoot() 的两条锚定），去重 */
export function legacyImportSources(): string[] {
  const proxy = process.env.CONTEXT_PROXY_DIR?.trim();
  return [...new Set([insightDataHome(), proxy ? path.dirname(proxy) : ''].filter(Boolean))];
}

/** 迁移一次性标记：跑过就写（内容 = 时间） */
export const LEGACY_IMPORTED_MARKER = '.legacy-imported';
export function legacyImportedMarkerPath(): string {
  return path.join(cbayHome(), LEGACY_IMPORTED_MARKER);
}

export interface ContextBaySetupOptions {
  logger?: ContextBayLoggerMode;
}

export interface ContextBaySetupFailure {
  step: 'migrate' | 'legacyConfigDirs';
  /** 错误类别：fs 的 code（EACCES / ENOENT…）、错误类名（UsageError / SyntaxError…） */
  category: string;
  message: string;
}

export interface ContextBaySetupResult {
  /** 当前生效的 CBAY_HOME（绝对路径） */
  home: string;
  /** 本次做了迁移时的结果；没做（标记已在）为 null */
  migrated: LegacyImportResult | null;
  /** ③ ④ 里被吞掉的失败（已告警）；空数组 = 全部成功 */
  failures: ContextBaySetupFailure[];
}

function errorCategory(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code) return code;
  return e instanceof Error ? e.name : typeof e;
}

export function setupContextBay(opts: ContextBaySetupOptions = {}): ContextBaySetupResult {
  // ① 日志先接好：下面自己的提示 / 告警行也走同一个 sink（服务端进 insight logger，命令行进 stderr）
  wireContextBayLogger(opts.logger ?? 'insight');
  const lakeLog = createLogger('lake');
  // ② 本机目录：显式环境变量优先；没设就交回库的缺省（~/.context-bay）
  const explicit = process.env.CBAY_HOME?.trim();
  setCbayHome(explicit ? explicit : null);
  const failures: ContextBaySetupFailure[] = [];
  const failed = (step: ContextBaySetupFailure['step'], e: unknown): void => {
    const message = e instanceof Error ? e.message : String(e);
    failures.push({ step, category: errorCategory(e), message });
    // 只告警（类别 + 消息，不带 stack）：接线失败不阻断启动，lake 路由按各自的 fail-fast 报错
    lakeLog.warn('context-bay 接线步骤失败（已跳过，不影响启动）', { step, category: errorCategory(e), message: message.slice(0, 300) });
  };

  // ③ 迁移（一次性）：先于 ④——④ 会创建只含 legacyConfigDirs 的 config.json
  let migrated: LegacyImportResult | null = null;
  const marker = legacyImportedMarkerPath();
  if (!fs.existsSync(marker)) {
    try {
      const sources = legacyImportSources();
      for (const from of sources) {
        const r = importLegacyConfig({ from });
        migrated = r;
        // 逐个试到有文件为止：这个源什么都没有就换下一个候选
        if (r.config !== 'missing' || r.auth !== 'missing') break;
      }
      const r = migrated!;
      lakeLog.info('context-bay 首次启动：从 insight 旧目录复制远端配置与凭据', {
        from: r.from, config: r.config, credentials: r.auth, warnings: r.warnings.length,
      });
      for (const w of r.warnings) lakeLog.warn('context-bay 迁移提示', { warning: w });
      // 跑过就写标记：之后设置页「恢复默认」删掉远端，也不会再把旧远端导回来
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
    } catch (e) {
      migrated = null;
      failed('migrate', e);
    }
  }

  // ④ legacyConfigDirs：缺则补，不覆盖已有值
  try {
    if (readConfigFile()?.legacyConfigDirs === undefined) {
      setConfigValue('legacyConfigDirs', defaultLegacyConfigDirs());
    }
  } catch (e) {
    failed('legacyConfigDirs', e);
  }
  return { home: cbayHome(), migrated, failures };
}
