// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 端到端测试用的假评审工具（claude / opencode 各一个入口脚本，逻辑都在这里）。
// tests/e2e/boot/boot-server.sh 把这个目录排到 PATH 最前面，只影响测试服务器：评分卡的
// 本机 Agent 评审在用例里走真实的接口和评审程序，但不会调用本机真实的 claude / opencode。
//
// 评审程序对两种工具的调用方式不同，这里分别认：
//   - claude -p <提示词> --output-format text ...     → 回答直接写在标准输出
//   - opencode run --help                              → 打印参数表（评审程序据此决定传哪些参数）
//   - opencode run --format json ... <提示词>          → 一行 JSON 事件，回答在 part.text 里
//
// 回答的内容相同：从提示词里读出这次只评审哪个维度（「只评审 D3」）和本轮子项清单，每个子项
// 给一个分数。控制文件 $CONTEXT_INSIGHT_HOME/fake-mate-fail.txt 里列出的维度不给出结论
// （不输出 JSON、以非 0 退出），模拟评审员没答上来。每次被调用都往
// $CONTEXT_INSIGHT_HOME/fake-mate-calls.log 追加一行「工具名 维度名」，用例据此核对这次启动了谁。

import fs from 'node:fs';
import path from 'node:path';

const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);

if (tool === 'opencode') {
  if (args.includes('--help')) {
    process.stdout.write([
      'USAGE: opencode run [OPTIONS] [MESSAGE..]',
      '  --format <type>   Output format (json)',
      '  --dir <dir>       The directory to run in',
      '  --model <model>   Model to use',
      '  --auto            Auto approve',
      '',
    ].join('\n'));
    process.exit(0);
  }
}

const prompt = tool === 'claude' ? args[args.indexOf('-p') + 1] : args[args.length - 1];
const dim = /只评审 (D\d+)/.exec(prompt ?? '')?.[1] ?? '?';

const home = process.env.CONTEXT_INSIGHT_HOME ?? '';
const logFile = path.join(home, 'fake-mate-calls.log');
if (home) {
  try { fs.appendFileSync(logFile, `${tool} ${dim}\n`); } catch { /* 日志写不出来不影响回答 */ }
  try {
    const failing = fs.readFileSync(path.join(home, 'fake-mate-fail.txt'), 'utf8').split(/[\s,]+/).filter(Boolean);
    if (failing.includes(dim)) {
      process.stdout.write('Error: Reached max turns (60)');
      process.exit(1);
    }
  } catch { /* 没有控制文件：全部正常回答 */ }
}

// 本轮子项清单：每个子项一段（以「- D3.xxx（」开头的行，到下一个子项为止）。段里写明了
// 分值范围：「score 给 0-1」是档位分值，给 0.8；「两档判定」的是非题，给 1；其余按 GUIDE 评的，给 8
const items = [...(prompt ?? '').matchAll(/^- (D\d+\.[A-Za-z0-9_-]+)（[^\n]*\n((?:  [^\n]*\n?)*)/gm)].map(m => ({
  itemId: m[1],
  score: m[0].includes('score 给 0-1') ? 0.8 : m[0].includes('两档判定') ? 1 : 8,
  note: '看过材料，没有发现问题',
  evidence: [],
}));

const answer = JSON.stringify({ dimensionId: dim, items });
if (tool === 'claude') process.stdout.write(answer);
else process.stdout.write(`${JSON.stringify({ type: 'text', part: { type: 'text', text: answer } })}\n`);
