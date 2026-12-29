// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 进行中的数据仓上传任务登记：页面上传时带上一个任务 id，上传过程中轮询任务状态
//（现在在哪一步、各步用了多久），点「取消上传」时按任务 id 撤销。
// 登记表放在 sharedState：生产模式下各个路由各自打包一份服务端代码，模块顶部的变量互不相通。

import { sharedState } from '../shared-state';
import type { StageSnapshot } from './stage-clock';

export type UploadJobStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface UploadJob extends StageSnapshot {
  id: string;
  kind: 'session' | 'bundle';
  status: UploadJobStatus;
  startedAt: number;
  finishedAt: number | null;
  /** 失败原因（status = failed 时） */
  error: string | null;
  /** 取消信号，传给上传过程；不发给页面 */
  abort: AbortController;
}

/** 发给页面的任务状态（去掉取消信号） */
export type UploadJobView = Omit<UploadJob, 'abort'>;

interface JobTable {
  jobs: Map<string, UploadJob>;
}

const table = (): JobTable => sharedState('lake-upload-jobs', () => ({ jobs: new Map() }));
const MAX_KEEP = 50;

/** 开始一个上传任务；同一个 id 已经在跑时报错（页面每次上传生成新的 id） */
export function beginUploadJob(id: string, kind: UploadJob['kind']): UploadJob {
  const { jobs } = table();
  const existing = jobs.get(id);
  if (existing?.status === 'running') throw new Error(`上传任务 "${id}" 正在进行`);
  const job: UploadJob = {
    id, kind, status: 'running', startedAt: Date.now(), finishedAt: null, error: null,
    abort: new AbortController(), current: null, currentLabel: null, stages: {}, elapsedMs: 0,
  };
  // 只保留最近的一些任务，避免长时间运行后无限增长
  if (jobs.size >= MAX_KEEP) {
    const oldestFinished = [...jobs.values()].filter(j => j.status !== 'running').sort((a, b) => a.startedAt - b.startedAt)[0];
    if (oldestFinished) jobs.delete(oldestFinished.id);
  }
  jobs.set(id, job);
  return job;
}

export function getUploadJob(id: string): UploadJob | undefined {
  return table().jobs.get(id);
}

export function finishUploadJob(job: UploadJob, status: Exclude<UploadJobStatus, 'running'>, error: string | null = null): void {
  if (job.status !== 'running') return;
  job.status = status;
  job.finishedAt = Date.now();
  job.error = error;
  job.current = null;
  job.currentLabel = null;
}

/** 请求取消：还在进行中的任务发出取消信号，上传在当前这一步可中断的位置（或下一步开始前）停下来。
 *  已经结束的任务返回它的最终状态，调用方据此告诉用户「取消得太晚」。 */
export function cancelUploadJob(id: string): UploadJobStatus | 'not-found' {
  const job = table().jobs.get(id);
  if (!job) return 'not-found';
  if (job.status === 'running') job.abort.abort();
  return job.status;
}

export function uploadJobView(job: UploadJob): UploadJobView {
  const { abort: _abort, ...view } = job;
  return view;
}
