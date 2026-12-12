// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 工具调用成败解析：文件 → 适配器 → 落库 → 汇总 → 导出再导入，全流程。
// 样例在 tests/data/tool-outcome/cases.json，覆盖来源给出的失败、固定用语、退出码、
// 疑似失败、没有结果、正文已清空和正常这几种情况。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { importSession } from '@/lib/ingest/data-service';
import { exportSessionToClaudeJsonl } from '@/lib/lake/export';
import { TOOL_CALL_ERROR_QUERY_OR, toolCallErrorKind, toolCallOutcomeView } from '@/lib/tool-call-errors';
import { resolveToolOutcome } from '@/lib/ingest/tool-outcome/resolve';
import { blameOfErrorType } from '@/lib/ingest/tool-outcome/types';
import { collectScopeTurns } from '@/lib/observe/collectors/turns';
import { collectScopeToolStats } from '@/lib/observe/collectors/tool-stats';
import type { ObserveScope } from '@/lib/observe/scope';

interface Case {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  result?: string;
  isError?: boolean;
  expect: { state: string; errorType: string | null; kind: string | null; view: string };
}

const CASES: Case[] = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/tool-outcome/cases.json'), 'utf8'));
const prisma = new PrismaClient();
const SID = 'tool-outcome-session';
const SID_REIMPORT = 'tool-outcome-session-reimport';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-outcome-'));
const sessionFile = path.join(tmpDir, `${SID}.jsonl`);
const exportDir = path.join(tmpDir, 'export');
const T = (m: number) => new Date(Date.UTC(2026, 11, 1, 8, m)).toISOString();

function buildSessionLines(cases: Case[]): string[] {
  return [
    JSON.stringify({ type: 'user', timestamp: T(0), message: { role: 'user', content: [{ type: 'text', text: '把这些都做一遍' }] } }),
    JSON.stringify({
      type: 'assistant', timestamp: T(1),
      message: {
        id: 'msg_tool_outcome', role: 'assistant', model: 'claude-sonnet-4-5',
        content: cases.map(c => ({ type: 'tool_use', id: c.id, name: c.tool, input: c.input })),
        usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 },
      },
    }),
    JSON.stringify({
      type: 'user', timestamp: T(2),
      message: {
        role: 'user',
        content: cases.map(c => ({ type: 'tool_result', tool_use_id: c.id, content: c.result ?? '', ...(c.isError ? { is_error: true } : {}) })),
      },
    }),
    JSON.stringify({
      type: 'assistant', timestamp: T(3),
      message: {
        id: 'msg_tool_outcome_end', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: '做完了' }],
        usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 },
      },
    }),
  ];
}

const scopeOf = async (taskId: string): Promise<ObserveScope> => {
  const s = await prisma.session.findFirst({ where: { taskId } });
  expect(s).toBeTruthy();
  return { kind: 'session', members: [{ rowId: s!.id, taskId, framework: s!.framework, label: null, structure: null }] };
};

const storedRows = async (taskId: string) => {
  const s = await prisma.session.findFirst({ where: { taskId } });
  const rows = await prisma.toolCall.findMany({ where: { turn: { sessionId: s!.id } } });
  return new Map(rows.map(r => [r.toolCallId, r]));
};

beforeAll(async () => {
  fs.writeFileSync(sessionFile, `${buildSessionLines(CASES).join('\n')}\n`);
  await prisma.session.deleteMany({ where: { taskId: { in: [SID, SID_REIMPORT] } } });
  await importSession(sessionFile, SID, prisma, sessionFile, 'claude-jsonl');
});

afterAll(async () => {
  await prisma.session.deleteMany({ where: { taskId: { in: [SID, SID_REIMPORT] } } });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  await prisma.$disconnect();
});

describe('工具调用成败解析：落库结果', () => {
  it('每个样例的 state / errorType 与预期一致', async () => {
    const rows = await storedRows(SID);
    expect(rows.size).toBe(CASES.length);
    for (const c of CASES) {
      const row = rows.get(c.id);
      expect(row, c.id).toBeTruthy();
      expect({ state: row!.state, errorType: row!.errorType }, c.id)
        .toEqual({ state: c.expect.state, errorType: c.expect.errorType });
    }
  });

  it('疑似失败保留来源的状态，依据写进 errorMessage', async () => {
    const rows = await storedRows(SID);
    const suspect = rows.get('tu_suspect_test')!;
    expect(suspect.state).toBe('completed');
    expect(suspect.errorType).toBe('suspected');
    expect(suspect.errorMessage).toContain('3 failed');
  });

  it('没有结果的调用和被清除正文的调用不记任何结论', async () => {
    const rows = await storedRows(SID);
    for (const id of ['tu_no_result', 'tu_cleared', 'tu_normal_output', 'tu_read_only_log', 'tu_exit_zero']) {
      expect({ errorType: rows.get(id)!.errorType, errorMessage: rows.get(id)!.errorMessage }, id)
        .toEqual({ errorType: null, errorMessage: null });
    }
  });
});

describe('工具调用成败解析：读取与汇总', () => {
  it('读取时的结论与页面显示', async () => {
    const rows = await storedRows(SID);
    for (const c of CASES) {
      const row = rows.get(c.id)!;
      expect(toolCallErrorKind(row), c.id).toBe(c.expect.kind);
      expect(toolCallOutcomeView(row), c.id).toBe(c.expect.view);
    }
  });

  it('按旧规则导入的行（没有记录类别）读取时按原文重新判断，结论相同', async () => {
    const rows = await storedRows(SID);
    for (const c of CASES) {
      const row = rows.get(c.id)!;
      if (row.state === 'error') continue;
      const legacy = { ...row, errorType: null, errorMessage: null };
      expect(toolCallErrorKind(legacy), c.id).toBe(c.expect.kind);
      expect(toolCallOutcomeView(legacy), c.id).toBe(c.expect.view);
    }
  });

  it('查询条件能取回按旧规则导入的失败与疑似调用：这些行没有记录类别，只能从输出内容看出', async () => {
    const s = await prisma.session.findFirst({ where: { taskId: SID } });
    const rows = await prisma.toolCall.findMany({ where: { turn: { sessionId: s!.id } } });
    const marked = rows.filter(r => r.errorType != null);
    await prisma.toolCall.updateMany({ where: { id: { in: marked.map(r => r.id) } }, data: { errorType: null } });
    try {
      const hit = new Set((await prisma.toolCall.findMany({ where: { turn: { sessionId: s!.id }, OR: TOOL_CALL_ERROR_QUERY_OR }, select: { toolCallId: true } })).map(r => r.toolCallId));
      for (const c of CASES) {
        if (!['failed', 'interrupted', 'suspected'].includes(c.expect.kind ?? '')) continue;
        expect(hit.has(c.id), c.id).toBe(true);
      }
    } finally {
      for (const r of marked) await prisma.toolCall.update({ where: { id: r.id }, data: { errorType: r.errorType } });
    }
  });

  it('轮次列表的错误摘要：失败与被中断分开计数，疑似失败不进摘要', async () => {
    const result = await collectScopeTurns(prisma, await scopeOf(SID), { page: 1, pageSize: 10, includeErrorDigest: true });
    const withTools = result.items.filter(i => i.errorDigest != null);
    expect(withTools.length).toBe(1);
    const digest = withTools[0]!.errorDigest!;
    const expected = {
      failed: CASES.filter(c => c.expect.kind === 'failed').length,
      interrupted: CASES.filter(c => c.expect.kind === 'interrupted').length,
    };
    expect(digest.failed).toBe(expected.failed);
    expect(digest.interrupted).toBe(expected.interrupted);
    // Skill 工具调用失败另记一次技能调用失败（既有口径）
    expect(digest.skillFail).toBe(1);
    expect(digest.total).toBe(expected.failed + expected.interrupted + digest.skillFail);
  });

  it('工具统计：出错的次数不含疑似失败，疑似失败单独计数', async () => {
    const stats = await collectScopeToolStats(prisma, await scopeOf(SID));
    const bash = stats.tools.find(t => t.toolName === 'bash')!;
    const bashCases = CASES.filter(c => c.tool === 'bash');
    const errCount = bashCases.filter(c => c.expect.kind === 'interrupted' || c.expect.kind === 'failed').length;
    expect(bash.calls).toBe(bashCases.length);
    expect(bash.errors).toBe(errCount);
    expect(bash.suspected).toBe(bashCases.filter(c => c.expect.kind === 'suspected').length);
    // 矩阵格与逐轮行的 errors 与工具级同口径：疑似失败不计入（只在工具级单独计 suspected）
    const cell = stats.matrix['bash'][SID];
    expect(cell.errors).toBe(errCount);
    expect(cell.turns.reduce((sum, t) => sum + t.errors, 0)).toBe(errCount);
  });
});

describe('工具调用成败解析：各来源形态', () => {
  it('opencode 原生库：失败结果是一个 JSON 对象，说明在 message 里', () => {
    expect(resolveToolOutcome({
      toolName: 'read', state: 'error',
      resultJson: JSON.stringify({ type: 'tool.execution', message: 'File not found: /repo/missing.md' }),
    })).toMatchObject({ status: 'failed', basis: 'source', errorType: 'not_found' });
    expect(resolveToolOutcome({
      toolName: 'write', state: 'error',
      resultJson: JSON.stringify({ type: 'tool.execution', message: 'Unable to write /tmp/outside/a.py' }),
    })).toMatchObject({ status: 'failed', basis: 'source', errorType: 'unknown' });
  });

  it('opencode 原生库：状态是 running / pending 的调用没有结果，不算失败', () => {
    for (const state of ['running', 'pending']) {
      expect(resolveToolOutcome({ toolName: 'bash', state, resultJson: null, errorMessage: null }), state).toBeNull();
      expect(toolCallOutcomeView({ toolName: 'bash', state, errorType: null, resultJson: null }), state).toBe('no_result');
    }
    // 旧规则给这类行记了 unknown，读取时同样不算失败
    expect(toolCallErrorKind({ toolName: 'bash', state: 'running', errorType: 'unknown', resultJson: null })).toBeNull();
  });

  it('来源已经给出类别时直接采用，不再看正文', () => {
    expect(resolveToolOutcome({
      toolName: 'Bash', state: 'completed', errorType: 'sandbox_rejected', errorMessage: 'exec_command failed: CreateProcess Rejected',
      resultJson: 'File not found: x',
    })).toMatchObject({ status: 'failed', basis: 'source', errorType: 'sandbox_rejected' });
  });

  it('只读取内容的命令：输出里的编译错误、测试结论不算这次调用的问题；它自己的报错算失败', () => {
    const log = 'make: *** [Makefile:4: all] Error 1\n2 errors generated';
    expect(resolveToolOutcome({ toolName: 'bash', argsJson: JSON.stringify({ command: 'cat build.log' }), resultJson: log })).toBeNull();
    // make 在管道里，报错会被管道后面的命令盖住，但编译确实失败了
    expect(resolveToolOutcome({ toolName: 'bash', argsJson: JSON.stringify({ command: 'make 2>&1 | cat' }), resultJson: log }))
      .toMatchObject({ status: 'failed', errorType: 'exec_failed' });
    expect(resolveToolOutcome({ toolName: 'bash', argsJson: JSON.stringify({ command: 'cat notes.txt' }), resultJson: 'cat: notes.txt: No such file or directory' }))
      .toMatchObject({ status: 'failed', errorType: 'not_found' });
  });

  it('报错的命令已经被兜底时只算疑似失败', () => {
    const lsErr = "ls: cannot access '/opt/missing': No such file or directory";
    const buildErr = 'make: *** [Makefile:91: all] Error 2';
    const run = (command: string, resultJson: string) => resolveToolOutcome({ toolName: 'bash', argsJson: JSON.stringify({ command }), resultJson });
    // 后面接着 ||，或放在 if、while 的判断条件里
    expect(run('ls /opt/missing 2>&1 || echo "not installed"', lsErr)).toMatchObject({ status: 'suspected' });
    expect(run('make 2>&1 | tail -3 || echo "build failed"; ./bin', buildErr)).toMatchObject({ status: 'suspected' });
    expect(run('if cat /data/missing 2>&1; then echo yes; else echo no; fi', 'cat: /data/missing: No such file or directory'))
      .toMatchObject({ status: 'suspected' });
    // 没有兜底时报错就是这次调用的结果，和带退出码的来源结论相同
    expect(run('ls /opt/missing', lsErr)).toMatchObject({ status: 'failed', errorType: 'not_found' });
    expect(run('cd build && make -j8 2>&1 | tail -5', buildErr)).toMatchObject({ status: 'failed', errorType: 'exec_failed' });
    // here-document 的正文是交给程序看的，里面的 || 和 if 不是这条命令的写法
    const heredoc = "python3 - <<'EOF'\nimport sys\nif len(sys.argv) > 1:\n    a = 1 || 2\nsys.exit('bad config')\nEOF";
    expect(run(heredoc, "Traceback (most recent call last):\n  File \"<stdin>\", line 4, in <module>\nSystemExit: bad config"))
      .toMatchObject({ status: 'failed', errorType: 'exec_failed' });
  });

  it('shell 的语法错误和命令不存在：整条命令不会执行', () => {
    const run = (command: string, resultJson: string) => resolveToolOutcome({ toolName: 'bash', argsJson: JSON.stringify({ command }), resultJson });
    expect(run('echo "unterminated', "bash: -c: line 1: unexpected EOF while looking for matching `\"'"))
      .toMatchObject({ status: 'failed', errorType: 'shell_syntax' });
    expect(run('npu-smi info', 'bash: line 1: npu-smi: command not found'))
      .toMatchObject({ status: 'failed', errorType: 'shell_syntax' });
    // 只读取内容的命令：报错里说的不是这条命令用到的程序，是读出来的内容，不下结论
    expect(run('ls build && ls out', 'open failed: cfg.json: No such file or directory')).toBeNull();
  });

  it('报错的迹象只在 shell 类工具里找；其他工具的输出里有报错字样不算', () => {
    const text = 'Traceback (most recent call last):\nValueError: bad';
    expect(resolveToolOutcome({ toolName: 'Read', resultJson: text })).toBeNull();
    expect(resolveToolOutcome({ toolName: 'Bash', argsJson: '{"command":"python x.py"}', resultJson: text }))
      .toMatchObject({ status: 'failed', errorType: 'exec_failed' });
  });

  it('Error executing tool、Subagent failed：都是失败，类别按后面的原因定', () => {
    const run = (resultJson: string) => resolveToolOutcome({ toolName: 'kb_search', resultJson });
    // 参数传错是调用方的问题
    expect(run('Error executing tool get_benchmark_task: HTTP 404: operator not found: top_k')).toMatchObject({ status: 'failed', errorType: 'bad_args' });
    expect(run('Error executing tool search: knowledge CLI failed (exit 2): platform is required; determine a target platform')).toMatchObject({ status: 'failed', errorType: 'bad_args' });
    // 限流、超时是外部服务的问题
    expect(run('Error executing tool submit_kernel: HTTP 429: active submission job limit reached (3/3)')).toMatchObject({ status: 'failed', errorType: 'server_error' });
    expect(run('Error executing tool get_job: The read operation timed out')).toMatchObject({ status: 'failed', errorType: 'timeout' });
    expect(run('Subagent failed (task_id: ses_1): The user rejected permission to use this specific tool call.')).toMatchObject({ status: 'failed', errorType: 'user_declined' });
    expect(run('Subagent failed (task_id: ses_1): You\'ve reached your 5-hour usage limit.')).toMatchObject({ status: 'failed', errorType: 'server_error' });
    expect(run('Subagent failed (task_id: ses_1): Unauthorized: Access Token invalid or expired.')).toMatchObject({ status: 'failed', errorType: 'permission' });
    expect(run('Subagent failed (task_id: ses_1): <400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 983616]')).toMatchObject({ status: 'failed', errorType: 'bad_args' });
  });

  it('回显的退出码：前缀和数字之间要有等号、冒号或空格', () => {
    const run = (command: string, resultJson: string) => resolveToolOutcome({ toolName: 'bash', argsJson: JSON.stringify({ command }), resultJson });
    expect(run('cd /tmp/opencode/app && bash build.sh > build.log 2>&1; echo "RC $?"; tail -3 build.log', 'make: *** [Makefile:91: all] Error 2\nRC 2'))
      .toMatchObject({ status: 'failed', errorType: 'exec_failed', evidence: 'make: *** [Makefile:91: all] Error 2' });
    // 只有退出码这一种迹象时，证据就是这一行
    expect(run('bash build.sh > build.log 2>&1; echo "RC $?"; tail -3 build.log', 'build ok\nRC 2'))
      .toMatchObject({ status: 'failed', errorType: 'exec_failed', evidence: 'RC 2' });
    // RC40 是输出里的标识名
    expect(run('cd /tmp/opencode/app && python3 -c "import op_info; print(op_info.dump())"', "1 RC40 {'dtype': 'DT_FLOAT16', 'max_shape': [2, 2, 3]}")).toBeNull();
  });

  it('shell 打不开命令里写的路径时，按这条报错定类别；结尾的退出码不挡住前面的异常', () => {
    const run = (command: string, resultJson: string) => resolveToolOutcome({ toolName: 'bash', argsJson: JSON.stringify({ command }), resultJson });
    // 写日志的文件没有权限：后面的「文件不存在」是它引起的
    expect(run('bash build.sh > /tmp/opencode/out.log 2>&1; tail -3 /tmp/opencode/out.log',
      "/bin/bash: line 1: /tmp/opencode/out.log: Permission denied\n\ntail: cannot open '/tmp/opencode/out.log' for reading: No such file or directory"))
      .toMatchObject({ status: 'failed', errorType: 'permission' });
    // 路径不是这条命令里写的：说不清是哪条命令报的错，只记为疑似
    expect(run('bash build.sh > out.log 2>&1', '/bin/bash: line 1: /etc/other.log: Permission denied')).toMatchObject({ status: 'suspected' });
    // 工具框架追加在结尾的退出码不算程序的输出
    const traceback = 'Traceback (most recent call last):\n  File "a.py", line 1, in <module>\n    import missing\nModuleNotFoundError: No module named \'missing\'';
    expect(run('python3 a.py', `${traceback}\n\nExited with code 1`)).toMatchObject({ status: 'failed', errorType: 'exec_failed', evidence: "ModuleNotFoundError: No module named 'missing'" });
    // 只读取内容的命令：退出码是这次调用的，仍然算失败
    expect(run('cat notes.md | grep -c todo', 'grep: notes.md: No such file or directory\n\nExited with code 2')).toMatchObject({ status: 'failed', errorType: 'not_found' });
  });

  it('只有赋值、或不产生输出的命令，不会让输出里的报错字样算作这次的失败', () => {
    const buildLog = 'a.c:3:1: error: expected ; before return';
    const run = (command: string, resultJson: string) => resolveToolOutcome({ toolName: 'bash', argsJson: JSON.stringify({ command }), resultJson });
    // 看的是之前留下的编译输出，不是在编译
    expect(run('D=/work/run1; tail -20 $D/build/compile.err', buildLog)).toBeNull();
    expect(run('TS=$(cat /tmp/ffts); grep -E "error:" out.log | head -20', buildLog)).toBeNull();
    // 复制、列目录、看文档：文档里写着报错的样子
    expect(run('cp a.log b.log && ls -la && cat SKILL.md | head -40', '常见链接错误：undefined reference to `foo\'')).toBeNull();
  });

  it('异常的类别名说明了原因时，按原因归类', () => {
    const traceback = (last: string) => `Traceback (most recent call last):\n  File "a.py", line 1, in <module>\n${last}`;
    const run = (last: string) => resolveToolOutcome({ toolName: 'bash', argsJson: '{"command":"python3 a.py"}', resultJson: traceback(last) });
    expect(run("PermissionError: [Errno 13] Permission denied: '/tmp/out/a.csv'")).toMatchObject({ status: 'failed', errorType: 'permission' });
    expect(run('TimeoutError: The read operation timed out')).toMatchObject({ status: 'failed', errorType: 'timeout' });
    expect(run("requests.exceptions.ConnectionError: HTTPSConnectionPool(host='x', port=443): Max retries exceeded")).toMatchObject({ status: 'failed', errorType: 'server_error' });
    expect(run("ConnectionRefusedError: [Errno 111] Connection refused")).toMatchObject({ status: 'failed', errorType: 'server_error' });
    // 其余异常是脚本本身的问题；报错信息里出现 timeout 这类词也不改类别
    expect(run("AssertionError: ('a', 'b', '512 shapes')")).toMatchObject({ status: 'failed', errorType: 'exec_failed' });
    expect(run('ValueError: invalid literal for int(): timeout')).toMatchObject({ status: 'failed', errorType: 'exec_failed' });
  });

  it('带退出码的来源走同一条规则：退出码是 0 时，输出里的报错同样算失败', () => {
    expect(resolveToolOutcome({
      toolName: 'Bash', argsJson: '{"command":"make 2>&1 | tail -5"}',
      resultJson: 'Exit code 0\nmake: *** [Makefile:91: all] Error 2',
    })).toMatchObject({ status: 'failed', basis: 'output', errorType: 'exec_failed' });
    // 按旧规则导入、行上按关键字记了类别的行：开头是 Exit code: 0 时改按原文重新判断
    expect(toolCallErrorKind({
      toolName: 'Bash', state: 'completed', errorType: 'exec_failed', errorMessage: 'error',
      argsJson: '{"command":"ls"}', resultJson: 'Exit code 0\nsrc\nREADME.md',
    })).toBeNull();
  });

  it('结尾的 Exited with code 0 是成功：退出码写在结尾时同样按 0 成功处理', () => {
    expect(resolveToolOutcome({
      toolName: 'Bash', argsJson: '{"command":"python3 check.py"}',
      resultJson: '3 passed in 0.01s\n\nExited with code 0',
    })).toBeNull();
    // 结尾退出码非 0 仍算失败，不被上面的 0 兜底误伤
    expect(resolveToolOutcome({
      toolName: 'Bash', argsJson: '{"command":"python3 check.py"}',
      resultJson: '3 passed in 0.01s\n\nExited with code 1',
    })).toMatchObject({ status: 'failed', errorType: 'exec_failed' });
  });

  it('责任归属：按类别给出，原因不明的失败看不出原因时不归给任何人', () => {
    expect(blameOfErrorType('exec_failed')).toBe('agent');
    expect(blameOfErrorType('timeout')).toBe('environment');
    expect(blameOfErrorType('interrupted')).toBe('external');
    expect(blameOfErrorType('permission')).toBe('external');
    expect(blameOfErrorType('suspected')).toBeNull();
    expect(blameOfErrorType('unknown')).toBeNull();
  });
});

describe('工具调用成败解析：导出再导入', () => {
  it('导出件里 is_error 只标来源记录的失败；重新导入后结论不变', async () => {
    const before = await storedRows(SID);
    // 返回的是相对 exportDir 的路径（sessions/<会话>/…）
    const written = (await exportSessionToClaudeJsonl(prisma, SID, exportDir)).map(w => path.join(exportDir, w));
    const exportedFile = written.find(w => w.endsWith(`${SID}.jsonl`))!;

    const lines = fs.readFileSync(exportedFile, 'utf8').split('\n').filter(l => l.trim());
    const results = lines.map(l => JSON.parse(l))
      .filter(o => o.type === 'user' && Array.isArray(o.message?.content))
      .flatMap(o => o.message.content as Array<{ tool_use_id: string; is_error?: boolean }>);
    for (const r of results) {
      expect(r.is_error, r.tool_use_id).toBe(before.get(r.tool_use_id)!.state === 'error');
    }

    await importSession(exportedFile, SID_REIMPORT, prisma, exportedFile, 'claude-jsonl');
    const after = await storedRows(SID_REIMPORT);
    expect(after.size).toBe(CASES.length);
    for (const c of CASES) {
      const row = after.get(c.id)!;
      expect({ state: row.state, errorType: row.errorType }, c.id)
        .toEqual({ state: c.expect.state, errorType: c.expect.errorType });
      expect(toolCallOutcomeView(row), c.id).toBe(c.expect.view);
    }
  });

  it('旧版导出件把所有调用都写成 is_error: true 时，以声明为准，不会被误判为失败', async () => {
    const rows = await storedRows(SID);
    // 模拟旧导出件：正常完成的调用带着 is_error: true，声明里状态是 completed
    const lines = [
      ...buildSessionLines(CASES.filter(c => c.id === 'tu_normal_output')).slice(0, 2),
      JSON.stringify({
        type: 'user', timestamp: T(2),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_normal_output', content: 'src\nmake: *** done\n3 passed in 0.01s', is_error: true }] },
      }),
    ];
    const assistant = JSON.parse(lines[1]!);
    assistant.x_lake = {
      schema: 'cc-db-turn', version: 1,
      data: { toolCalls: [{ toolUseId: 'tu_normal_output', state: 'completed', errorType: undefined, errorMessage: undefined }] },
    };
    lines[1] = JSON.stringify(assistant);
    const legacyFile = path.join(tmpDir, 'legacy-export.jsonl');
    fs.writeFileSync(legacyFile, `${lines.join('\n')}\n`);
    await importSession(legacyFile, 'tool-outcome-legacy-export', prisma, legacyFile, 'claude-jsonl');
    try {
      const row = [...(await storedRows('tool-outcome-legacy-export')).values()][0]!;
      expect({ state: row.state, errorType: row.errorType }).toEqual({ state: 'completed', errorType: null });
    } finally {
      await prisma.session.deleteMany({ where: { taskId: 'tool-outcome-legacy-export' } });
    }
  });
});
