// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License. THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND,
// EITHER EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR
// FITNESS FOR A PARTICULAR PURPOSE. See the LICENSE in the root of the software repository for
// the full text of the License.

// 工具调用成败伴生文件的纯函数部分。上传 → 数据仓 → 导入的完整过程见
// tests/pipeline/lake-tool-outcomes.test.ts。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VERSION } from '@/lib/version';
import {
  TOOL_OUTCOMES_SCHEMA,
  buildToolOutcomes,
  isToolOutcomesFile,
  toolOutcomesFileOf,
  toolUseIdsOfSessionText,
  sessionTextFilesOf,
} from '@/lib/lake/tool-outcomes';
import { outcomeFromSourceText, resolveToolOutcome } from '@/lib/ingest/tool-outcome/resolve';
import { blameOfErrorType } from '@/lib/ingest/tool-outcome/types';
import { governJsonFile } from '@/lib/lake/governance';

const SID = 'cc-lake-outcome-0001';
const SUB_ID = 'sub-outcome-aaa';
const FIXTURES = path.join(process.cwd(), 'tests', 'data', 'lake-tool-outcomes');

describe('伴生文件的路径', () => {
  it('与正文文件同名，三种正文形态都对应同一个伴生文件', () => {
    expect(toolOutcomesFileOf(`${SID}.jsonl`)).toBe(`${SID}.tool-outcomes.json`);
    expect(toolOutcomesFileOf(`${SID}.jsonl.7z`)).toBe(`${SID}.tool-outcomes.json`);
    expect(toolOutcomesFileOf(`${SID}.jsonl.gz`)).toBe(`${SID}.tool-outcomes.json`);
    expect(isToolOutcomesFile(`${SUB_ID}.tool-outcomes.json`)).toBe(true);
    expect(isToolOutcomesFile(`${SID}.meta.json`)).toBe(false);
  });

  it('一个会话目录里：主会话一个正文文件，子代理各一个，meta 不算', () => {
    // 摆成上传时的样子：主文件在会话目录里
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-outcomes-files-'));
    const sessionDir = path.join(staging, SID);
    fs.mkdirSync(path.join(sessionDir, 'subagents'), { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, `${SID}.jsonl`), path.join(sessionDir, `${SID}.jsonl.7z`));
    fs.copyFileSync(path.join(FIXTURES, SID, 'subagents', `${SUB_ID}.jsonl`), path.join(sessionDir, 'subagents', `${SUB_ID}.jsonl.7z`));
    fs.copyFileSync(path.join(FIXTURES, SID, 'subagents', `${SUB_ID}.meta.json`), path.join(sessionDir, 'subagents', `${SUB_ID}.meta.json`));
    fs.writeFileSync(path.join(sessionDir, `${SID}.meta.json`), '{}');
    const files = sessionTextFilesOf(sessionDir).map(f => path.relative(staging, f));
    fs.rmSync(staging, { recursive: true, force: true });
    expect(files).toEqual([
      path.join(SID, `${SID}.jsonl.7z`),
      path.join(SID, 'subagents', `${SUB_ID}.jsonl.7z`),
    ]);
  });
});

describe('从正文里取工具调用编号', () => {
  it('主会话：按出现顺序，五个调用都在', () => {
    const ids = toolUseIdsOfSessionText(fs.readFileSync(path.join(FIXTURES, `${SID}.jsonl`), 'utf8'));
    expect(ids).toEqual([
      'toolu_out_dispatch',
      'toolu_out_fail_build',
      'toolu_out_read_missing',
      'toolu_out_suspect_fallback',
      'toolu_out_ok_echo',
    ]);
  });

  it('codex 的正文也认：function_call 的 call_id', () => {
    const text = [
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'call_codex_a', name: 'shell' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_codex_a' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call_codex_b' } }),
      'not json',
    ].join('\n');
    expect(toolUseIdsOfSessionText(text)).toEqual(['call_codex_a', 'call_codex_b']);
  });
});

describe('伴生文件的内容', () => {
  const failed = resolveToolOutcome({
    toolName: 'Bash', argsJson: JSON.stringify({ command: 'python scripts/build.py' }),
    resultJson: 'Traceback (most recent call last):\nModuleNotFoundError: No module named foo', state: 'completed',
  })!;
  const suspected = resolveToolOutcome({
    toolName: 'Bash', argsJson: JSON.stringify({ command: 'ls /opt/missing 2>&1 || echo "not installed"; cat env.log' }),
    resultJson: "ls: cannot access '/opt/missing': No such file or directory\nnot installed", state: 'completed',
  })!;

  it('只列出有结论的调用，汇总数与之一致', () => {
    const data = buildToolOutcomes(['a', 'b', 'c'], new Map([['b', failed], ['c', suspected]]));
    expect(data.generator).toBe('context-insight');
    expect(data.generatorVersion).toBe(VERSION);
    expect(data.summary).toEqual({ calls: 3, failed: 1, suspected: 1 });
    expect(Object.keys(data.outcomes)).toEqual(['b', 'c']);
    expect(data.outcomes.b).toEqual({
      status: 'failed', basis: 'output', errorType: failed.errorType, blame: blameOfErrorType(failed.errorType), evidence: failed.evidence,
    });
    expect(data.outcomes.c.blame).toBeNull();
    expect(data.outcomes.c.errorType).toBe('suspected');
  });

  it('没有失败时 outcomes 为空对象，汇总数照常写', () => {
    const data = buildToolOutcomes(['a', 'b'], new Map());
    expect(data.outcomes).toEqual({});
    expect(data.summary).toEqual({ calls: 2, failed: 0, suspected: 0 });
  });

  it('依据原文不超过 500 字符', () => {
    const long = { ...failed, evidence: 'x'.repeat(2000) };
    expect(Object.values(buildToolOutcomes(['a'], new Map([['a', long]])).outcomes)[0].evidence).toHaveLength(500);
  });
});

describe('写伴生文件时按现行规则重新判断', () => {
  const argsJson = JSON.stringify({ command: 'make' });
  const resultJson = 'make: *** [Makefile:91: all] Error 2';

  it('行上记着的旧结论不参与：只看来源状态和原文', () => {
    const fresh = outcomeFromSourceText({ toolName: 'Bash', argsJson, resultJson, state: 'completed' })!;
    expect(fresh.status).toBe('failed');
    // 行上按旧规则记成了「疑似」或根本没记，重新判断的结论相同
    for (const errorType of ['suspected', null, 'exec_failed']) {
      expect(outcomeFromSourceText({ toolName: 'Bash', argsJson, resultJson, state: 'completed', errorType, errorMessage: '旧说明' }))
        .toEqual(fresh);
    }
  });

  it('行上记着失败、正文说明不是失败：以正文为准', () => {
    expect(outcomeFromSourceText({
      toolName: 'Bash', argsJson: JSON.stringify({ command: 'echo done' }), resultJson: 'done', state: 'completed', errorType: 'exec_failed',
    })).toBeNull();
  });

  it('来源记下的失败状态保留：正文说明不了类别时记为原因不明', () => {
    const outcome = outcomeFromSourceText({ toolName: 'Bash', argsJson, resultJson: 'something went wrong', state: 'error' })!;
    expect(outcome).toMatchObject({ status: 'failed', basis: 'source', errorType: 'unknown' });
  });

  it('来源记下了失败和类别：正文说明不了种类时采用来源给出的类别，正文能说明时用正文', () => {
    const declared = { toolName: 'shell', argsJson: JSON.stringify({ cmd: 'bash init.sh' }), state: 'exec_failed', errorType: 'exec_failed', errorMessage: 'Process exited with code 1: setup failed' };
    expect(outcomeFromSourceText({ ...declared, resultJson: '[validate] 校验失败，未执行任何操作。' }))
      .toMatchObject({ status: 'failed', basis: 'source', errorType: 'exec_failed' });
    expect(outcomeFromSourceText({ ...declared, resultJson: '[Tool execution was interrupted]' })!.errorType).not.toBe('exec_failed');
    // 只有说明、没有类别：说明只作依据，不据此猜类别
    expect(outcomeFromSourceText({ ...declared, errorType: null, resultJson: '[validate] 校验失败，未执行任何操作。' })!.errorType).toBe('unknown');
  });

  it('没有等到结果的调用不下结论', () => {
    expect(outcomeFromSourceText({ toolName: 'Bash', argsJson, resultJson: null, state: 'running' })).toBeNull();
  });
});

describe('伴生文件上传前的清洗', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-outcomes-govern-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('依据原文里的密钥被打码，JSON 结构不变', () => {
    const file = path.join(dir, `${SID}.tool-outcomes.json`);
    fs.writeFileSync(file, JSON.stringify({
      x_lake: {
        schema: TOOL_OUTCOMES_SCHEMA, version: 1,
        data: { summary: { calls: 2, failed: 1, suspected: 0 }, outcomes: { a: { status: 'failed', evidence: 'DASHSCOPE_API_KEY=LTAIABCD1234EFGH5678IJKL' } } },
      },
    }, null, 2));
    expect(governJsonFile(file)).toEqual([]);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed.x_lake.data.outcomes.a.evidence).not.toContain('LTAIABCD1234EFGH5678IJKL');
    expect(parsed.x_lake.data.summary).toEqual({ calls: 2, failed: 1, suspected: 0 });
  });

  it('依据原文里内嵌的配置行同样被打码；文件不是合法 JSON 时报告解析失败', () => {
    const residueFile = path.join(dir, 'a.tool-outcomes.json');
    fs.writeFileSync(residueFile, JSON.stringify({ x_lake: { data: { note: '"api_key": "AAAAAAAAAAAAAAAAAAAAAAAA"' } } }));
    expect(governJsonFile(residueFile).length).toBe(0);
    expect(JSON.parse(fs.readFileSync(residueFile, 'utf8')).x_lake.data.note).not.toContain('AAAAAAAAAAAAAAAAAAAAAAAA');

    const brokenFile = path.join(dir, 'b.tool-outcomes.json');
    fs.writeFileSync(brokenFile, '{ not json');
    expect(governJsonFile(brokenFile)).toEqual(['JSON 解析失败']);
  });
});
