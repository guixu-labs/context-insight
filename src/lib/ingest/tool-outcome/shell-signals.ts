// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// shell 命令输出里的报错迹象。有些来源（opencode 的命令工具、经代理捕获的会话）不记录
// 退出码，命令失败了也只留下输出正文。这里从输出里找出报错的迹象，再结合命令的写法判断：
// 报错出自没有被兜底的命令时是确定的失败，其余情况只是疑似失败。

import type { ToolCallErrorType } from './types';
import { truncateEvidence } from './evidence';

export type ShellSignalId = 'exception' | 'traceback' | 'stderr' | 'build' | 'test' | 'killed' | 'exit_status';

export interface ShellSignal {
  id: ShellSignalId;
  evidence: string;
}

export const SHELL_SIGNAL_LABEL: Record<ShellSignalId, string> = {
  exception: '程序抛出异常',
  traceback: '输出里有异常信息',
  stderr: '命令报错',
  build: '编译报错',
  test: '测试未通过',
  killed: '进程异常结束',
  exit_status: '退出码不为 0',
};

// 看输出开头几行和结尾几十行：命令自己的报错写在开头，构建和测试的结论写在结尾
const HEAD_LINES = 3;
const TAIL_LINES = 40;

// 输出最后一条非空行是异常信息：脚本以未处理的异常结束。
// 异常之后底层运行时还会再打一行 [ERROR] 日志，这时最后一行是运行时的日志
// 单独一行 AssertionError（后面没有冒号和说明）也是异常信息
const EXCEPTION_LAST_LINE_RE = /^(?:[\w.]*(?:Error|Exception)\b(?=:|\s*$)|[\w.]*Exit\b.*:|Exception in thread "|terminate called after throwing|\w+Error:)/;
// 输出停在这一行，说明输出是在异常堆栈中间被截断的（接了 head、tail 这类命令）
const EXCEPTION_FRAME_LINE_RE = /^\s*(?:File ".*", line \d+[^\n]*|\^+)\s*$/;
// 有的库把 Traceback 写成 TraceBack
const EXCEPTION_HINT_RE = /traceback \(most recent call last\)/i;
const RUNTIME_ERROR_TAIL_RE = /^\[ERROR\].*\bERR\d{5}\b/;

// shell 自己对这条命令的报错：命令找不到、语法错、文件不存在、没有权限
const STDERR_RES: readonly RegExp[] = [
  /^(?:\/[\w./-]*\/)?(?:bash|sh|zsh|dash|opencode): (?:line \d+:|-c: |_python: )/,
  /command not found/,
  /^(?:ls|cd|cat|head|tail|more|less|sed|grep|rg|egrep|awk|wc|find|file|stat|rm|mkdir|cp|mv|touch|chmod|chown|ln|which|tree|du): (?:cannot|can't|No such file|Permission denied|not found)/,
  /^\S+: [^\n]*No such file or directory/,
  /^\S+: [^\n]*Permission denied/,
];

const BUILD_RES: readonly RegExp[] = [
  /^(?:g?make)(?:\[\d+\])?: \*\*\* \[[^\]]+\] Error \d+/,
  /^\S+\.(?:c|cc|cpp|cxx|cu|cuh|h|hpp|hxx|asc|s|S):(?:\d+:?)?(?:\d+)?: (?:fatal )?error:/,
  /^CMake Error\b/,
  /\b\d+ errors? generated\b/,
  /^collect2: error:/,
  /\bundefined reference to\b/,
  /^compilation (?:failed|terminated|exited abnormally)\b/,
  /^ninja: build stopped/,
  // clang 直接打在行首的 error:（前面不带文件名）；git apply 打补丁失败也是这种写法
  /^(?:fatal )?error: /,
  /^\w+: error: clang frontend command failed/,
  // 算子编译脚本自己打的结论
  /\[ERROR\]\s*\w*: ?build kernel FAILED/,
  /\bOpc tool compile failed\b/,
];
const TEST_RES: readonly RegExp[] = [
  /^\[  FAILED  \]/,
  /FAILED TESTS/,
  // 个数要大于 0：FAILED=0、0 failed 是通过的汇总
  // errors: 0、failed [] 是通过的汇总；failed=11、FAILED: 2 是另一种写法
  /\b[1-9]\d* (?:failed|errors?)(?![\w=:]|\s*\[)/,
  /\b[1-9]\d* failed,/,
  /\bTest Files\s+[1-9]\d* failed/,
  /\bfailed\s*[=:]\s*\[?[1-9]\d*\b/i,
  /^Failed Tests\b/,
  /^=+ (?:FAILURES|short test summary info) =+/,
  /\b[1-9]\d* FAILED(?![\w=])/,
  // unittest 的汇总
  /^FAILED \((?:failures|errors)=[1-9]\d*/,
];

const KILLED_RES: readonly RegExp[] = [
  /^(?:Killed|Segmentation fault|Aborted|core dumped|Bus error)\b/,
];

const SIGNAL_RES: Record<ShellSignalId, readonly RegExp[]> = {
  exception: [],
  traceback: [],
  stderr: STDERR_RES,
  build: BUILD_RES,
  test: TEST_RES,
  killed: KILLED_RES,
  // 退出码只看最后一行，单独判断
  exit_status: [],
};

/** 上面各组规则在输出里留下的文字特征，每条规则至少对应其中一条。
 *  读取时先用它从库里筛出可能失败的调用（tool-call-errors.ts 的查询条件），再逐条按规则判断。
 *  只会多取、不会漏取：匹配不区分大小写；这里只是粗筛，结论以规则为准。
 *  能合并的写法合成一条（error 覆盖 CMake Error、error:、1 error generated；failed 覆盖 build kernel FAILED），
 *  条数越少扫得越快。数据库按顺序判断、命中一条就不再看后面的，所以命中多的写在前面。 */
export const SHELL_SIGNAL_QUERY_TERMS: readonly string[] = [
  // 测试未通过：failed、FAILED、FAILURES；pytest 的 1 error during collection、1 error in 0.12s
  'failed', 'failure', 'test summary info',
  // 退出码不为 0：EXIT=1、exit 1、rc=1、RC 1、STATUS=1、CODE=1
  'exit', 'rc=', 'rc ', 'ret=', 'ret ', 'status', 'code=', 'code:',
  // 编译报错：CMake Error、error:、1 error generated、clang frontend command failed
  'error',
  // 异常
  'Traceback (most recent call last)',
  // 进程异常结束（Bus error 已含在 error 里）
  'Killed', 'Segmentation fault', 'Aborted', 'core dumped',
  // 命令报错
  'No such file', 'Permission denied', ': line ', '-c: ', '_python: ', 'command not found',
  ': cannot', ": can't", ': not found',
  // 编译报错里不带 error 的几种：make、链接器、ninja
  ': *** [', 'undefined reference to', 'ninja: build stopped', 'compilation ',
];

// 命令自己把上一步的退出码打出来：echo "BUILD_EXIT=$?"、echo "rc=${PIPESTATUS[0]}"、RC 1
// 命令自己回显的退出码：BUILD_EXIT=2、rc=1、RC 1、exit: 1。
// 前缀和数字之间要有等号、冒号或空格：RC40 是输出里的标识名，不是退出码
const EXIT_ECHO_RE = /^\s*\**[A-Za-z_][\w]*(?:exit|rc|ret|status|code)\**\s*[=:]\s*\**([1-9]\d*)\b|^\s*\**(?:exit|rc|ret)\**\s*(?:[=:]|(?=\s))\s*\**([1-9]\d*)\b/i;

// 只是读取内容、不执行程序的命令。这类命令的输出是文件里的内容，
// 里面出现的异常、编译错误、测试结论说的是别的事，不算这次命令报错。
const READ_ONLY_COMMANDS = new Set([
  'cd', 'pushd', 'popd', 'cat', 'head', 'tail', 'more', 'less', 'ls', 'll', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'wc',
  'find', 'file', 'stat', 'tree', 'du', 'df', 'pwd', 'echo', 'printf', 'which', 'whereis', 'jq',
  'diff', 'md5sum', 'sha256sum', 'readlink', 'realpath', 'basename', 'dirname', 'env', 'printenv',
  'sed', 'awk', 'sort', 'uniq', 'cut', 'tr', 'nl', 'column', 'xxd', 'hexdump', 'od', 'base64', 'rev', 'tac',
  'sleep', 'true', 'test',
]);

// 会改动文件、但不产生输出的命令。它们不会输出编译结果、异常这类内容，
// 一条语句里只有这些命令和读取内容的命令时，输出里出现的报错字样说的是别的事。
const SILENT_COMMANDS = new Set([
  'cp', 'mv', 'rm', 'rmdir', 'mkdir', 'touch', 'chmod', 'chown', 'ln', 'export', 'unset', 'set', 'sync',
]);

// 报错信息开头的 shell 名：bash: line 1: xxx: command not found
const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash']);

// 段开头的变量赋值（VAR=值，值里可以带一层 $(...)）不算命令
const LEADING_ASSIGNMENT_RE = /^(?:\w+=(?:"[^"]*"|'[^']*'|\$\([^()]*\)|\S+)\s+)+/;
// 只有赋值、没有命令的一段不执行程序
const ASSIGNMENT_ONLY_RE = /^\s*\w+=(?:"[^"]*"|'[^']*'|\$\([^()]*\)|\S+)\s*$/;

/** 从工具参数里取出要执行的命令。取不出返回 null。 */
export function shellCommandOf(argsJson: string | null | undefined): string | null {
  if (!argsJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(argsJson);
  } catch {
    return null;
  }
  if (parsed == null || typeof parsed !== 'object') return null;
  const args = parsed as Record<string, unknown>;
  for (const key of ['command', 'cmd']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

/** 命令里的一段，以及它和前一段之间的连接符。 */
interface ShellPart {
  text: string;
  before: 'start' | '&&' | '||' | ';' | '|' | 'newline';
}

/** 按连接符切开命令，引号里的连接符（比如 grep 的匹配式）不切。 */
function splitShellParts(command: string): ShellPart[] {
  const parts: ShellPart[] = [];
  let current = '';
  // current 这一段前面的连接符
  let before: ShellPart['before'] = 'start';
  let quote: string | null = null;
  const push = () => {
    if (current.trim() !== '') parts.push({ text: current, before });
    current = '';
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote != null) {
      current += ch;
      if (ch === '\\') current += command[++i] ?? '';
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') {
      current += ch + (command[i + 1] ?? '');
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      push();
      before = two as '&&' | '||';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n') {
      push();
      before = ch === '\n' ? 'newline' : (ch as ';' | '|');
      continue;
    }
    current += ch;
  }
  push();
  return parts;
}

function splitShellSegments(command: string): string[] {
  return splitShellParts(command).map(part => part.text);
}

function commandNameOf(segment: string): string {
  const first = segment.trim().replace(LEADING_ASSIGNMENT_RE, '').match(/^[^\s]+/)?.[0] ?? '';
  return first.split('/').pop() ?? '';
}

/** 这条命令用到的命令名（每段开头的那个词，去掉目录部分和开头的变量赋值）。 */
function shellCommandNames(command: string): string[] {
  const names = new Set<string>();
  for (const segment of splitShellSegments(command)) {
    const name = commandNameOf(segment);
    if (name !== '') names.add(name);
  }
  return [...names];
}

/** 这一段命令的输出里会不会有程序运行的结果。 */
function producesOutput(segment: string): boolean {
  if (ASSIGNMENT_ONLY_RE.test(segment)) return false;
  const stripped = segment.trim().replace(LEADING_ASSIGNMENT_RE, '');
  const name = stripped.match(/^[^\s]+/)?.[0]?.split('/').pop() ?? '';
  return !READ_ONLY_COMMANDS.has(name) && !SILENT_COMMANDS.has(name);
}

function isReadOnlySegment(segment: string): boolean {
  // 只有赋值、没有命令的一段不执行程序
  if (ASSIGNMENT_ONLY_RE.test(segment)) return true;
  const stripped = segment.trim().replace(LEADING_ASSIGNMENT_RE, '');
  const first = stripped.match(/^[^\s]+/)?.[0] ?? '';
  const name = first.split('/').pop() ?? '';
  // sed -i 会改文件，不算只读取内容
  if (name === 'sed' && /(?:^|\s)-i\S*(?:\s|$)/.test(stripped)) return false;
  return READ_ONLY_COMMANDS.has(name);
}

/** 这条命令的每一段都不产生输出（只读取内容，或只做复制、删除这类改动）时返回 true。
 *  这样的命令输出里出现的编译报错、异常，说的都是别的事。判断不了的一律返回 false。 */
export function isReadOnlyShellCommand(command: string): boolean {
  const segments = splitShellSegments(command);
  return segments.length > 0 && segments.every(segment => !producesOutput(segment));
}

// 读日志的命令：日志里的异常、编译错误、测试结论说的是之前那次运行
const LOG_PATH_RE = /\.log\b|\/logs?\/|[\w.-]_log\b|\.(?:stdout|stderr|err|out)\b/;
const READ_COMMAND_RE = /(?:^|[\s|;&(])(?:tail|head|cat|grep|egrep|rg|sed|awk|less|more|wc|nl)\s[^|;&\n]*/g;
const RUNS_CODE_RE = /\b(?:pytest|nosetests|make|cmake|ninja|bisheng|gcc|g\+\+|c\+\+|clang|icc|npm|npx|pnpm|yarn|vitest|jest|ctest|meson|\w+_test|build\.sh|run\.sh)\b/;
// 写进日志的那一段里运行的程序：除了上面的构建、测试命令，跑脚本的 python、node 也算
const SCRIPT_RE = /\b(?:python\d?|node|bash\s+\S+)\b|<<\s*['"]?\w/;

// 输出已经写进文件的命令（带了重定向到文件）不算是这次运行，匹配式里的引号内容也不算
const FILE_REDIRECT_RE = />{1,2}\s*(?!&)\S/;
const QUOTED_RE = /'[^']*'|"[^"]*"/g;

function isLogReadingCommand(command: string): boolean {
  if (!LOG_PATH_RE.test(command)) return false;
  const run = splitShellSegments(command)
    .filter(s => !FILE_REDIRECT_RE.test(s) && !isReadOnlySegment(s))
    .map(s => s.replace(QUOTED_RE, ''))
    .join('\n');
  if (RUNS_CODE_RE.test(run)) return false;
  const unquoted = command.replace(QUOTED_RE, '""');
  let readsLog = false;
  for (const match of unquoted.matchAll(READ_COMMAND_RE)) {
    if (LOG_PATH_RE.test(match[0])) readsLog = true;
  }
  if (!readsLog) return false;
  // 同一条命令里先把程序的输出写进日志、再读出来：读到的是这次运行的结果，不是之前的日志
  const runsIntoFile = splitShellSegments(command).some(segment => {
    if (!FILE_REDIRECT_RE.test(segment)) return false;
    const bare = segment.replace(QUOTED_RE, '');
    return RUNS_CODE_RE.test(bare) || SCRIPT_RE.test(segment);
  });
  return !runsIntoFile;
}

/** 这一行报错是不是这条命令里用到的命令（或 shell 自己）报出来的。 */
function reportedByCommands(line: string, names: readonly string[]): boolean {
  const match = line.match(/^(\S+?): /);
  if (!match) return false;
  const name = match[1]!.split('/').pop() ?? '';
  return SHELL_NAMES.has(name) || names.includes(name);
}

function lastNonEmptyLine(text: string, skipExitTrailer = false): string {
  const tail = text.length > 2000 ? text.slice(-2000) : text;
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    // 这些都不是程序的输出：工具框架追加在结尾的退出码（Exited with code N），
    // Python 指示出错位置的 ^^^^ 行，time 命令打印的耗时
    if (line === '' || (skipExitTrailer && /^(?:Exited with code -?\d+|\^+|(?:real|user|sys)\s+\d+m[\d.]+s$)/.test(line))) continue;
    return line;
  }
  return '';
}

/** 输出开头和结尾的几行：命令自己的报错写在开头，构建和测试的结论写在结尾。
 *  结果正文可达十几 MB，只切出结尾一小段，不整段按行拆开。 */
function shellWindowLines(text: string): string[] {
  const headLines = text.slice(0, 2000).split('\n').slice(0, HEAD_LINES);
  const tailLines = (text.length > 4000 ? text.slice(-4000) : text).split('\n').slice(-TAIL_LINES);
  return [...headLines, ...tailLines];
}

/** 输出里的报错迹象。没有返回空数组。 */
export function detectShellSignals(
  text: string,
  options: { readOnlyCommand?: boolean; commandNames?: readonly string[]; logReading?: boolean } = {},
): ShellSignal[] {
  const windowLines = shellWindowLines(text);
  const readOnly = options.readOnlyCommand === true;
  const logReading = options.logReading === true;

  const signals: ShellSignal[] = [];
  for (const line of windowLines) {
    for (const id of ['stderr', 'build', 'test', 'killed'] as const) {
      // 读内容的命令只看 shell 自己的报错；读日志的命令连 shell 报错以外的迹象都不看
      if ((readOnly || logReading) && id !== 'stderr') continue;
      if (signals.some(s => s.id === id)) continue;
      // 读内容的命令：只认这条命令里用到的命令（和 shell 自己）报的错，读出来的内容里同样的字样不算
      if (readOnly && !reportedByCommands(line, options.commandNames ?? [])) continue;
      if (SIGNAL_RES[id].some(re => re.test(line))) {
        signals.push({ id, evidence: truncateEvidence(line.trim()) });
      }
    }
  }

  const last = lastNonEmptyLine(text, true);
  if (!readOnly && !logReading) {
    // BrokenPipeError 不算：输出接到 head 这类命令后面，对方读够了关闭管道，程序写不下去才报错
    if (EXCEPTION_HINT_RE.test(text) && !/BrokenPipeError/.test(last)) {
      if (EXCEPTION_LAST_LINE_RE.test(last) || RUNTIME_ERROR_TAIL_RE.test(last)) {
        signals.push({ id: 'exception', evidence: truncateEvidence(last) });
      } else if (EXCEPTION_FRAME_LINE_RE.test(last)) {
        signals.push({ id: 'exception', evidence: truncateEvidence(last) });
      } else {
        // 异常信息后面还有别的输出：可能是脚本没接住的异常，也可能是脚本自己打印的，只记为疑似
        const framed = shellWindowLines(text).find(line => EXCEPTION_LAST_LINE_RE.test(line.trim()));
        if (framed != null) signals.push({ id: 'traceback', evidence: truncateEvidence(framed.trim()) });
      }
    }
    // 只读取内容的命令不判断退出码：grep 没找到匹配时退出码就是 1，那是查询的正常结果
    if (EXIT_ECHO_RE.test(last)) {
      signals.push({ id: 'exit_status', evidence: truncateEvidence(last) });
    }
  }

  return signals;
}

/** 一条 shell 调用的输出里有哪些报错迹象：按命令是什么决定看哪些迹象。 */
export function shellSignalsOf(resultJson: string, argsJson: string | null | undefined): ShellSignal[] {
  const command = shellCommandOf(argsJson);
  return detectShellSignals(resultJson, {
    readOnlyCommand: command != null && isReadOnlyShellCommand(command),
    commandNames: command == null ? [] : shellCommandNames(command),
    logReading: command != null && isLogReadingCommand(command),
  });
}

export interface ShellSuspect {
  errorType: ToolCallErrorType;
  evidence: string;
  signalIds: ShellSignalId[];
}

function suspectOf(signals: ShellSignal[]): ShellSuspect | null {
  if (signals.length === 0) return null;
  const signalIds = signals.map(s => s.id);
  // 证据取最具体的一条：异常、编译、测试的结论比 shell 的通用报错更能说明问题
  const priority: ShellSignalId[] = ['exception', 'build', 'test', 'killed', 'exit_status', 'traceback', 'stderr'];
  const best = [...signals].sort((a, b) => priority.indexOf(a.id) - priority.indexOf(b.id))[0]!;
  return { errorType: 'suspected', evidence: best.evidence, signalIds };
}

// ---------- 命令结构 ----------
// 输出里有报错，不等于这次调用失败：命令可能已经为报错准备了后路（cd a || cd b），
// 报错的也可能只是 if、while 的判断条件。要看报错的是哪一段命令，这一段出错后命令怎么结束。

/** 用分号或换行分开的一条语句，内部用 && 、|| 或管道连接 */
interface ShellStatement {
  /** 语句里每一段的命令名 */
  names: string[];
  /** 语句里每一段的原文 */
  texts: string[];
  /** 里面有会执行程序并产生输出的命令，不只是读取内容 */
  runnable: boolean;
  /** 用了 ||：前面的命令出错后，接着执行后面的命令 */
  fallback: boolean;
  /** 是 if、elif、while、until 的判断条件，出错是命令预期之内的 */
  condition: boolean;
}

// 程序自己报告的失败：脚本抛出异常、编译报错、进程异常结束、命令打出的退出码不为 0
const PROGRAM_FAILURE_SIGNALS = new Set<ShellSignalId>(['exception', 'build', 'killed', 'exit_status']);

const CONDITION_KEYWORDS = new Set(['if', 'elif', 'while', 'until']);
// 语句开头不是命令的部分：then、do 这些关键字，花括号、括号、取反
const STRUCTURE_PREFIX_RE = /^(?:(?:then|do|else|!|\{|\(|\}|&)\s*)+/;

/** 去掉 here-document 的正文。正文是交给程序看的脚本，里面的分号、换行和 || 不是这条命令的结构。 */
function stripHeredocBodies(command: string): string {
  const kept: string[] = [];
  let endTag: string | null = null;
  for (const line of command.split('\n')) {
    if (endTag != null) {
      if (line.trim() === endTag) endTag = null;
      continue;
    }
    kept.push(line);
    // <<'EOF'、<<"EOF"、<<EOF、<<-EOF；<<< 是 here-string，没有正文
    const match = line.match(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1/);
    if (match != null && !/<<<['"]?\w/.test(line)) endTag = match[2]!;
  }
  return kept.join('\n');
}

function describeStatement(parts: readonly ShellPart[]): ShellStatement {
  const texts = parts.map(part => part.text);
  const head = texts[0]!.trim().replace(LEADING_ASSIGNMENT_RE, '').replace(STRUCTURE_PREFIX_RE, '').match(/^\S+/)?.[0] ?? '';
  return {
    names: texts.map(commandNameOf),
    texts,
    runnable: texts.some(producesOutput),
    fallback: parts.some(part => part.before === '||'),
    condition: CONDITION_KEYWORDS.has(head),
  };
}

/** 把命令拆成语句。 */
export function shellStatementsOf(command: string): ShellStatement[] {
  const statements: ShellStatement[] = [];
  let parts: ShellPart[] = [];
  const flush = () => {
    if (parts.length > 0) statements.push(describeStatement(parts));
    parts = [];
  };
  for (const part of splitShellParts(stripHeredocBodies(command))) {
    if (part.before === ';' || part.before === 'newline') flush();
    parts.push(part);
  }
  flush();
  return statements;
}

/** shell 报错里说的是哪一条命令。
 *  返回 null 表示这一行说不出是哪条命令报的错（或者不是 shell 或命令自己报的错）。
 *  syntax 为 true 表示是 shell 的语法错误：整条命令都不会执行。
 *  name 是出错的命令名；出错的是命令里写的路径（重定向的文件、cd 的目录）时 name 为 null、path 是这个路径。 */
function shellErrorTarget(line: string, command: string, commandNames: readonly string[]): { syntax: boolean; name: string | null; path?: string } | null {
  const match = line.match(/^(\S+?): /);
  if (match == null) return null;
  const reporter = match[1]!.split('/').pop() ?? '';
  if (!SHELL_NAMES.has(reporter)) {
    return commandNames.includes(reporter) ? { syntax: false, name: reporter } : null;
  }
  let rest = line.slice(match[0].length);
  if (/syntax error|unexpected (?:EOF|end of file|end of input)/i.test(rest)) return { syntax: true, name: null };
  // 去掉「第几行」这类说明，后面才是出错的命令
  for (let i = 0; i < 2; i++) rest = rest.replace(/^(?:line \d+|-c|_python):\s*/, '');
  const target = rest.match(/^([\w@%+=.\/-]+): /);
  const name = target?.[1]?.split('/').pop() ?? null;
  if (name != null && commandNames.includes(name)) return { syntax: false, name };
  // shell 打不开命令里写的路径：bash: line 1: /tmp/out.log: Permission denied
  const path = rest.match(/^(\S+): (?:Permission denied|No such file or directory|Is a directory|Not a directory|Read-only file system|File name too long|Disk quota exceeded)\b/);
  if (path != null && command.includes(path[1]!)) return { syntax: false, name: null, path: path[1]! };
  return { syntax: false, name: null };
}

// 异常的类别名说明了原因，这些失败不该由 agent 负责；其余异常都是脚本本身的问题，记为执行失败
const EXCEPTION_CLASS_RES: readonly (readonly [RegExp, ToolCallErrorType])[] = [
  [/\bPermissionError\b|\bAuthenticationException\b|\bHTTPError: HTTP Error (?:401|403)\b/, 'permission'],
  [/\b(?:(?:Read|Connect|Write)Timeout(?:Error|Exception)?\b|Timeout(?:Error|Exception)\b|socket\.timeout\b)/, 'timeout'],
  [/\b(?:ConnectionError|NewConnectionError|ConnectionRefusedError|ConnectionResetError|MaxRetryError|URLError|HTTPError: HTTP Error 5\d\d)\b/, 'server_error'],
];

function exceptionErrorTypeOf(evidence: string): ToolCallErrorType {
  return EXCEPTION_CLASS_RES.find(([re]) => re.test(evidence))?.[1] ?? 'exec_failed';
}

/** shell 或命令报的错属于哪一类。 */
function stderrErrorType(line: string): ToolCallErrorType {
  if (/command not found|: not found|syntax error|unexpected (?:EOF|end of file|end of input)/i.test(line)) return 'shell_syntax';
  if (/Permission denied|Operation not permitted/i.test(line)) return 'permission';
  if (/No such file or directory|cannot access|can't cd to|not a directory|Is a directory/i.test(line)) return 'not_found';
  return 'exec_failed';
}

export interface ShellFailure {
  errorType: ToolCallErrorType;
  evidence: string;
  signalId: ShellSignalId;
}

/** shell 调用根据输出得出的结论。failure 是确定的失败，suspect 是疑似失败，两者不会同时出现。 */
export interface ShellOutcome {
  failure: ShellFailure | null;
  suspect: ShellSuspect | null;
}

/** 从一条 shell 调用的输出里判断成败。
 *
 *  确定的失败要同时满足：报错出自这条命令里的程序（或 shell 自己），并且出错的那段命令没有被兜底：
 *    - 程序自己报告的失败（异常、编译报错、进程异常结束、退出码不为 0）：命令里会执行程序的语句都没有用 ||，
 *      也不是 if、while 的判断条件；
 *    - 命令或 shell 报的错：报错的命令所在的语句都没有用 ||，也不是判断条件。
 *  这条规则对所有来源一样适用，结果带不带退出码，判断出来的结论相同。
 *  其余有报错迹象的情况记为疑似失败。 */
export function shellOutcomeOf(resultJson: string, argsJson: string | null | undefined): ShellOutcome {
  const signals = shellSignalsOf(resultJson, argsJson);
  if (signals.length === 0) return { failure: null, suspect: null };
  const command = shellCommandOf(argsJson);
  const failure = command == null ? null : inferredShellFailure(resultJson, command, signals);
  return { failure, suspect: failure == null ? suspectOf(signals) : null };
}

function inferredShellFailure(resultJson: string, command: string, signals: readonly ShellSignal[]): ShellFailure | null {
  const statements = shellStatementsOf(command);
  const free = (statement: ShellStatement) => !statement.fallback && !statement.condition;

  // 命令或 shell 报的错
  const commandNames = shellCommandNames(command);
  for (const line of shellWindowLines(resultJson)) {
    if (!SIGNAL_RES.stderr.some(re => re.test(line))) continue;
    const target = shellErrorTarget(line, command, commandNames);
    if (target == null) continue;
    if (target.syntax) {
      return { errorType: 'shell_syntax', evidence: truncateEvidence(line.trim()), signalId: 'stderr' };
    }
    const own = target.path != null
      ? statements.filter(statement => statement.texts.some(text => text.includes(target.path!)))
      : statements.filter(statement => target.name != null && statement.names.includes(target.name));
    if (own.length === 0 || own.some(statement => !free(statement))) continue;
    return { errorType: stderrErrorType(line), evidence: truncateEvidence(line.trim()), signalId: 'stderr' };
  }

  // 程序自己报告的失败。只读取内容、只读日志的命令不判断：它输出的是文件里已有的内容
  if (isReadOnlyShellCommand(command) || isLogReadingCommand(command)) return null;
  const runnable = statements.filter(statement => statement.runnable);
  if (runnable.length === 0 || !runnable.every(free)) return null;
  const hit = signals.find(signal => PROGRAM_FAILURE_SIGNALS.has(signal.id));
  if (hit == null) return null;
  return { errorType: hit.id === 'exception' ? exceptionErrorTypeOf(hit.evidence) : 'exec_failed', evidence: hit.evidence, signalId: hit.id };
}
