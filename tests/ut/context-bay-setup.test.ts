// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// context-bay 在 insight 进程里的接线（src/lib/context-bay-setup.ts，服务端 instrumentation 启动时
// 调一次；命令行 ctxi auth 执行前调一次）：CBAY_HOME、迁移一次性（标记文件；设置页「恢复默认」后
// 不会再把旧远端导回来）、legacyConfigDirs（缺则补、不覆盖用户值；缺省含 insight 自己的数据目录——
// 切换前自举的 git-lfs 私有件在那里，要能复用不重新下载）、绝不抛（config.json 损坏 / 目录不可写
// 只告警）、日志去向（服务端进 insight logger / 命令行走 stderr）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createLogger } from 'context-bay';
import { setCbayHome, cbayHome, cbayHomeRedirected, serverConfigPath, authFilePath, getConfig, readServerLakeConfig, ensureLfsBinaryAvailable, privateLfsBinDir } from 'context-bay/lake';
import { BRAND_CONFIG_DIR_SUFFIX, BRAND_LEGACY_CONFIG_DIRS } from '../../src/lib/branding';
import { resetLoggerForTest } from '../../src/lib/logger';
import { defaultLegacyConfigDirs, legacyImportSources, legacyImportedMarkerPath, setupContextBay, wireContextBayLogger } from '../../src/lib/context-bay-setup';

const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['HOME', 'CBAY_HOME', 'CONTEXT_INSIGHT_HOME', 'CONTEXT_PROXY_DIR', 'CONTEXT_LOG', 'CONTEXT_LOG_DIR', 'CONTEXT_LOG_FILE', 'CONTEXT_LOG_STDOUT'] as const;
let tmp = '';
let bayHome = '';
let legacyHome = '';

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbay-setup-'));
  bayHome = path.join(tmp, 'context-bay');
  legacyHome = path.join(tmp, 'legacy-insight');
  fs.mkdirSync(legacyHome);
  process.env.HOME = tmp;
  process.env.CBAY_HOME = bayHome;
  process.env.CONTEXT_INSIGHT_HOME = legacyHome;
  process.env.CONTEXT_LOG = '1';
  process.env.CONTEXT_LOG_FILE = '1';
  process.env.CONTEXT_LOG_STDOUT = '0';
  process.env.CONTEXT_LOG_DIR = path.join(tmp, 'logs');
  resetLoggerForTest();
});

afterEach(() => {
  setCbayHome(null);
  wireContextBayLogger('insight');
  resetLoggerForTest();
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** insight 旧目录（切换前的落盘形态）：lake-config.json + lake-auth.json */
function seedLegacyHome(dir: string = legacyHome, cfg: Record<string, unknown> = { address: '/tmp/legacy-lake.git', branch: 'main', directory: 'ops', lfs: true }): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lake-config.json'), `${JSON.stringify(cfg, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'lake-auth.json'), `${JSON.stringify({ 'https://example.com/lake.git': { username: 'zhang3', password: 'tok-123' } }, null, 2)}\n`);
}

describe('setupContextBay：本机目录 / legacyConfigDirs', () => {
  it('CBAY_HOME 取环境变量；没有旧配置时只补 legacyConfigDirs', () => {
    const r = setupContextBay();
    expect(r.home).toBe(bayHome);
    expect(cbayHome()).toBe(bayHome);
    expect(r.failures).toEqual([]);
    // 旧目录在但没有配置文件：迁移跑了、各项 missing（no-op），照样写一次性标记
    expect(r.migrated).toMatchObject({ config: 'missing', auth: 'missing' });
    expect(fs.existsSync(legacyImportedMarkerPath())).toBe(true);
    expect(getConfig()).toEqual({ legacyConfigDirs: ['.context-insight', '.cannbot-insight'] });
    // 只有 legacyConfigDirs、没有 address：远端仍视为「未配置」（设置页回显 configured:false）
    expect(readServerLakeConfig()).toBeNull();
    expect(JSON.parse(fs.readFileSync(serverConfigPath(), 'utf8'))).toEqual({ legacyConfigDirs: ['.context-insight', '.cannbot-insight'] });
  });

  it('legacyConfigDirs 缺省 = insight 自己的数据目录 + 品牌更名前的旧目录（去重保序）', () => {
    expect(BRAND_CONFIG_DIR_SUFFIX).toBe('.context-insight');
    expect(BRAND_LEGACY_CONFIG_DIRS).toEqual(['.cannbot-insight']);
    expect(defaultLegacyConfigDirs()).toEqual(['.context-insight', '.cannbot-insight']);
  });
});

describe('迁移（一次性，标记文件 <CBAY_HOME>/.legacy-imported）', () => {
  it('标记不存在 → 从 insight 数据目录复制远端配置与凭据（复制不移动），然后写标记', () => {
    seedLegacyHome();
    const r = setupContextBay();
    expect(r.failures).toEqual([]);
    expect(r.migrated).toMatchObject({ from: legacyHome, config: 'copied', auth: 'copied', warnings: [] });
    expect(JSON.parse(fs.readFileSync(serverConfigPath(), 'utf8'))).toEqual({
      address: '/tmp/legacy-lake.git', branch: 'main', directory: 'ops', lfs: true,
      legacyConfigDirs: ['.context-insight', '.cannbot-insight'],
    });
    // 凭据落 <CBAY_HOME>/credentials/lake-auth.json，内容同源，0600
    expect(fs.statSync(authFilePath()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(authFilePath(), 'utf8'))).toEqual(JSON.parse(fs.readFileSync(path.join(legacyHome, 'lake-auth.json'), 'utf8')));
    // 源文件原地不动
    expect(fs.existsSync(path.join(legacyHome, 'lake-config.json'))).toBe(true);
    expect(fs.existsSync(path.join(legacyHome, 'lake-auth.json'))).toBe(true);
    expect(fs.statSync(legacyImportedMarkerPath()).mode & 0o777).toBe(0o600);
  });

  it('一次性：迁移后设置页「恢复默认」（DELETE）→ 再启动 / 再跑 ctxi auth 都不会把旧远端导回来', async () => {
    seedLegacyHome();
    setupContextBay();
    expect(readServerLakeConfig()?.address).toBe('/tmp/legacy-lake.git');
    // 设置页「恢复默认」= 路由 DELETE（只清远端键，legacyConfigDirs 留在文件里）
    const route = await import('../../src/app/api/settings/lake-config/route');
    expect((await route.DELETE()).status).toBe(200);
    expect(readServerLakeConfig()).toBeNull();
    // 重启 / ctxi auth：标记在 → 不再迁移，config.json 里没有旧远端
    const again = setupContextBay();
    expect(again.migrated).toBeNull();
    expect(again.failures).toEqual([]);
    expect(readServerLakeConfig()).toBeNull();
    expect(getConfig().address).toBeUndefined();
    expect(getConfig().legacyConfigDirs).toEqual(['.context-insight', '.cannbot-insight']);
    // 手动删掉整个 config.json 也一样（标记在）
    fs.rmSync(serverConfigPath(), { force: true });
    const third = setupContextBay();
    expect(third.migrated).toBeNull();
    expect(readServerLakeConfig()).toBeNull();
    expect(getConfig().address).toBeUndefined();
  });

  it('幂等：第二次启动不再迁移；用户设过的 legacyConfigDirs 不被覆盖', () => {
    seedLegacyHome();
    setupContextBay();
    const again = setupContextBay();
    expect(again.migrated).toBeNull();
    expect(getConfig().legacyConfigDirs).toEqual(['.context-insight', '.cannbot-insight']);
    // 用户（或别的嵌入方）改过清单：启动只补缺，不覆盖
    fs.writeFileSync(serverConfigPath(), `${JSON.stringify({ ...getConfig(), legacyConfigDirs: ['.custom-dir'] }, null, 2)}\n`);
    setupContextBay();
    expect(getConfig().legacyConfigDirs).toEqual(['.custom-dir']);
  });

  it('config.json 已存在但没有标记（别的嵌入方先配过）：迁移仍跑一次——只补缺不覆盖，现值保留', () => {
    seedLegacyHome();
    fs.mkdirSync(bayHome, { recursive: true });
    fs.writeFileSync(serverConfigPath(), `${JSON.stringify({ address: '/tmp/newer-lake.git' }, null, 2)}\n`);
    const r = setupContextBay();
    expect(r.failures).toEqual([]);
    // address 不同 → 保留现值并警告；源里有而目标没有的 branch / directory / lfs → 补上（库语义 merged）
    expect(r.migrated).toMatchObject({ config: 'merged', auth: 'copied' });
    expect(r.migrated!.warnings.some(w => w.includes('address'))).toBe(true);
    expect(getConfig()).toEqual({ address: '/tmp/newer-lake.git', branch: 'main', directory: 'ops', lfs: true, legacyConfigDirs: ['.context-insight', '.cannbot-insight'] });
  });

  it('迁移源候选：insight 数据目录 → dirname(CONTEXT_PROXY_DIR)（切换前 lakeFilesRoot() 的两条锚定），逐个试到有文件为止', () => {
    const proxyRoot = path.join(tmp, 'proxy-root');
    seedLegacyHome(proxyRoot, { address: '/tmp/proxy-lake.git' });
    process.env.CONTEXT_PROXY_DIR = path.join(proxyRoot, 'proxy');
    expect(legacyImportSources()).toEqual([legacyHome, proxyRoot]);
    const r = setupContextBay();
    expect(r.failures).toEqual([]);
    expect(r.migrated).toMatchObject({ from: proxyRoot, config: 'copied' });
    expect(getConfig().address).toBe('/tmp/proxy-lake.git');
    // 数据目录里也有时以数据目录为先
    fs.rmSync(bayHome, { recursive: true, force: true });
    seedLegacyHome(legacyHome, { address: '/tmp/data-home-lake.git' });
    const r2 = setupContextBay();
    expect(r2.migrated).toMatchObject({ from: legacyHome, config: 'copied' });
    expect(getConfig().address).toBe('/tmp/data-home-lake.git');
    // 两个候选指向同一目录时只列一个
    process.env.CONTEXT_PROXY_DIR = path.join(legacyHome, 'proxy');
    expect(legacyImportSources()).toEqual([legacyHome]);
  });

  it('旧目录不存在：迁移各项 missing + 警告，不抛错，仍补 legacyConfigDirs', () => {
    fs.rmSync(legacyHome, { recursive: true, force: true });
    const r = setupContextBay();
    expect(r.failures).toEqual([]);
    expect(r.migrated).toMatchObject({ config: 'missing', auth: 'missing' });
    expect(r.migrated!.warnings.length).toBeGreaterThan(0);
    expect(getConfig().legacyConfigDirs).toEqual(['.context-insight', '.cannbot-insight']);
  });
});

describe('setupContextBay 绝不抛：接线步骤失败只告警（带错误类别）、不挡启动', () => {
  it('config.json 是非法 JSON：迁移与 legacyConfigDirs 两步都记失败，返回正常，不抛', () => {
    seedLegacyHome();
    fs.mkdirSync(bayHome, { recursive: true });
    fs.writeFileSync(serverConfigPath(), '{ this is not json');
    const r = setupContextBay();
    expect(r.home).toBe(bayHome);
    expect(r.migrated).toBeNull();
    expect(r.failures.map(f => f.step)).toEqual(['migrate', 'legacyConfigDirs']);
    for (const f of r.failures) {
      expect(f.category).toBeTruthy();
      expect(f.message).toMatch(/JSON/);
    }
    // 失败的迁移不写标记：修好配置后下次启动再试
    expect(fs.existsSync(legacyImportedMarkerPath())).toBe(false);
  });

  it('config.json 是数组：同样两步失败、不抛', () => {
    seedLegacyHome();
    fs.mkdirSync(bayHome, { recursive: true });
    fs.writeFileSync(serverConfigPath(), '[1, 2]');
    const r = setupContextBay();
    expect(r.failures.map(f => f.step)).toEqual(['migrate', 'legacyConfigDirs']);
    expect(r.failures.every(f => f.message.includes('JSON'))).toBe(true);
  });

  it('CBAY_HOME 不可写（chmod 555）：迁移 / 补键 / 写标记全部 EACCES，只告警不抛；权限恢复后下次启动正常迁', () => {
    seedLegacyHome();
    fs.mkdirSync(bayHome, { recursive: true });
    fs.chmodSync(bayHome, 0o555);
    try {
      const r = setupContextBay();
      expect(r.failures.length).toBeGreaterThan(0);
      expect(r.failures.every(f => f.category === 'EACCES')).toBe(true);
      expect(r.failures.map(f => f.step)).toEqual(['migrate', 'legacyConfigDirs']);
      expect(fs.existsSync(path.join(bayHome, 'config.json'))).toBe(false);
    } finally {
      fs.chmodSync(bayHome, 0o755);
    }
    const ok = setupContextBay();
    expect(ok.failures).toEqual([]);
    expect(ok.migrated).toMatchObject({ config: 'copied', auth: 'copied' });
    expect(readServerLakeConfig()?.address).toBe('/tmp/legacy-lake.git');
  });

  it('告警只带类别与消息、不带 stack，且经当前 sink（insight 模式进日志文件，不进 stdout）', () => {
    seedLegacyHome();
    fs.mkdirSync(bayHome, { recursive: true });
    fs.writeFileSync(serverConfigPath(), 'not json at all');
    const out: string[] = [];
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out.push(String(c)); return true; });
    try {
      const r = setupContextBay();
      expect(r.failures.length).toBe(2);
    } finally {
      outSpy.mockRestore();
    }
    expect(out.join('')).toBe('');
    const file = path.join(process.env.CONTEXT_LOG_DIR!, fs.readdirSync(process.env.CONTEXT_LOG_DIR!).find(f => f.startsWith('insight-'))!);
    const warns = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.includes('[WARN][lake]:context-bay 接线步骤失败'));
    expect(warns.length).toBe(2);
    for (const w of warns) {
      expect(w).toMatch(/step=(migrate|legacyConfigDirs) category=\w+ message=/);
      expect(w).not.toMatch(/at .*\(.*:\d+:\d+\)/); // 没有 stack 行
    }
  });
});

describe('git-lfs 私有件复用：候选目录含 ~/.context-insight/bin（切换前 insight 自举的位置）', () => {
  /** 在 <HOME>/<dir>/bin/ 放一个报 3.8.0 的假 git-lfs（与库 pin 的版本相同） */
  function seedFakeGitLfs(dir: string): string {
    const bin = path.join(tmp, dir, 'bin', 'git-lfs');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '#!/bin/sh\necho "git-lfs/3.8.0 fake-for-reuse"\n', { mode: 0o755 });
    return bin;
  }

  it.each(['.context-insight', '.cannbot-insight'])('%s/bin/git-lfs 版本匹配 → 直接拷贝复用，不下载', async (dir) => {
    // 真实家目录形态：CBAY_HOME 不重定向（缺省 <HOME>/.context-bay），库才会探测旧代产物
    delete process.env.CBAY_HOME;
    setCbayHome(null);
    expect(cbayHome()).toBe(path.join(tmp, '.context-bay'));
    expect(cbayHomeRedirected()).toBe(false);
    seedLegacyHome();
    setupContextBay();
    seedFakeGitLfs(dir);
    const fetchImpl = vi.fn(() => { throw new Error('must not download'); });
    await ensureLfsBinaryAvailable({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(fetchImpl).not.toHaveBeenCalled();
    const installed = path.join(privateLfsBinDir(), 'git-lfs');
    expect(installed).toBe(path.join(tmp, '.context-bay', 'bin', 'git-lfs'));
    expect(execSync(`"${installed}" version`).toString()).toContain('git-lfs/3.8.0');
    // 源件原地不动（拷贝不是移动）
    expect(fs.existsSync(path.join(tmp, dir, 'bin', 'git-lfs'))).toBe(true);
  });
});

describe('wireContextBayLogger：context-bay 库内日志的去向', () => {
  it('服务端（insight）：库内 createLogger 的输出落进 insight 的日志文件（[ts][LEVEL][scope]:msg k=v）', () => {
    wireContextBayLogger('insight');
    createLogger('lake:probe').info('context-bay log via insight logger', { sid: 's1', n: 3 });
    const dir = process.env.CONTEXT_LOG_DIR!;
    const file = fs.readdirSync(dir).find(f => f.startsWith('insight-'))!;
    const line = fs.readFileSync(path.join(dir, file), 'utf8').trim();
    expect(line).toMatch(/^\[[^\]]+\]\[INFO\]\[lake:probe\]:context-bay log via insight logger sid=s1 n=3$/);
  });

  it('命令行（stderr）：库内日志与 setupContextBay 自己的提示行只进 stderr（JSON lines），不进 insight 日志文件、不进 stdout', () => {
    const errChunks: string[] = [];
    const outChunks: string[] = [];
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { errChunks.push(String(chunk)); return true; });
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { outChunks.push(String(chunk)); return true; });
    try {
      wireContextBayLogger('stderr');
      createLogger('lake:probe').info('via stderr', { sid: 's1' });
      seedLegacyHome();
      const r = setupContextBay({ logger: 'stderr' });
      expect(r.migrated).toMatchObject({ config: 'copied', auth: 'copied' });
    } finally {
      errSpy.mockRestore();
      outSpy.mockRestore();
    }
    const stderr = errChunks.join('');
    // 每行一个 JSON（库的 stderr sink 形态），ts 之外的字段如下
    const records = stderr.split('\n').filter(Boolean).map(l => { const rec = JSON.parse(l) as Record<string, unknown>; delete rec.ts; return rec; });
    expect(records).toEqual([
      { level: 'info', scope: 'lake:probe', msg: 'via stderr', fields: { sid: 's1' } },
      expect.objectContaining({ level: 'info', scope: 'lake', msg: 'context-bay 首次启动：从 insight 旧目录复制远端配置与凭据', fields: expect.objectContaining({ config: 'copied', credentials: 'copied' }) }),
    ]);
    expect(stderr).not.toContain('tok-123');
    expect(outChunks.join('')).toBe('');
    // insight 的日志文件里没有这些行（命令行模式不双写）
    expect(fs.existsSync(process.env.CONTEXT_LOG_DIR!)).toBe(false);
  });
});
