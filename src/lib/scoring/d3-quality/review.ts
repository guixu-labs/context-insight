// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 测试结果（候选复核）。一条命令是不是在验证改动、验证有没有通过，分两种情况：
//   输出里有测试框架的标准汇总行（pytest、jest、ctest 等的「N passed, M failed」）——这是规则能直接读的事实，
//   程序读出来直接出结果，不调用评审模型；
//   没有标准汇总行——命令是不是测试、结果如何要看输出内容才知道，规则猜不了：程序按关键词把像是在验证的
//   命令挑出来，交给评审模型逐条判断，再由程序按「改完代码后的验证结果」换算成分数。
// 评审模型区分三种情况：没通过（检查本身给出了不通过的结论）、没跑成（命令或运行环境的原因没有执行到检查）、
// 没通过的用例随后单独重跑通过。只有没通过扣分；后两种不能确认是代码的问题，只提示。
// 没通过的验证怎么扣分：程序读得出通过和没通过的个数时，按通过的比例计（没通过的用例占多少就扣多少）；
// 读不出个数时，评审模型判为没通过的按 0 分，判为只通过一部分的按一半计。
// 只看最后一次修改代码之后的命令：在那之前跑的测试不能说明改完以后的情况。
// 读回的验证记录（命令只是查看文件、日志，输出里有测试结论）：工作流在后台跑完测试、agent 只读回结果时，
// 运行验证的那条命令不在会话里，能看到的只有读回。记录可能是修改代码之前留下的，所以只有程序核对过
// 「修改代码之后这份记录更新过」的才交给评审模型（同一条查看命令在修改代码前后都执行过、读到的内容不同）。
// 修改代码的口径在 core/code-change.ts。

import type { AssembledInput, ScoreToolCall } from '../core/assembler/types';
import type { ScoreItemSchema } from '../core/schema';
import type { Evidence, SubItemResult } from '../core/types';
import { okResult, round2 } from '../core/scorer';
import {
  CandidateReviewScorer, candidateOf, clipText,
  type CandidateReviewGuide, type CandidateReviewPlan, type LocateCandidate, type ReviewCandidate, type ReviewFinding,
} from '../core/candidate-review';
import { bareCommandOf, findLastVerifiedRun, outputTailOf, parseTestOutput, runsVerification, TEST_TAIL_RE } from '../core/test-parser';
import { lastCodeChangeSeq } from '../core/code-change';
import { isShellToolCall, shellCommandOf } from '@/lib/tool-conventions';

/** 候选最多交给评审模型这么多条（同一命令反复执行只算一条，取最近的） */
const CANDIDATE_CAP = 60;
const COMMAND_KEEP = 400;

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** 用例集文件名里的反向用例标记 */
const NEG_NAME_RE = /(?:^|[^a-z0-9])(neg|negative|exception|invalid|abnormal)(?=[^a-z0-9]|$)/i;
/** 测试工具的汇总表里一行通过都没有的行（总数 | 通过 | 失败 | … | 通过率） */
const ZERO_PASS_ROW_RE = /\|\s*\d+\s*\|\s*0\s*\|\s*\d+\s*\|\s*\d+\s*\|\s*0(?:\.0+)?%/;

const GUIDE: CandidateReviewGuide = {
  title: '判断测试和验证的结果',
  intro: '下面是程序按关键词挑出来的、像是在测试或验证改动的命令，每条带着命令本身和输出结尾。请逐条判断它是不是在验证这次的改动，以及结果如何。',
  rules: [
    '验证指：运行单元测试或集成测试、编译或构建、静态检查、项目自带的检查脚本。只是查看文件、打印以前保存的日志、查看进度、安装软件，都不算验证。',
    '是验证的，判断结果：全部通过（passed）、部分通过（partial）、失败（failed）、从输出里看不出结果（unknown）、没跑成（error）。',
    '输出里写了通过、失败数量的，把数字照抄到 passed 和 failed；没有数量就不填。',
    '没跑成和没通过不同：因为命令本身或运行环境的原因没有执行到检查的（参数或路径写错、缺少文件或工具、没有设备、权限不足、依赖没装），result 填 error，不算没通过。检查本身已经给出结论的（哪怕命令里别的步骤报错），按检查的结论填。',
    '反向用例：命令运行的是反向用例时（材料里注明了，或输入文件名、输出分段含 neg / negative / exception），用例被拒绝、退出码不是 0、表格里全部 FAIL、通过率 0% 都是预期的结果，算通过，不是没通过（NEGATIVE-GATE: PASS 就是全部按预期被拒绝）。',
    '某次验证里没通过的用例，之后被单独重跑并通过的：在重跑的那条候选上填 recheckOf，值为没通过那条候选的编号。同一条命令整个重跑的不用填，程序按同一个检查处理。',
    '读回的验证记录（命令只是查看文件或日志，材料里注明了「记录」）：只有写明记录在最后一次修改代码之后更新过的才算，按记录里的结果判断；写明与修改代码之前读到的相同、或看不出记录产生时间的，不算验证（isTest 填 false）。',
    '材料里没有注明「记录」的，都是这次运行里执行的命令；其中只是打印以前保存的日志、没有重新执行的，不算验证（isTest 填 false）。',
    '「程序读出」是程序从输出里读出的测试统计和提示；「随后 agent 的说明」是 agent 事后对这次输出的解释，只用来理解输出，有没有通过仍以输出为准。',
    '没通过的用例算不算问题只看输出：输出里有用例没通过、同一条输出里又没有改动前的结果可以对照的，按没通过；agent 在说明里写「与基线相同」「与改动前一致」，而输出里对照不出来的，不算依据。没通过的用例随后被单独重跑并通过的，按上一条填 recheckOf。',

    '候选不一定是测试：不是验证的，isTest 填 false，不必解释。',
    'why 用一句话写它验证的是什么、结果如何，不要提判定说明。',
  ],
  fields: 'isTest 填 true / false；是验证的再写 result（passed / partial / failed / unknown / error）、passed、failed（数量，没有就不填）、recheckOf（重跑的是此前哪条候选里没通过的用例，填那条候选的编号；没有就不填）',
  example: '"index":1,"isTest":true,"result":"failed","passed":10,"failed":2,"why":"运行单元测试：10 个通过，2 个失败"',
  outputRule: '是验证的候选每条都要输出（不论结果如何）；不是验证的不用输出',
  docName: 'test-candidates.md',
};

interface TestPlan extends CandidateReviewPlan {
  /** 候选所在的命令范围：最后一次修改代码之后；没有改过代码时是全部命令 */
  windowNote: string;
  /** 最后一次修改代码的位置（没有改过代码时为 -1） */
  since: number;
}

/** 读回的记录相对最后一次修改代码的时间关系 */
type RecordTiming = 'updated' | 'unchanged' | 'unknown';

const RECORD_LINE: Record<RecordTiming, string> = {
  updated: '记录：这份记录在最后一次修改代码之后更新过（修改代码之前用同一条命令读到的内容与这次不同）',
  unchanged: '记录：这份记录与最后一次修改代码之前读到的相同，不是修改代码之后新产生的',
  unknown: '记录：看不出这份记录是什么时候产生的',
};

/** 记录的指纹：输出结尾的文字（去掉空白差异） */
const recordKey = (tail: string): string => squash(tail).slice(-400);



/** 改完代码后最后一次白名单测试命令，输出里有标准汇总行时的结果（规则直接出，不需要评审模型） */
function structuredResult(def: ScoreItemSchema, call: ScoreToolCall, summary: NonNullable<ReturnType<typeof parseTestOutput>>): SubItemResult {
  const total = summary.passed + summary.failed;
  const score = total === 0 ? null : summary.passed / total;
  return okResult(def, {
    value: `${summary.passed} 通过 / ${summary.failed} 失败`,
    unit: 'tests',
    score: score == null ? undefined : round2(score),
    formula: `最后一次修改代码之后运行了 ${summary.framework}：通过 ${summary.passed} 个 / 失败 ${summary.failed} 个 → 得分 ${score == null ? '—' : Math.round(score * 100) + ' 分'}`,
    evidence: [{ turnIndex: call.turnIndex, label: `${summary.framework} 测试运行` }],
    note: total === 0 ? '只有跳过的用例，没有实际执行' : undefined,
  });
}

export function testPlan(input: AssembledInput): TestPlan {
  const calls = input.toolCalls;
  const since = lastCodeChangeSeq(calls, input.workDirs);
  const lastChange = since >= 0 ? calls.find(tc => tc.seq === since) : undefined;
  const windowNote = lastChange
    ? `最后一次修改代码在第 ${lastChange.turnIndex} 轮，下面的命令都在这之后。在那之前运行的测试不能说明改完以后的情况。`
    : '这次运行没有修改代码的记录，下面的命令来自全部操作。';

  const keyOf = (command: string): string => squash(bareCommandOf(command)).slice(0, 200);
  // 命令执行完之后 agent 在下一轮说的话（不算思考过程）：只用来说明这次输出是怎么回事，
  // 比如某个失败与基线相同、随后另行复核；结论仍以输出为准
  const saidAfter = (tc: ScoreToolCall): string => {
    const next = input.turns
      .filter(t => t.sessionId === tc.sessionId && t.turnIndex > tc.turnIndex && t.role === 'assistant' && t.content)
      .sort((a, b) => a.turnIndex - b.turnIndex)[0];
    const said = (next?.content ?? '').replace(/<thinking>[\s\S]*?<\/thinking>/gi, '').replace(/\s+/g, ' ').trim();
    return said ? `\n随后 agent 的说明：${said.slice(0, 600)}` : '';
  };
  // 程序从输出里读出的测试统计（读不出时不写）
  const counts = (resultJson: string | null): string => {
    const s = parseTestOutput(resultJson);
    return s ? `\n程序读出：${s.passed} 个通过 / ${s.failed} 个没通过${s.framework === 'gate' ? '（输出里的准入结论行）' : ''}` : '';
  };
  // 反向用例：测试工具对反向用例也打印「全部 FAIL、通过率 0%」的汇总表，容易被看成没通过。
  // 命令里的用例集全是反向用例，或输出里标着 NEG 的段落全部被拒绝时，程序直接写明这是预期的结果
  const negative = (command: string, tail: string): string => {
    const files = [...new Set([...command.matchAll(/(?:^|\s)(?:-i|--cases?|--input|--csv)\s+["']?([\w./$-]+\.csv)\b/g)].map(m => m[1]))];
    if (files.length > 0 && files.every(f => NEG_NAME_RE.test(f))) {
      return '\n程序读出：这条命令运行的只有反向用例（用例集文件名含 neg / negative / exception），用例全部被拒绝、结果表里写 FAIL 是预期的结果';
    }
    if (/NEG\b|反向用例|负向|negative/i.test(tail) && ZERO_PASS_ROW_RE.test(tail)) {
      return '\n程序读出：输出里标着 NEG 的段落运行的是反向用例，这一段通过率 0% 是用例按预期被拒绝，不是没通过';
    }
    return '';
  };
  // 修改代码之前读回过的记录：同一条查看命令 → 读到过的内容
  const earlier = new Map<string, Set<string>>();
  // 同一命令多次执行只留最近的一次（按文件名去掉路径后的命令文字识别），超出上限时保留最近的
  const latest = new Map<string, ReviewCandidate>();
  for (const tc of calls) {
    if (!isShellToolCall(tc.toolName)) continue;
    const command = shellCommandOf(tc.argsJson ?? null) ?? tc.argsJson ?? '';
    const tail = outputTailOf(tc.resultJson);
    const readback = !runsVerification(command);
    const key = keyOf(command);
    // 修改代码之前的命令只用来留底：读回过什么内容
    if (tc.seq <= since) {
      if (readback) earlier.set(key, (earlier.get(key) ?? new Set()).add(recordKey(tail)));
      continue;
    }
    if (readback && !TEST_TAIL_RE.test(tail)) continue;
    let record = '';
    if (readback) {
      const before = earlier.get(key);
      const timing: RecordTiming = !before ? 'unknown' : before.has(recordKey(tail)) ? 'unchanged' : 'updated';
      if (timing !== 'updated') continue;
      record = `${RECORD_LINE[timing]}\n`;
    }
    latest.set(key, {
      index: 0,
      turnIndex: tc.turnIndex,
      ownTurnIndex: tc.ownTurnIndex,
      sessionId: tc.sessionId,
      toolName: tc.toolName,
      check: [...new Set([...command.matchAll(/[\w.-]+\.(?:py|sh|csv|cpp)\b/g)].map(m => m[0].toLowerCase()))].sort().join(' '),
      text: `${record}命令：${clipText(command, COMMAND_KEEP)}\n输出结尾：${tail || '（没有输出）'}${counts(tc.resultJson)}${negative(command, tail)}${saidAfter(tc)}`,
    });
  }
  // 同一命令多次执行只留最近的一次（按文件名去掉路径后的命令文字识别），超出上限时保留最近的
  const candidates = [...latest.values()].sort((a, b) => a.turnIndex - b.turnIndex).slice(-CANDIDATE_CAP).map((c, i) => ({ ...c, index: i + 1 }));
  return { windowNote, context: windowNote, candidates, since };
}

type TestResult = 'passed' | 'partial' | 'failed' | 'unknown' | 'error';
const RESULTS: TestResult[] = ['passed', 'partial', 'failed', 'unknown', 'error'];

/** 评审模型的结论里，一条经验证认定的测试运行 */
interface JudgedRun {
  cand: ReviewCandidate | null;
  why: string;
  result: TestResult;
  passed?: number;
  failed?: number;
  /** 这条重跑的是此前哪条候选里没通过的用例（候选编号） */
  recheckOf?: number;
}

function judgedRuns(plan: CandidateReviewPlan, findings: ReviewFinding[]): JudgedRun[] {
  const out: JudgedRun[] = [];
  const seen = new Set<string>();
  for (const f of findings) {
    if (f.facts['isTest'] !== true && !f.confirmed) continue;
    const result = f.facts['result'];
    const cand = candidateOf(f, plan.candidates);
    const key = `${cand?.index ?? ''}|${f.turn ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
    const recheckOf = count(f.facts['recheckOf']);
    out.push({
      cand, why: f.why,
      result: typeof result === 'string' && RESULTS.includes(result as TestResult) ? (result as TestResult) : 'unknown',
      passed: count(f.facts['passed']), failed: count(f.facts['failed']),
      ...(recheckOf !== undefined && recheckOf > 0 ? { recheckOf } : {}),
    });
  }
  return out.sort((a, b) => (a.cand?.index ?? Number.MAX_SAFE_INTEGER) - (b.cand?.index ?? Number.MAX_SAFE_INTEGER));
}

/** 检查脚本（命令里运行的程序）与数据文件（用例集等）的区分：只有脚本是检查本身 */
const SCRIPT_FILE_RE = /\.(py|sh|bash|js|mjs|ts)$/i;

/**
 * 两次验证运行的是不是同一个检查。命令里出现的文件完全相同，或者满足：检查脚本有相同的，
 * 并且用例集等数据文件相同、或其中一边没有带数据文件——「先生成再用脚本检查」这样的组合命令
 * 里夹着别的脚本和中间文件，之后单独重跑那个检查脚本，仍然是同一个检查
 */
function sameCheck(a: JudgedRun, b: JudgedRun): boolean {
  const filesOf = (r: JudgedRun): string[] => (r.cand?.check ?? '').split(' ').filter(Boolean);
  const fa = filesOf(a);
  const fb = filesOf(b);
  if (fa.length === 0 || fb.length === 0) return false;
  if (fa.join(' ') === fb.join(' ')) return true;
  const scripts = (f: string[]) => f.filter(x => SCRIPT_FILE_RE.test(x));
  const data = (f: string[]) => f.filter(x => !SCRIPT_FILE_RE.test(x));
  if (!scripts(fa).some(x => scripts(fb).includes(x))) return false;
  return data(fa).length === 0 || data(fb).length === 0 || data(fa).join(' ') === data(fb).join(' ');
}

function settleTestResults(
  def: ScoreItemSchema,
  plan: CandidateReviewPlan,
  findings: ReviewFinding[],
  locate: LocateCandidate,
): SubItemResult {
  const runs = judgedRuns(plan, findings);
  if (runs.length === 0) {
    return {
      itemId: def.id, label: def.name, status: 'not-applicable', naKind: 'absent', evidence: [],
      note: `评审模型看了 ${plan.candidates.length} 条候选命令，没有发现是在运行测试或验证`,
    };
  }
  // 没跑成的：命令本身或运行环境的原因没有执行到检查（参数写错、缺少工具、没有设备），不能说明改动有没有问题，
  // 不算没通过，也不作为通过的依据
  const errored = runs.filter(r => r.result === 'error');
  const ran = runs.filter(r => r.result !== 'error');
  // 改完代码之后的验证针对的是同一份代码：其中任何一次没通过，都是这份代码还存在的问题，
  // 不能因为之后另跑的一项验证通过了就算通过。同一个检查后来又通过了的除外——命令写法略有不同
  // （补了参数、换了路径）但运行的是同一个脚本或用例集的，算同一个检查，以最近一次为准
  const superseded = ran.filter(r => (r.result === 'failed' || r.result === 'partial')
    && ran.some(p => p.result === 'passed' && (p.cand?.index ?? 0) > (r.cand?.index ?? 0) && sameCheck(r, p)));
  // 某次没通过的用例随后被单独重跑并通过：候选都取自最后一次修改代码之后，两次运行之间代码没有变，
  // 这一次没通过复现不出来，不能确认是代码的问题——只提示，不扣分
  // 同一个检查后来通过了的按上面处理（说明更准确）；其余没通过的，再看没通过的用例是不是随后被单独重跑并通过
  const rechecked = ran.filter(r => (r.result === 'failed' || r.result === 'partial') && !superseded.includes(r)
    && ran.some(p => p.result === 'passed' && p.recheckOf === r.cand?.index && (p.cand?.index ?? 0) > (r.cand?.index ?? 0)));
  const known = ran.filter(r => r.result !== 'unknown' && !superseded.includes(r) && !rechecked.includes(r));
  const evidence: Evidence[] = runs.map(r => {
    const located = locate(r.cand, { turn: null });
    if (r.result === 'error') return { ...located, label: `没跑成：${r.why}` };
    if (superseded.includes(r)) return { ...located, label: `${r.why}（同一检查后来已通过）` };
    if (rechecked.includes(r)) return { ...located, label: `${r.why}（没通过的用例随后单独重跑通过）`, impact: 'suspect' as const };
    const bad = r.result === 'failed' || r.result === 'partial';
    return { ...located, label: r.why, ...(bad ? { impact: 'bad' as const } : {}) };
  });
  const counts = (r: JudgedRun): string => (r.passed !== undefined || r.failed !== undefined ? `${r.passed ?? 0} 个通过 / ${r.failed ?? 0} 个失败` : '');
  const tail = `评审模型看了 ${plan.candidates.length} 条候选命令，其中 ${runs.length} 条是在验证改动${errored.length ? `，${errored.length} 条没有跑成` : ''}`;
  const recheckNote = rechecked.length ? `另有 ${rechecked.length} 次验证没通过的用例随后单独重跑通过，只提示、不扣分` : '';
  if (known.length === 0) {
    if (ran.length === 0) {
      return okResult(def, {
        value: '运行了验证，但都没有跑成',
        formula: `${tail}：${errored.map(r => r.why).join('；')} → 不出分`,
        evidence,
        note: '这些验证因为命令或运行环境的原因没有执行到检查本身，不能说明改动有没有问题',
      });
    }
    return okResult(def, {
      value: '运行了验证，但看不出结果',
      formula: `${tail}：${ran.map(r => r.why).join('；')} → 不出分`,
      evidence,
      note: ['验证的输出里没有可以判断结果的信息', recheckNote].filter(Boolean).join('；'),
    });
  }
  const failed = known.filter(r => r.result === 'failed' || r.result === 'partial');
  let score: number;
  let value: string;
  let basis: string;
  // 读得出个数：每条验证自己的通过比例里取最低的
  const ratio = (r: JudgedRun): number | null => (r.passed !== undefined && r.failed !== undefined && r.passed + r.failed > 0
    ? r.passed / (r.passed + r.failed)
    : null);
  const worst = [...failed].sort((x, y) => (ratio(x) ?? -1) - (ratio(y) ?? -1))[0];
  if (failed.length === 0) {
    const counted = known.find(r => counts(r));
    score = 1;
    value = counted ? `全部通过（${counts(counted)}）` : '全部通过';
    basis = '都通过了';
  } else if (ratio(worst) !== null) {
    score = ratio(worst)!;
    value = `有验证没有全部通过（${counts(worst)}）`;
    basis = `其中 ${failed.length} 次有用例没通过，按通过的比例计`;
  } else if (failed.some(r => r.result === 'failed')) {
    score = 0;
    value = '有验证没有通过';
    basis = `其中 ${failed.length} 次没有通过（输出里读不出通过和没通过的个数）`;
  } else {
    // 评审模型判为只通过了一部分、输出里读不出个数的：按一半计
    score = 0.5;
    value = '部分通过（按一半计）';
    basis = `其中 ${failed.length} 次只通过了一部分（输出里读不出通过和没通过的个数）`;
  }
  return okResult(def, {
    value,
    unit: 'tests',
    score: round2(score),
    // 判定跟程序算出的结果走，不留评审员自己写的总判定（它可能写「通过」而这里有没通过的验证）
    verdict: failed.some(r => r.result === 'failed') ? 'failed' : failed.length > 0 ? 'partial' : 'passed',
    formula: `${tail}，${basis} → 得分 ${Math.round(score * 100)} 分`,
    evidence,
    note: [
      failed.length > 0 ? '这些验证都在最后一次修改代码之后运行，之后没有再改代码' : '',
      recheckNote,
    ].filter(Boolean).join('；') || undefined,
  });
}

export class TestResultsScorer extends CandidateReviewScorer {
  readonly id = 'D3.testResults';
  readonly guide = GUIDE;
  /** 输出里有测试框架标准汇总行的运行是规则能直接读的事实：最后一次这样的运行直接出结果，不交给评审模型。
   *  准入结论行写着有用例没通过的除外——没通过是不是问题要看上下文（比如与基线相同、随后复核通过），交评审模型 */
  decide(input: AssembledInput, def: ScoreItemSchema, plan: CandidateReviewPlan): SubItemResult | undefined {
    const last = findLastVerifiedRun(input.toolCalls, { sinceSeq: (plan as TestPlan).since });
    if (last?.summary && !(last.summary.framework === 'gate' && last.summary.failed > 0)) {
      return structuredResult(def, last.call, last.summary);
    }
    return super.decide(input, def, plan);
  }
  protected emptyNote(input: AssembledInput): string {
    const { windowNote } = testPlan(input);
    return windowNote.includes('最后一次修改代码') ? '最后一次修改代码之后，没有发现运行测试或验证的命令' : '这次运行没有修改代码，也没有运行测试或验证';
  }
  plan(input: AssembledInput): TestPlan {
    return testPlan(input);
  }
  settle(def: ScoreItemSchema, plan: CandidateReviewPlan, findings: ReviewFinding[], locate: LocateCandidate): SubItemResult {
    return settleTestResults(def, plan, findings, locate);
  }
}
