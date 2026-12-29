// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 上传进行中的进度与取消：
// - 开始上传时生成一个任务 id，随上传请求交给服务端登记
// - 上传期间定时查询这个任务：现在在哪一步、各步用了多久
// - 「取消上传」按任务 id 撤销；服务端在当前这一步可中断的位置（或下一步开始前）停下来，
//   正在进行的上传请求随之以「已取消」结束

import { useEffect, useRef, useState } from 'react'
import { LoaderIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { describeStages, type StageMs } from '@/lib/lake/stage-clock'

export type UploadJobStatus = 'running' | 'done' | 'failed' | 'cancelled'

/** 服务端登记的上传任务状态（见 src/lib/lake/upload-jobs.ts） */
export interface UploadJobView {
  id: string
  kind: 'session' | 'bundle'
  status: UploadJobStatus
  startedAt: number
  finishedAt: number | null
  error: string | null
  current: string | null
  currentLabel: string | null
  stages: StageMs
  elapsedMs: number
}

const POLL_MS = 800

async function postLake(body: Record<string, unknown>): Promise<Response> {
  return fetch('/api/ingest/lake', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export function useUploadTracker() {
  const [job, setJob] = useState<UploadJobView | null>(null)
  const [elapsedMs, setElapsedMs] = useState(0)
  const idRef = useRef<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const stop = () => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null }
  }

  /** 开始跟踪一次上传：返回任务 id（放进上传请求体） */
  const begin = (): string => {
    stop()
    const id = crypto.randomUUID()
    idRef.current = id
    setJob(null)
    setElapsedMs(0)
    const startedAt = Date.now()
    const poll = async () => {
      setElapsedMs(Date.now() - startedAt)
      try {
        const res = await postLake({ action: 'upload-progress', jobId: id })
        if (!res.ok) return
        const data = (await res.json()) as { job: UploadJobView | null }
        if (idRef.current === id && data.job) setJob(data.job)
      } catch {
        // 查不到进度不影响上传本身
      }
    }
    void poll()
    timerRef.current = setInterval(() => { void poll() }, POLL_MS)
    return id
  }

  /** 请求取消；返回任务此刻的状态（已结束的任务取消不了） */
  const cancel = async (): Promise<UploadJobStatus | 'not-found'> => {
    const id = idRef.current
    if (!id) return 'not-found'
    const res = await postLake({ action: 'upload-cancel', jobId: id })
    return ((await res.json()) as { status: UploadJobStatus | 'not-found' }).status
  }

  useEffect(() => stop, [])

  return { job, elapsedMs, begin, stop, cancel }
}

export type UploadTracker = ReturnType<typeof useUploadTracker>

function fmtSeconds(ms: number): string {
  return ms < 60_000 ? `${Math.floor(ms / 1000)} 秒` : `${Math.floor(ms / 60_000)} 分 ${Math.floor((ms % 60_000) / 1000)} 秒`
}

/** 上传进行中显示在表单下方：正在做什么、用了多久、已经完成的步骤，右侧是「取消上传」 */
export function UploadProgressPanel({ tracker }: { tracker: UploadTracker }) {
  const [cancelling, setCancelling] = useState(false)
  const job = tracker.job
  const done = Object.fromEntries(Object.entries(job?.stages ?? {}).filter(([, ms]) => ms > 0))
  const current = job?.currentLabel ?? ''
  return (
    <div data-upload-progress="" className="rounded-xl bg-muted/50 px-3 py-2.5 space-y-1.5">
      <div className="flex items-center gap-2">
        <LoaderIcon className="size-4 animate-spin text-muted-foreground" />
        <span className="text-sm flex-1 min-w-0 truncate" data-upload-stage="">
          {current ? `正在${current}` : '上传中'}
        </span>
        <span className="text-xs text-muted-foreground tabular-nums">{fmtSeconds(tracker.elapsedMs)}</span>
        <Button
          variant="outline"
          size="sm"
          className="h-7 px-2.5 text-xs"
          disabled={cancelling}
          onClick={async () => {
            setCancelling(true)
            const status = await tracker.cancel().catch(() => 'not-found' as const)
            setCancelling(false)
          }}
        >
          取消上传
        </Button>
      </div>
      {Object.keys(done).length > 0 && (
        <p className="text-xs text-muted-foreground truncate" title={describeStages(done)}>
          已完成：{describeStages(done)}
        </p>
      )}
    </div>
  )
}
