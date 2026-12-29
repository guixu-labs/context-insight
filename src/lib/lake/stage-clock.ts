// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 数据湖上传的分阶段计时。
//
// 一次上传要经过导出材料、清洗、准备镜像、检出、拷入、提交、推送好几步，慢的时候
// 只有一个总耗时，看不出时间花在哪一步。StageClock 把每一步单独计时，同时记下
// 「现在在哪一步」：日志和上传结果里带上各阶段的耗时，页面上的进度显示当前阶段。

export type StageMs = Record<string, number>;

/** 阶段名 → 页面和日志里显示的名字 */
export const STAGE_LABEL: Record<string, string> = {
  prepare: '准备',
  lfs: 'LFS 就绪',
  stage: '导出材料',
  annotate: '补写说明',
  govern: '敏感信息清洗',
  scorecard: '读取评分卡',
  mirror: '准备镜像',
  locate: '查找旧位置',
  checkout: '检出目录',
  write: '拷入文件',
  add: '暂存',
  commit: '提交',
  push: '推送',
};

export function stageLabel(stage: string): string {
  return STAGE_LABEL[stage] ?? stage;
}

/** 上传被取消：在某个阶段开始之前发现取消信号，整个上传以此错误结束 */
export class UploadCancelledError extends Error {
  constructor(stage: string) {
    super(`上传已取消（${stageLabel(stage)}之前）`);
    this.name = 'UploadCancelledError';
  }
}

export function isUploadCancelled(err: unknown): boolean {
  return err instanceof UploadCancelledError;
}

/** 进度快照：现在在哪一步、各步用了多久、总共用了多久 */
export interface StageSnapshot {
  current: string | null;
  currentLabel: string | null;
  stages: StageMs;
  elapsedMs: number;
}

export interface StageClockOptions {
  /** 取消信号：每个阶段开始前检查，已取消就不再开始后面的阶段 */
  signal?: AbortSignal;
  /** 进入一个阶段、或一个阶段结束时调用（页面的进度显示据此更新） */
  onChange?: (snapshot: StageSnapshot) => void;
}

export class StageClock {
  private marks: StageMs = {};
  private startedAt = Date.now();
  private currentStage: string | null = null;
  private readonly abortSignal: AbortSignal | undefined;
  private readonly onChange: ((snapshot: StageSnapshot) => void) | undefined;

  constructor(opts: StageClockOptions = {}) {
    this.abortSignal = opts.signal;
    this.onChange = opts.onChange;
  }

  private enter(stage: string): void {
    if (this.abortSignal?.aborted) throw new UploadCancelledError(stage);
    this.currentStage = stage;
    this.notify();
  }

  private leave(stage: string, t: number, previous: string | null): void {
    this.marks[stage] = (this.marks[stage] ?? 0) + Date.now() - t;
    this.currentStage = previous;
    this.notify();
  }

  private notify(): void {
    this.onChange?.(this.snapshot());
  }

  /** 执行一个阶段并记下它的耗时。阶段抛错时耗时照样记下，错误原样抛出 */
  async run<T>(stage: string, fn: () => T | Promise<T>): Promise<T> {
    const previous = this.currentStage;
    this.enter(stage);
    const t = Date.now();
    try {
      return await fn();
    } finally {
      this.leave(stage, t, previous);
    }
  }

  /** 同步版本的 run */
  sync<T>(stage: string, fn: () => T): T {
    const previous = this.currentStage;
    this.enter(stage);
    const t = Date.now();
    try {
      return fn();
    } finally {
      this.leave(stage, t, previous);
    }
  }

  /** 直接记一段已经量好的耗时（阶段内部还要按条件走不同分支、不好整段包起来时用） */
  add(stage: string, ms: number): void {
    if (ms > 0) this.marks[stage] = (this.marks[stage] ?? 0) + ms;
  }

  /** 各阶段的耗时（毫秒）。同名阶段执行过多次时是合计 */
  get stages(): StageMs {
    return { ...this.marks };
  }

  /** 从创建到现在的总耗时 */
  totalMs(): number {
    return Date.now() - this.startedAt;
  }

  /** 取消信号（没有传时为 undefined）：要在阶段内部中途结束的操作（如推送）用它 */
  get signal(): AbortSignal | undefined {
    return this.abortSignal;
  }

  /** 现在在哪个阶段；没有阶段在执行时为 null */
  get current(): string | null {
    return this.currentStage;
  }

  /** 当前阶段的说明文字（「敏感信息清洗」），没有阶段在执行时为 null */
  get currentLabel(): string | null {
    return this.currentStage ? stageLabel(this.currentStage) : null;
  }

  snapshot(): StageSnapshot {
    return { current: this.currentStage, currentLabel: this.currentLabel, stages: this.stages, elapsedMs: this.totalMs() };
  }
}

/** 把各阶段耗时排成一句话（按执行的先后），日志和结果说明里用 */
export function describeStages(stages: StageMs): string {
  const parts = Object.entries(stages).map(([k, ms]) => `${stageLabel(k)} ${formatMs(ms)}`);
  return parts.length === 0 ? '（没有记录到阶段）' : parts.join('、');
}

/** 一句话说清一次上传的时间花在哪：总共多久，其中最慢的三步各多久 */
export function summarizeStages(stages: StageMs, top = 3): string {
  const entries = Object.entries(stages).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return '';
  const total = entries.reduce((sum, [, ms]) => sum + ms, 0);
  const slowest = entries.slice(0, top).map(([k, ms]) => `${stageLabel(k)} ${formatMs(ms)}`).join('、');
  return `用时 ${formatMs(total)}，其中 ${slowest}`;
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}
