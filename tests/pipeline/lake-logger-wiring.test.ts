// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// context-bay 库内日志进 insight logger 的运行时接线（审查发现的 Turbopack 双模块实例）：
// instrumentation 里 setLogger(logLine) 只对它那份模块副本生效；context-bay 被 Turbopack 内联进
// instrumentation 与各路由的不同 chunk 图时各拿一份副本，路由里的库日志走库默认的 stderr sink、
// 不进 insight 的日志文件（设置页的级别 / 开关也随之失效）。next.config.ts 的
// serverExternalPackages 让 Node 从 node_modules 加载它——模块缓存保证全进程同一实例。
//   ① 守卫：serverExternalPackages 含 context-bay（始终跑）
//   ② 实跑 next start：触发一次库内必打 info 日志的动作，断言日志文件里有 scope=lake 的库行、
//      stderr 没有回落成库 JSON 行（需要生产构建 .next；没有就 skip 并说明，不假绿）
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// 生产构建产物：next start 要有它才起得来。vitest 的门禁不构建 .next（e2e 走的是 .next-e2e）——
// 没有构建时整组 skip 并说明，不假绿；手跑证据见 A4 报告
const HAS_BUILD = fs.existsSync(path.join(PKG_DIR, '.next', 'BUILD_ID'));
const PORT_FREE = (): Promise<number> => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  s.on('error', reject);
});

describe('next.config.ts：context-bay 是服务端 external 包', () => {
  it('serverExternalPackages 含 context-bay（防回退成内联——双模块实例会让路由里的库日志丢失）', () => {
    const src = fs.readFileSync(path.join(PKG_DIR, 'next.config.ts'), 'utf8');
    const m = /serverExternalPackages:\s*\[([^\]]*)\]/.exec(src);
    expect(m, 'next.config.ts 里找不到 serverExternalPackages').toBeTruthy();
    const list = (m![1].match(/["']([^"']+)["']/g) ?? []).map(s => s.replace(/["']/g, ''));
    expect(list).toContain('context-bay');
    expect(list).toContain('7zip-bin');
  });
});

describe.skipIf(!HAS_BUILD)('next start 下 context-bay 库内日志落进 insight 日志文件（需先 npm run build）', () => {
  let tmp = '';
  let server: ChildProcess | null = null;
  let stdout = '';
  let stderr = '';

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lake-logger-wiring-'));
    const bare = path.join(tmp, 'remote.git');
    execSync(`git init --bare -q -b main "${bare}"`, { stdio: 'pipe' });
    execSync(`git -C "${bare}" config uploadpack.allowFilter true`, { stdio: 'pipe' });
    execSync(`git -C "${bare}" config uploadpack.allowAnySHA1InWant true`, { stdio: 'pipe' });
    const bayHome = path.join(tmp, 'cbay');
    fs.mkdirSync(bayHome, { recursive: true });
    fs.writeFileSync(path.join(bayHome, 'config.json'), `${JSON.stringify({ address: bare, branch: 'main', lfs: false })}\n`);
    const logs = path.join(tmp, 'logs');
    const port = await PORT_FREE();
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ['INSIGHT_DIST_DIR', 'CBAY_HOME', 'CONTEXT_LOG', 'CONTEXT_LOG_DIR', 'CONTEXT_LOG_FILE', 'CONTEXT_LOG_STDOUT', 'CONTEXT_LOG_LEVEL', 'CBAY_LOG_LEVEL']) delete env[k];
    Object.assign(env, {
      CBAY_HOME: bayHome,
      CONTEXT_INSIGHT_HOME: path.join(tmp, 'home'),
      CONTEXT_LOG: '1', CONTEXT_LOG_FILE: '1', CONTEXT_LOG_STDOUT: '0', CONTEXT_LOG_DIR: logs,
    });
    server = spawn(process.execPath, [path.join(PKG_DIR, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-H', '127.0.0.1', '-p', String(port)], {
      cwd: PKG_DIR, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout!.on('data', (d: Buffer) => { stdout += d.toString(); });
    server.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });
    // 等就绪：next start 在 stdout 打 "✓ Ready"；之后再给路由一点装载时间
    const deadline = Date.now() + 30_000;
    while (!/Ready in/.test(stdout)) {
      if (Date.now() > deadline) throw new Error(`next start 30s 未就绪\n${stdout}\n${stderr}`);
      if (server.exitCode !== null) throw new Error(`next start 提前退出 code=${server.exitCode}\n${stdout}\n${stderr}`);
      await new Promise(r => setTimeout(r, 200));
    }
    // 触发库内必打 info 日志的路径：materializeSession 第一行就打 materialize start——
    // 导入一个不存在的 sid 即可（随后定位失败返回错误，不写库）
    const res = await fetch(`http://127.0.0.1:${port}/api/ingest/lake`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'import', sid: 'wire-missing' }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    // 日志行由库同步写出；轮询文件以防进程调度
    const fileDeadline = Date.now() + 10_000;
    while (!lakeLines().some(l => l.includes('materialize start'))) {
      if (Date.now() > fileDeadline) break;
      await new Promise(r => setTimeout(r, 100));
    }
  }, 60_000);

  afterAll(async () => {
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await new Promise<void>((resolve) => { server!.once('exit', () => resolve()); setTimeout(() => { try { server!.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 5_000); });
    }
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  function lakeLines(): string[] {
    const dir = path.join(tmp, 'logs');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => f.startsWith('insight-')).flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n'))
      .filter(l => /\]\[lake\]:/.test(l));
  }

  it('日志文件里有 scope=lake 的库行（materialize start），不是只有 instrumentation 自己的 boot 行', () => {
    const lines = lakeLines();
    expect(lines.some(l => l.includes('boot context-bay'))).toBe(true);
    expect(lines.some(l => /\]\[lake\]:materialize start sid=wire-missing/.test(l))).toBe(true);
  });

  it('库日志没有回落到库默认的 stderr JSON sink', () => {
    expect(stderr.includes('"scope":"lake"')).toBe(false);
    expect(stdout.includes('"scope":"lake"')).toBe(false);
  });
});
