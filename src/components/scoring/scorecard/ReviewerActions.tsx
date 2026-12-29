// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See the LICENSE in the root of the software repository for the full text of the License.

'use client';

// 评审入口（会话卡与 run 卡共用）：评审器二选一（Mate Agent 默认·推荐）+「运行评审」。
// 上次评审有维度没评成时，主按钮改成只补评这几个维度，旁边另给「全部重评」。

import { BotIcon, LoaderIcon, PlayIcon, SparklesIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { ReviewRunApi } from './useReviewRun';

const REVIEWERS = [['mate', '本机 Agent'], ['llm', '直连模型']] as const;
const REVIEWER_TITLE: Record<ReviewRunApi['reviewer'], string> = {
  mate: '让本机的 Claude Code 或 opencode 读取这次运行的原始记录来评审（推荐：看到的材料更完整，能核对工具返回的结果）',
  llm: '直接调用已配置的模型来评审（需要先在设置里配置模型）',
};

export function ReviewerActions({ review, disabled = false, incomplete = [], incompleteLabels = [] }: {
  review: ReviewRunApi;
  disabled?: boolean;
  /** 上次评审没评成的维度（id）；为空时就是一次完整的评审 */
  incomplete?: string[];
  /** 上面这些维度的名字，提示文字里用 */
  incompleteLabels?: string[];
}) {
  const locked = disabled || review.run != null;
  // 只有本机 Agent 支持只补评几个维度；直连模型每次都是整次评审
  const supplement = review.reviewer === 'mate' && incomplete.length > 0;
  return (
    <>
      <div className="flex items-center rounded-full bg-muted p-0.5" role="radiogroup" aria-label="评审方式（二选一）">
        {REVIEWERS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="radio"
            aria-checked={review.reviewer === key}
            disabled={locked}
            onClick={() => review.setReviewer(key)}
            title={REVIEWER_TITLE[key]}
            className={`inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-xs transition-colors disabled:opacity-50 ${review.reviewer === key ? 'bg-card font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
          >
            {key === 'mate' ? <BotIcon className="size-3.5" /> : <SparklesIcon className="size-3.5" />}
            {label}
            {key === 'mate' && <span className="rounded-full bg-emerald-500/15 px-1.5 py-px text-[10px] leading-none text-emerald-600 dark:text-emerald-400">推荐</span>}
          </button>
        ))}
      </div>
      {review.reviewer === 'mate' && review.mateTools.length > 0 && (
        <select
          value={review.mateTool}
          onChange={e => review.setMateTool(e.target.value)}
          disabled={locked}
          className="h-8 rounded-full border border-border bg-card px-3 text-xs text-foreground disabled:opacity-50"
          title="选择用哪个本机工具来评审"
        >
          {review.mateTools.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
      )}
      <Button
        size="sm"
        className="h-8 gap-1.5 rounded-full px-4 text-[13px]"
        onClick={() => void review.start()}
        disabled={locked || (review.reviewer === 'mate' && review.mateTools.length === 0)}
        title={supplement
          ? `上次评审有 ${incomplete.length} 个维度没拿到结论（${incompleteLabels.join('、')}）：这次只重评这几个维度，其余维度沿用已有的结论`
          : review.reviewer === 'mate' ? '用本机 Agent 评审（推荐）' : '重新计算全部评分并调用模型评审（需要先配置模型）；两种方式选一种，后运行的会覆盖先运行的'}
      >
        {review.run != null ? <LoaderIcon className="size-3.5 animate-spin" /> : <PlayIcon className="size-3.5" />}
        {supplement ? `重评没评成的 ${incomplete.length} 个维度` : '运行评审'}
      </Button>
      {supplement && (
        <Button
          variant="ghost"
          size="sm"
          className="h-8 rounded-full px-3 text-[13px]"
          onClick={() => void review.start({ dimensions: undefined })}
          disabled={locked}
          title="所有维度从头评审（耗时长；已有的评审结论会被这次的结果替换）"
        >
          全部重评
        </Button>
      )}
    </>
  );
}
