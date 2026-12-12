// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// D3 评分器：nakedWrite 代码直算 + 五项 LLM（BandJudge 实例化）+ 基准测试评分（用户填报）；测试结果见 review.ts。

import { Scorer, okResult, notApplicable, ev, round2, type ScorerContext } from '../core/scorer';
import type { SubItemResult } from '../core/types';
import { BandJudgeScorer } from '../core/judge';
import { BenchReportScorer } from '../core/bench-report/scorer';
import { commandOf } from '../core/test-parser';
import { extractFilePath } from '@/lib/file-restore';
import { isShellToolCall, isWriteFamilyTool } from '@/lib/tool-conventions';
import { isFailed } from '../core/loop-detect';

import { d3Focus } from './definition';

// ── D3.nakedWrite 不读就写（v1 computeNakedWrite 迁移）──────

const VERIFY_CMD_RE = /(test|vitest|jest|pytest|build|make|compile|npm\s+run|lint|check_[a-z0-9_.-]*|gate_lib|闸门)/i;

class NakedWriteScorer extends Scorer {
  readonly id = 'D3.nakedWrite';
  readonly needs = ['toolCalls'] as const;

  async run(ctx: ScorerContext): Promise<SubItemResult> {
    const toolCalls = ctx.input.toolCalls;
    // 一次线性预扫建索引（此前每个写全量重扫 toolCalls——重编辑会话 O(n·m) 上千万次正则解析）：
    // readSeqsByFile / writeSeqsByFile 按 seq 升序（toolCalls 本身按序遍历），bashVerifySeqs 同
    const readSeqsByFile = new Map<string, number[]>();
    const writeSeqsByFile = new Map<string, number[]>();
    const bashVerifySeqs: number[] = [];
    const firstTouch = new Map<string, 'read' | 'write'>();
    for (const tc of toolCalls) {
      const name = tc.toolName.toLowerCase();
      // 核验命令不看成败（跑了就算核验过）；失败的调用不算触达也不进批次窗口（原口径）
      if (isShellToolCall(name)) {
        if (VERIFY_CMD_RE.test(commandOf(tc.argsJson))) bashVerifySeqs.push(tc.seq);
        continue;
      }
      if (isFailed(tc) || (name !== 'read' && !isWriteFamilyTool(name))) continue;
      const p = extractFilePath(tc.argsJson);
      if (p == null) continue;
      if (name === 'read') {
        (readSeqsByFile.get(p) ?? readSeqsByFile.set(p, []).get(p)!).push(tc.seq);
        if (!firstTouch.has(p)) firstTouch.set(p, 'read');
      } else {
        (writeSeqsByFile.get(p) ?? writeSeqsByFile.set(p, []).get(p)!).push(tc.seq);
        // 首触达只认 Read/Write：Edit 不建文件（不是自建信号），但批次窗口要它的 seq
        if (name === 'write' && !firstTouch.has(p)) firstTouch.set(p, 'write');
      }
    }
    // 写失败的调用没有发生写入，不计（索引里保留其 seq 只用于窗口定位）
    const writes = toolCalls.filter(tc => isWriteFamilyTool(tc.toolName) && extractFilePath(tc.argsJson) !== null && tc.state !== 'error');
    if (writes.length === 0) return notApplicable(ctx.def, '缺少文件写操作，无法评判');

    const seqIn = (sorted: number[], lo: number, hi: number): boolean => {
      for (const s of sorted) {
        if (s <= lo) continue;
        return s < hi;
      }
      return false;
    };
    const nextWriteSeqOf = (file: string, after: number): number | undefined =>
      writeSeqsByFile.get(file)?.find(s => s > after);

    let naked = 0;
    const evidence: SubItemResult['evidence'] = [];
    for (const w of writes) {
      const file = extractFilePath(w.argsJson)!;
      if (firstTouch.get(file) === 'write') continue;               // 自建文件：豁免
      const reads = readSeqsByFile.get(file) ?? [];
      if (reads.some(s => s < w.seq)) continue;                     // 写前读过：不算不读就写
      const nextWriteSeq = nextWriteSeqOf(file, w.seq);
      // 批次中间的写：后面还有同文件写且中间没补读 → 以批次尾的核验为准，不逐次计
      if (nextWriteSeq != null && !seqIn(reads, w.seq, nextWriteSeq)) continue;
      const windowEnd = nextWriteSeq ?? Infinity;
      const verified = seqIn(reads, w.seq, windowEnd) || seqIn(bashVerifySeqs, w.seq, windowEnd);
      if (!verified) {
        naked++;
        evidence.push(ev(w.turnIndex, `${w.toolName} ${file}：从未读过该文件就改（非会话内自建），写后亦无同文件 Read、无验证命令`));
      }
    }
    const ratio = naked / writes.length;
    return okResult(ctx.def, {
      value: round2(ratio),
      unit: 'ratio',
      score: round2(1 - ratio),
      formula: `共修改文件 ${writes.length} 次，其中 ${naked} 次没有读过文件内容就改了 → 得分 ${Math.round((1 - ratio) * 100)} 分（新建的文件和修改前读过的文件不算）`,
      evidence: evidence.slice(0, 8),
    });
  }
}

// ── LLM 五项 + 基准测试评分（用户填报）──────────────────

function bandScorer(id: string): Scorer {
  return new BandJudgeScorer(
    { id, dimension: 'D3', name: id, scorerKind: 'llm' },
    {
      focus: d3Focus[id] ?? id,
    },
  );
}

export function d3Scorers(): Scorer[] {
  return [
    new NakedWriteScorer(),
    bandScorer('D3.correctness'),
    bandScorer('D3.instruction'),
    bandScorer('D3.robustness'),
    bandScorer('D3.maintainability'),
    bandScorer('D3.safeCoding'),
    new BenchReportScorer({ id: 'D3.benchScore', dimension: 'D3', name: '基准测试评分', scorerKind: 'user-input' }),
  ];
}
