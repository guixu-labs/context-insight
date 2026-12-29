// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 命令行的数据仓接线（src/cli/index.ts：只有 ctxi auth 的 preAction 钩子调 setupContextBay({ logger:
// 'stderr' })——它直接读写服务端配置与凭据文件；upload / import / import-bundle / runs 走 HTTP 到运行中
// 的服务端，不挂）——实跑构建出的 dist/cli.mjs，临时 HOME：
//   ① ctxi auth --status：服务端还没首启时就能看到迁移后的配置与凭据——<HOME>/.context-bay/config.json
//      存在且含旧远端地址与 legacyConfigDirs，credentials/lake-auth.json 已复制；stdout 只有命令自己的
//      输出（无日志行），迁移提示在 stderr
//   ② --version / --help / auth --help / runs / import-bundle：不触发迁移、不写任何文件、stdout 干净
//   ③ 接线绝不挡命令：config.json 损坏 / CBAY_HOME 不可写 → auth --status 照常退出 0，告警在 stderr
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../../src/lib/version';
import { BRAND_CONFIG_DIR_SUFFIX } from '../../src/lib/branding';

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(PKG_DIR, 'dist', 'cli.mjs');
const LEGACY_ADDRESS = '/tmp/cli-lake-setup/legacy-lake.git';
const LEGACY_REMOTE = 'https://example.com/lake.git';

const homes: string[] = [];
function freshHome(): { home: string; legacy: string; bay: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxi-cbay-home-'));
  homes.push(home);
  // insight 切换前的落盘形态：数据目录下 lake-config.json + lake-auth.json（凭据文件形状同 e2e 夹具）
  const legacy = path.join(home, BRAND_CONFIG_DIR_SUFFIX);
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'lake-config.json'), `${JSON.stringify({ address: LEGACY_ADDRESS, branch: 'main', lfs: true }, null, 2)}\n`);
  fs.writeFileSync(path.join(legacy, 'lake-auth.json'), `${JSON.stringify({ remotes: { [LEGACY_REMOTE]: { username: 'zhang3', token: 'tok-cli-1' } } }, null, 2)}\n`);
  return { home, legacy, bay: path.join(home, '.context-bay') };
}

/** 实跑 CLI：临时 HOME，CBAY_HOME 不设（走缺省 <HOME>/.context-bay），不继承外层日志开关 */
function run(home: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['CBAY_HOME', 'CONTEXT_LOG', 'CONTEXT_LOG_DIR', 'CONTEXT_LOG_FILE', 'CONTEXT_LOG_STDOUT', 'CONTEXT_LOG_LEVEL', 'CBAY_LOG_LEVEL', 'CONTEXT_PROXY_DIR']) delete env[k];
  Object.assign(env, { HOME: home, CONTEXT_INSIGHT_HOME: path.join(home, BRAND_CONFIG_DIR_SUFFIX) });
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: home, env, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** 日志行的两种形态：insight logger 的 [ts][LEVEL][scope]:msg 与库的 stderr JSON lines */
const logLines = (out: string): string[] => out.split('\n').filter(l => /^\[\d{4}-\d{2}-\d{2}T/.test(l) || /^\{"ts":/.test(l));
const stderrRecords = (err: string): Array<{ level: string; scope: string; msg: string; fields?: Record<string, unknown> }> =>
  err.split('\n').filter(Boolean).map(l => JSON.parse(l) as { level: string; scope: string; msg: string; fields?: Record<string, unknown> });

beforeAll(() => {
  // 被测对象是发布形态的打包件（bin 启动器跑的就是它）；缺了就现构建（esbuild，秒级）
  if (!fs.existsSync(CLI)) {
    const r = spawnSync(process.execPath, [path.join(PKG_DIR, 'scripts', 'build-cli.mjs')], { cwd: PKG_DIR, encoding: 'utf8', timeout: 120_000 });
    expect(r.status, r.stderr).toBe(0);
  }
}, 180_000);

afterAll(() => {
  for (const h of homes) { try { fs.chmodSync(path.join(h, '.context-bay'), 0o755); } catch { /* 不存在 */ } fs.rmSync(h, { recursive: true, force: true }); }
});

describe('ctxi auth 接线 context-bay（迁移一次性 + stderr 日志）', () => {
  it('auth --status：服务端未首启也能看到迁移后的配置与凭据；stdout 只有命令输出，提示在 stderr', () => {
    const { home, legacy, bay } = freshHome();
    const r = run(home, ['auth', '--status']);
    expect(r.status, r.stderr).toBe(0);
    // 迁移落在缺省 CBAY_HOME（<HOME>/.context-bay），源文件原地不动，一次性标记已写
    const cfg = JSON.parse(fs.readFileSync(path.join(bay, 'config.json'), 'utf8'));
    expect(cfg).toEqual({ address: LEGACY_ADDRESS, branch: 'main', lfs: true, legacyConfigDirs: ['.context-insight', '.cannbot-insight'] });
    expect(JSON.parse(fs.readFileSync(path.join(bay, 'credentials', 'lake-auth.json'), 'utf8'))).toEqual(JSON.parse(fs.readFileSync(path.join(legacy, 'lake-auth.json'), 'utf8')));
    expect(fs.existsSync(path.join(bay, '.legacy-imported'))).toBe(true);
    expect(fs.existsSync(path.join(legacy, 'lake-config.json'))).toBe(true);
    // stdout：只有命令自己的输出（凭据文件路径 + 已迁移的远端），没有任何日志行
    expect(logLines(r.stdout)).toEqual([]);
    expect(r.stdout).toContain(`凭据文件 : ${path.join(bay, 'credentials', 'lake-auth.json')}`);
    expect(r.stdout).toContain(LEGACY_REMOTE);
    expect(r.stdout).toContain('zhang3');
    expect(r.stdout).not.toContain('tok-cli-1');
    // 迁移提示走 stderr（库的 JSON lines），不进 stdout
    expect(stderrRecords(r.stderr)).toEqual([
      expect.objectContaining({ level: 'info', scope: 'lake', msg: 'context-bay 首次启动：从 insight 旧目录复制远端配置与凭据', fields: expect.objectContaining({ config: 'copied', credentials: 'copied' }) }),
    ]);
    expect(r.stderr).not.toContain('tok-cli-1');
  });

  it('auth --status 再跑一次：幂等，不再迁移、不再打提示', () => {
    const { home, bay } = freshHome();
    expect(run(home, ['auth', '--status']).status).toBe(0);
    const again = run(home, ['auth', '--status']);
    expect(again.status).toBe(0);
    expect(again.stderr).toBe('');
    expect(JSON.parse(fs.readFileSync(path.join(bay, 'config.json'), 'utf8')).legacyConfigDirs).toEqual(['.context-insight', '.cannbot-insight']);
  });
});

describe('只有 auth 触发接线：其他命令与帮助不迁移、不写文件', () => {
  it('--version：只有版本行；不触发迁移、不写任何文件', () => {
    const { home, bay } = freshHome();
    const r = run(home, ['--version']);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(`Context-Insight v${VERSION}`);
    expect(r.stderr).toBe('');
    expect(fs.existsSync(bay)).toBe(false);
  });

  it('--help 与 auth --help：帮助即退出，不触发迁移、不写任何文件', () => {
    for (const args of [['--help'], ['auth', '--help']]) {
      const { home, bay } = freshHome();
      const r = run(home, args);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/Usage:/);
      expect(logLines(r.stdout)).toEqual([]);
      expect(fs.existsSync(bay)).toBe(false);
    }
  });

  it('runs / import-bundle（走 HTTP 或本地校验，不挂接线）：命令本身可以失败，但不迁移、不写任何文件', () => {
    for (const args of [['--server', 'http://127.0.0.1:1', 'runs'], ['import-bundle', path.join(os.tmpdir(), 'no-such-bundle-dir')]]) {
      const { home, bay } = freshHome();
      const r = run(home, args);
      expect(r.status).not.toBe(0);
      expect(fs.existsSync(bay)).toBe(false);
      expect(logLines(r.stdout)).toEqual([]);
    }
  });
});

describe('接线绝不挡命令：setupContextBay 失败只告警', () => {
  it('config.json 是非法 JSON：auth --status 退出 0，stdout 是命令输出，stderr 是带类别的告警', () => {
    const { home, bay } = freshHome();
    fs.mkdirSync(bay, { recursive: true });
    fs.writeFileSync(path.join(bay, 'config.json'), '{ this is not json');
    const r = run(home, ['auth', '--status']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('凭据文件 :');
    expect(logLines(r.stdout)).toEqual([]);
    const warns = stderrRecords(r.stderr).filter(x => x.msg === 'context-bay 接线步骤失败（已跳过，不影响启动）');
    expect(warns.map(w => w.fields?.step)).toEqual(['migrate', 'legacyConfigDirs']);
    for (const w of warns) expect(String(w.fields?.category)).toBeTruthy();
    // 失败的迁移不写标记；用户手改坏的那份文件原样留着
    expect(fs.existsSync(path.join(bay, '.legacy-imported'))).toBe(false);
    expect(fs.readFileSync(path.join(bay, 'config.json'), 'utf8')).toBe('{ this is not json');
  });

  it('CBAY_HOME 不可写（chmod 555）：auth --status 退出 0，告警 EACCES；权限恢复后下一次正常迁', () => {
    const { home, bay } = freshHome();
    fs.mkdirSync(bay, { recursive: true });
    fs.chmodSync(bay, 0o555);
    let r: ReturnType<typeof run>;
    try {
      r = run(home, ['auth', '--status']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('凭据文件 :');
      expect(logLines(r.stdout)).toEqual([]);
      const warns = stderrRecords(r.stderr).filter(x => x.msg === 'context-bay 接线步骤失败（已跳过，不影响启动）');
      expect(warns.length).toBeGreaterThan(0);
      expect(warns.every(w => w.fields?.category === 'EACCES')).toBe(true);
      expect(fs.existsSync(path.join(bay, 'config.json'))).toBe(false);
    } finally {
      fs.chmodSync(bay, 0o755);
    }
    const ok = run(home, ['auth', '--status']);
    expect(ok.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(bay, 'config.json'), 'utf8')).address).toBe(LEGACY_ADDRESS);
  });
});
