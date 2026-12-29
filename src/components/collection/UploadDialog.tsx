// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

'use client'

// 统一上传弹窗（design: docs/design/unified-workbench/design.md §4 刀3）。
// kind 参数化合并旧 UploadToLakeDialog（会话）与 UploadBundleDialog（run）；
// 刀3 后 run 上传表单与会话对齐——范式目录 / 提交人 / 内容描述 / 任务结果
// 结果同款必选项（共享表单件 UploadFormFields，双通路视觉与校验锁步）：
// - 会话体：预填首问/会话用户 + baseline 勾选，凭据预检 + 引导弹窗，成功即关
// - run 体：预填 run 名称 + 包内结果视图（unchanged/成员数/缺正文警告），
//   有缺正文告警驻留明细、干净成功即关；统一布局（目录即目录）——范式目录 =
//   物理落点 <范式>/<runId>/，会话与 run 都可上传至任意顶层目录
// 上传 action 走 registry（kind 分发事实单点）。受控组件——open/onOpenChange
// 由调用方管理，上传开始与结果经 onUploadStart/onResult 回调交还调用方（列表
// 行状态图标等）。结果提示统一在组件内经 NoticeHud 弹出（全路径一致，调用方
// 无需各自接反馈）：弹窗版面固定——变长的结果内容（失败原因 / 缺正文清单）
// 一律不进弹窗，进需确认卡。取代旧双弹窗（刀3 退役）。

import { useEffect, useState } from 'react'

import { BAY_NAME } from '@/lib/branding'
import { summarizeStages, type StageMs } from '@/lib/lake/stage-clock'
import { UploadProgressPanel, useUploadTracker } from './upload-progress'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { LakeTokenDialog } from '@/components/LakeTokenDialog'
import { notifyError, notifyNotice } from '@/components/NoticeHud'
import {
  findStoredAuthEntry,
  isCredentialErrorCode,
  serverLakeConfigStatus,
  type LakeTokenReason,
  type StoredRemoteInfo,
} from '@/lib/lake-token-prompt'
import { ASSET_KINDS } from '@/lib/collection/registry'
import { LoaderIcon } from 'lucide-react'

export interface UploadSessionTarget {
  taskId: string
  query?: string | null
  framework?: string | null
  model?: string | null
  startTime?: string | null
  endTime?: string | null
  sourcePath?: string | null
  user?: string | null
}

export interface UploadRunTarget {
  runId: string
  runName: string | null
}

export type UploadTarget = UploadSessionTarget | UploadRunTarget

/** 上传结果里的各阶段耗时 → 成功提示副文里的一句话（接口没带各阶段耗时时返回空串） */
function stageSummary(data: { stages?: unknown }): string {
  if (!data.stages || typeof data.stages !== 'object') return ''
  const stages: StageMs = {}
  for (const [stage, ms] of Object.entries(data.stages)) if (typeof ms === 'number') stages[stage] = ms
  return summarizeStages(stages)
}

/** 统一上传结果（会话/run 双通路同款）：warnings = 上传成功但缺正文等软提示 */
export interface UploadOutcome {
  ok: boolean
  message?: string | null
  warnings?: string[]
}

interface UploadDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  kind: 'session' | 'run'
  target: UploadTarget | null
  onUploadStart?: () => void
  onResult?: (outcome: UploadOutcome) => void
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  // `new Date` 对非法字符串不 throw，只产 Invalid Date（getTime() 得 NaN）；
  // try/catch 拦不住，必须显式 NaN 兜底返回原串（否则渲染 NaN/NaN NaN:NaN）
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hour = String(d.getHours()).padStart(2, '0')
  const minute = String(d.getMinutes()).padStart(2, '0')
  return `${month}/${day} ${hour}:${minute}`
}

// 提交信息组装：提交人（独立输入框唯一事实源）+ 内容描述（选填，空则省略
// 该行）+ 溯源上下文（日志路径/备注，自动附加）。后端网关从首行「提交人:」提取。
function buildUploadDescription(target: UploadSessionTarget, submitter: string, contentDesc: string): string {
  const model = target.model ?? ''
  const timeRange = `${formatTime(target.startTime)} → ${formatTime(target.endTime)}`
  const framework = target.framework ?? ''
  const sourcePath = target.sourcePath ?? ''
  const context = `日志路径:${sourcePath ? ' ' + sourcePath : ' taskId ' + target.taskId + ', 框架 ' + framework}
备注: 模型 ${model}, 时间 ${timeRange}`
  const descLine = contentDesc.trim() ? `内容描述: ${contentDesc.trim()}\n` : ''
  return `提交人: ${submitter.trim()}
${descLine}${context}`
}

// ── 共享表单件（会话/run 双通路同款：范式目录 + 提交人 + 内容描述 + 任务结果）──

interface ParadigmDirsState {
  dirs: string[]
  loading: boolean
  error: string | null
}

/** 范式目录下拉数据源（打开即拉，双通路共享单源）：全仓顶层目录即范式
 *  注册表；根级会话目录（缺省上传位，<sid>/ 形态）不进下拉——统一布局下
 *  会话与 bundle 都可上传至任意顶层目录（目录即目录，不按资产类型分区）。 */
function useParadigmDirs(open: boolean): ParadigmDirsState & { reload: () => void } {
  const [state, setState] = useState<ParadigmDirsState>({ dirs: [], loading: false, error: null })
  // 重载序号：打开沿之外的第二触发源（配置保存后刷新 / 手动重试）
  const [reloadSeq, setReloadSeq] = useState(0)
  // 打开或重载即重置（render-phase prop 变化模式）：清目录 + 置 loading，
  // 拉取结果由 effect 异步落——避免 effect 体内同步 setState 的级联渲染
  const [seen, setSeen] = useState({ open: false, seq: 0 })
  if (open !== seen.open || reloadSeq !== seen.seq) {
    setSeen({ open, seq: reloadSeq })
    if (open) setState({ dirs: [], loading: true, error: null })
  }
  useEffect(() => {
    if (!open) return
    let active = true
    fetch('/api/ingest/lake', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: ASSET_KINDS.session.lakeListAction }),
    })
      .then(res => res.json().then(data => ({ ok: res.ok, data })))
      .then(({ ok, data }) => {
        if (!ok) throw new Error(data.error ?? 'Failed to list paradigm dirs')
        const rootFolders = new Set(((data.sessions ?? []) as Array<{ sid: string; paradigm: string | null; recording?: string }>).filter(s => !s.paradigm).map(s => s.sid + (s.recording === 'native' ? '.native' : '')))
        const dirs = ((data.dirs ?? []) as string[]).filter(d => !rootFolders.has(d))
        if (!active) return
        setState({ dirs, loading: false, error: dirs.length === 0 ? '数据仓暂无范式目录：请先在数据仓新建顶层目录' : null })
      })
      .catch(() => { if (active) setState({ dirs: [], loading: false, error: '范式目录列表加载失败，请重试' }) })
    return () => { active = false }
  }, [open, reloadSeq])
  return { ...state, reload: () => setReloadSeq(s => s + 1) }
}

/** 凭据预检（双通路共享）：打开即检服务端配置远端——未配置直接弹引导
 *  （配置先行：无远端则范式列表拉不到、上传按钮被门禁锁死，先配置再填表）；
 *  已配置但缺凭据同样弹引导（免填完表单才在提交时撞 no-credentials）。
 *  弹窗续流由 flow 区分：open-precheck（打开沿/手动重试触发）保存后重载
 *  范式列表；submit-retry（提交时安全网）保存后自动续传。 */
type TokenPromptFlow = 'open-precheck' | 'submit-retry'

function useCredentialPrecheck(open: boolean) {
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false)
  const [tokenReason, setTokenReason] = useState<LakeTokenReason>('no-credentials')
  const [tokenFlow, setTokenFlow] = useState<TokenPromptFlow>('open-precheck')
  const [checkSeq, setCheckSeq] = useState(0)
  useEffect(() => {
    if (!open) return
    let active = true
    void (async () => {
      try {
        const st = await serverLakeConfigStatus()
        if (!active) return
        if (!st.configured) {
          setTokenReason('unconfigured')
          setTokenFlow('open-precheck')
          setTokenDialogOpen(true)
          return
        }
        const res = await fetch('/api/settings/lake-auth')
        const data = await res.json() as { remotes?: StoredRemoteInfo[] }
        if (!active) return
        if (!findStoredAuthEntry(data.remotes ?? [], st.address)) {
          setTokenReason('no-credentials')
          setTokenFlow('open-precheck')
          setTokenDialogOpen(true)
        }
      } catch { /* 状态读取失败不阻塞上传弹窗 */ }
    })()
    return () => { active = false }
  }, [open, checkSeq])
  return {
    tokenDialogOpen, setTokenDialogOpen, tokenReason, setTokenReason, tokenFlow, setTokenFlow,
    recheck: () => setCheckSeq(s => s + 1),
  }
}

/** 上传表单状态（双通路共享）：打开即重置 + 预填——render-phase prop 变化
 *  模式（https://react.dev/learn/you-might-not-need-an-effect），替代在
 *  effect 里同步 setState（react-hooks 规则禁止，会触发级联渲染） */
function useUploadForm(open: boolean, prefill: { desc?: string; submitter?: string } | null) {
  const [contentDesc, setContentDesc] = useState('')
  const [submitter, setSubmitter] = useState('')
  const [submitterTouched, setSubmitterTouched] = useState(false)
  const [category, setCategory] = useState('')
  const [baseline, setBaseline] = useState(false)
  // 任务结果标注（随 meta 入仓，数据仓列表"任务结果"列展示）：
  // Web UI 必选（成功/失败，未选禁用上传）；'' 仅作初始未选态。数据层仍允许
  // 缺省（CLI 上传/历史数据 → 列表显示 —）
  const [opGen, setOpGen] = useState<'' | 'success' | 'failure'>('')
  const paradigm = useParadigmDirs(open)

  const [wasOpen, setWasOpen] = useState(false)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setContentDesc(prefill?.desc ?? '')
      setSubmitter(prefill?.submitter ?? '')
      setSubmitterTouched(false)
      setCategory('')
      setBaseline(false)
      setOpGen('')
    }
  }
  return {
    contentDesc, setContentDesc,
    submitter, setSubmitter, submitterTouched, setSubmitterTouched,
    category, setCategory,
    baseline, setBaseline,
    opGen, setOpGen,
    paradigm,
  }
}

type UploadForm = ReturnType<typeof useUploadForm>

/** 共享表单（会话/run 双通路同款字段与校验）：范式目录* / 提交人* / 内容描述 /
 *  任务结果*；baseline 勾选为会话专有（范式基准会话，位置即身份）。 */
function UploadFormFields({ form, withBaseline, descPlaceholder, disabled, onRetry }: {
  form: UploadForm
  withBaseline?: boolean
  descPlaceholder?: string
  disabled?: boolean
  onRetry?: () => void
}) {
  return (
    <>
      <div className="space-y-1.5">
        <label className="text-sm font-medium">
          范式目录 <span className="text-red-500">*</span>
        </label>
        <select
          className="w-full text-sm px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-ring/30"
          value={form.category}
          onChange={(e) => form.setCategory(e.target.value)}
          disabled={form.paradigm.loading || disabled}
        >
          <option value="" disabled>
            {form.paradigm.loading ? '加载范式目录中…' : '请选择范式目录'}
          </option>
          {form.paradigm.dirs.map(d => (
            <option key={d} value={d}>{d}</option>
          ))}
        </select>
        {form.paradigm.error && (
          <p className="text-xs text-red-500">
            {form.paradigm.error}
            {!form.paradigm.loading && onRetry && (
              <button
                type="button"
                className="ml-2 underline underline-offset-2 hover:opacity-80"
                onClick={onRetry}
              >
                重试
              </button>
            )}
          </p>
        )}
        {withBaseline && (
          <label
            className={
              form.category
                ? 'flex items-center gap-2 pt-0.5 cursor-pointer select-none transition-opacity'
                : 'flex items-center gap-2 pt-0.5 select-none opacity-60'
            }
          >
            <Checkbox
              checked={form.baseline}
              onCheckedChange={(v) => form.setBaseline(v === true)}
              disabled={!form.category}
              className="cursor-pointer"
            />
            <span className="text-xs text-muted-foreground">
              设为该范式 baseline 会话（<code>{form.category}/baseline/</code>，原 baseline 移回普通目录）
            </span>
          </label>
        )}
      </div>
      <div className="space-y-1.5">
        <label className="text-sm font-medium">
          提交人 <span className="text-red-500">*</span>
        </label>
        <input
          className="w-full text-sm px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-ring/30"
          placeholder="必填：真实姓名或账号"
          value={form.submitter}
          onChange={(e) => { form.setSubmitter(e.target.value); form.setSubmitterTouched(true); }}
          disabled={disabled}
        />
        {form.submitterTouched && !form.submitter.trim() && (
          <p className="text-xs text-red-500">提交人不能为空</p>
        )}
      </div>
      <div className="space-y-1.5">
        <label className="text-sm font-medium">内容描述</label>
        <textarea
          className="w-full min-h-[120px] max-h-64 text-sm px-3 py-2 border rounded-md bg-background resize-y overflow-y-auto focus:outline-none focus:ring-2 focus:ring-ring/30"
          placeholder={descPlaceholder}
          value={form.contentDesc}
          onChange={(e) => form.setContentDesc(e.target.value)}
          disabled={disabled}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <label className="text-sm font-medium shrink-0">
          任务结果 <span className="text-red-500">*</span>
        </label>
        <div className="flex gap-1 rounded-lg border bg-muted/40 p-1">
          {([
            { v: 'success' as const, label: '成功' },
            { v: 'failure' as const, label: '失败' },
          ]).map(o => {
            const active = form.opGen === o.v
            return (
              <Button
                key={o.v}
                variant="ghost"
                size="sm"
                className={
                  o.v === 'success'
                    ? 'h-6 px-3 text-xs' + (active ? ' bg-emerald-600 hover:bg-emerald-600 text-white' : ' text-muted-foreground')
                    : 'h-6 px-3 text-xs' + (active ? ' bg-red-600 hover:bg-red-600 text-white' : ' text-muted-foreground')
                }
                onClick={() => form.setOpGen(active ? '' : o.v)}
                disabled={disabled}
              >
                {o.label}
              </Button>
            )
          })}
        </div>
      </div>
    </>
  )
}

// 上传按钮统一必选门：提交人 + 范式目录 + 任务结果（会话/run 同款）
function uploadGate(form: UploadForm, uploading: boolean): boolean {
  return uploading || !form.submitter.trim() || form.opGen === '' || (!form.category || form.paradigm.dirs.length === 0)
}

function SessionUploadBody({ open, onOpenChange, target, onUploadStart, onResult }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  target: UploadSessionTarget | null
  onUploadStart?: () => void
  onResult?: (outcome: UploadOutcome) => void
}) {
  const form = useUploadForm(open, target ? { desc: (target.query ?? '').trim(), submitter: (target.user ?? '').trim() } : null)
  const [uploading, setUploading] = useState(false)
  const tracker = useUploadTracker()
  const cred = useCredentialPrecheck(open)

  // 同步上传原生会话（仅捕获行显示）：勾选即预检（native-preview 只读探测），
  // 上传时随捕获行一起落 <sid>.native/（codex 原生 sid 不同，以响应为准）
  const [withNative, setWithNative] = useState(false)
  const [nativePreview, setNativePreview] = useState<{ loading: boolean; found?: boolean; origin?: 'db' | 'disk'; reason?: string } | null>(null)
  const [nativeWasOpen, setNativeWasOpen] = useState(false)
  if (open !== nativeWasOpen) {
    setNativeWasOpen(open)
    if (open) {
      setWithNative(false)
      setNativePreview(null)
    }
  }

  // 勾选「同步上传原生会话」→ 只读预检（DB 直查 + 本机磁盘发现），结果即时
  // 呈现：找到（已导入/本机文件）或未找到（白话原因），用户上传前心里有数
  function handleToggleNative(checked: boolean) {
    setWithNative(checked)
    setNativePreview(null)
    if (!checked || !target) return
    setNativePreview({ loading: true })
    fetch('/api/ingest/lake', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'native-preview', taskId: target.taskId, framework: target.framework ?? undefined }),
    })
      .then(res => res.json().then(data => ({ ok: res.ok, data })))
      .then(({ ok, data }) => {
        const r = (data as { resolution?: { status?: string; origin?: 'db' | 'disk'; reason?: string } })?.resolution
        if (!ok || !r || r.status !== 'found') {
          setNativePreview({ loading: false, found: false, reason: r?.reason ?? (ok ? '未找到原生会话' : String((data as { error?: string }).error ?? '预检失败')) })
          return
        }
        setNativePreview({ loading: false, found: true, origin: r.origin })
      })
      .catch(() => setNativePreview({ loading: false, found: false, reason: '预检失败：网络错误' }))
  }

  async function handleUpload() {
    if (!target) return
    // 未配置预检（与 ImportDialog 同款）：服务端 ~/.context-bay/config.json 未配 →
    // 弹引导；已配则请求不带 config（服务端单源解析）
    const server = await serverLakeConfigStatus()
    if (!server.configured) {
      cred.setTokenReason('unconfigured')
      cred.setTokenFlow('submit-retry')
      cred.setTokenDialogOpen(true)
      return
    }
    setUploading(true)
    onUploadStart?.()
    const jobId = tracker.begin()
    try {
      const res = await fetch('/api/ingest/lake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: ASSET_KINDS.session.lakeUploadAction,
          jobId,
          taskId: target.taskId,
          // 同 sid 双行（方案一）消歧：不带 framework 裸 taskId 会上传另一行
          framework: target.framework ?? undefined,
          description: buildUploadDescription(target, form.submitter, form.contentDesc),
          ...(form.category ? { category: form.category, ...(form.baseline ? { baseline: true } : {}) } : {}),
          ...(form.opGen ? { opGen: form.opGen } : {}),
          ...(withNative ? { withNative: true } : {}),
        }),
      })
      const data = await res.json()
      // 凭据类错误（无凭据/鉴权失败/无权限）：弹引导配置弹窗（免绕道设置页），
      // 文案仍随结果回调给调用方展示
      let message = res.ok ? undefined : String(data.error ?? 'Upload failed')
      if (!res.ok && isCredentialErrorCode(data.code)) {
        message = `${message} —— 请在弹窗中配置凭据后重试`
        cred.setTokenReason(data.code)
        cred.setTokenFlow('submit-retry')
        cred.setTokenDialogOpen(true)
      }
      if (res.ok) {
        onResult?.({ ok: true, message })
        onOpenChange(false)
      } else {
        // 用户点了「取消上传」：不是失败
        if ((data as { cancelled?: boolean }).cancelled) {
          notifyNotice({ tone: 'warning', title: '上传已取消', description: '已经推送到数据仓的内容不会撤回' })
          onResult?.({ ok: false, message: null })
          return
        }
        // 失败：报错卡承载原因（弹窗留着，表单原样可重试）
        notifyError('上传失败', message ?? '未知错误')
        onResult?.({ ok: false, message })
        return
      }
      // 原生会话同步结果独立呈现（捕获行已上传成功，原生结果不影响 ok）：
      // 未找到 = 上传前预检已提示过的预期结果，瞬态确认；上传失败 = 报错内容，
      // 需确认卡承载——不许一闪而过
      const native = (data as { native?: { status?: string; reason?: string } })?.native
      if (native?.status === 'failed') {
        notifyNotice({
          tone: 'warning',
          ack: true,
          title: `捕获已上传到 ${BAY_NAME}，原生会话上传失败`,
          description: '捕获行已入库，原生会话未同步',
          detail: native.reason ?? null,
          detailLabel: '失败原因',
        })
      } else {
        notifyNotice({
          tone: 'success',
          title: `已上传到 ${BAY_NAME}`,
          description: [
            native?.status === 'not-found' ? `原生会话未找到：${native.reason ?? '未知原因'}` : native?.status === 'uploaded' ? '原生会话已同步上传' : '',
            stageSummary(data),
          ].filter(Boolean).join('；') || null,
        })
      }
    } catch {
      notifyError('上传失败', '网络错误')
      onResult?.({ ok: false, message: 'Upload failed: network error' })
    } finally {
      tracker.stop()
      setUploading(false)
    }
  }

  const isProxyTarget = (target?.framework ?? '').endsWith('-proxy')

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v || !uploading) onOpenChange(v) }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>上传到 {BAY_NAME}</DialogTitle>
          <DialogDescription>会话经数据治理后上传至数据仓，可随时重新导入</DialogDescription>
        </DialogHeader>
        <UploadFormFields
          form={form}
          withBaseline
          descPlaceholder="选填，预填会话首问，可修改"
          disabled={uploading}
          onRetry={() => { cred.recheck(); form.paradigm.reload() }}
        />
        {isProxyTarget && (
          <div className="space-y-1.5">
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <Checkbox
                checked={withNative}
                onCheckedChange={(v) => handleToggleNative(v === true)}
                disabled={uploading}
                className="cursor-pointer"
              />
              <span className="text-xs text-muted-foreground">
                同步上传本机原生会话（同一场对话的原生记录，一并入仓便于对照）
              </span>
            </label>
            {nativePreview && (
              <p
                className={'line-clamp-2 break-words text-xs ' + (nativePreview.loading ? 'text-muted-foreground' : nativePreview.found ? 'text-emerald-600' : 'text-amber-600')}
                title={nativePreview.loading || nativePreview.found ? undefined : `未找到原生会话：${nativePreview.reason ?? '本机没有对应记录'}`}
              >
                {nativePreview.loading
                  ? '正在查找本机原生会话…'
                  : nativePreview.found
                    ? `已找到原生会话${nativePreview.origin === 'disk' ? '（本机文件，上传时自动导入）' : '（已导入）'}`
                    : `未找到原生会话：${nativePreview.reason ?? '本机没有对应记录'}`}
              </p>
            )}
          </div>
        )}
        {uploading && <UploadProgressPanel tracker={tracker} />}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={uploading}>取消</Button>
          <Button
            variant="default"
            className="bg-blue-600 hover:bg-blue-700 text-white"
            onClick={handleUpload}
            disabled={uploadGate(form, uploading)}
          >
            {uploading ? '上传中...' : '确认上传'}
          </Button>
        </DialogFooter>
      </DialogContent>
      {/* 令牌引导弹窗（叠加在上传弹窗之上）：open-precheck（打开即检/手动重试）
          保存后重载范式列表——表单就绪待填；submit-retry（提交时安全网）保存后
          自动续传（回执被续传取代）；凭据错误语境保存后走既有手动重试 */}
      <LakeTokenDialog
        open={cred.tokenDialogOpen}
        onOpenChange={cred.setTokenDialogOpen}
        reason={cred.tokenReason}
        onSaved={() => {
          if (cred.tokenFlow === 'submit-retry' && cred.tokenReason === 'unconfigured') {
            cred.setTokenDialogOpen(false)
            handleUpload()
          } else if (cred.tokenFlow === 'open-precheck') {
            form.paradigm.reload()
          }
        }}
      />
    </Dialog>
  )
}

function RunUploadBody({ open, onOpenChange, target, onUploadStart, onResult }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  target: UploadRunTarget | null
  onUploadStart?: () => void
  onResult?: (outcome: UploadOutcome) => void
}) {
  const runId = target?.runId ?? ''
  const runName = target?.runName ?? null
  const form = useUploadForm(open, target ? { desc: runName ?? '' } : null)
  const [uploading, setUploading] = useState(false)
  const tracker = useUploadTracker()
  const cred = useCredentialPrecheck(open)

  async function startUpload() {
    if (!target) return
    // 未配置预检（与会话体同款）
    const server = await serverLakeConfigStatus()
    if (!server.configured) {
      cred.setTokenReason('unconfigured')
      cred.setTokenFlow('submit-retry')
      cred.setTokenDialogOpen(true)
      return
    }
    setUploading(true)
    onUploadStart?.()
    const jobId = tracker.begin()
    try {
      const desc = `提交人: ${form.submitter.trim()}` + (form.contentDesc.trim() ? `\n内容描述: ${form.contentDesc.trim()}` : '')
      const res = await fetch('/api/ingest/lake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: ASSET_KINDS.run.lakeUploadAction,
          runId,
          jobId,
          description: desc,
          // 范式目录 = 物理落点 <范式>/<runId>/（位置即身份）；任务结果
          // 落 bundle.meta.json（列表"任务结果"列）
          category: form.category,
          ...(form.opGen ? { opGen: form.opGen } : {}),
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        let message = String(data.error ?? `上传失败 (${res.status})`)
        if (isCredentialErrorCode(data.code)) {
          message = `${message} —— 请在弹窗中配置凭据后重试`
          cred.setTokenReason(data.code)
          cred.setTokenFlow('submit-retry')
          cred.setTokenDialogOpen(true)
        }
        // 用户点了「取消上传」：不是失败
        if ((data as { cancelled?: boolean }).cancelled) {
          notifyNotice({ tone: 'warning', title: '上传已取消', description: '已经推送到数据仓的内容不会撤回' })
          onResult?.({ ok: false, message: null })
          return
        }
        // 失败：报错卡承载原因（弹窗留着，表单原样可重试）
        notifyError('上传失败', message)
        onResult?.({ ok: false, message })
        return
      }
      const unchanged = data.unchanged === true
      const sessionCount = typeof data.sessionCount === 'number' ? data.sessionCount : 0
      const missingSessions = Array.isArray(data.missingSessions) ? data.missingSessions as string[] : []
      if (missingSessions.length > 0) {
        // 成功但缺正文：完整清单是必须读到的内容——需确认卡承载（不自动退场），
        // 弹窗照常关闭，不再把清单堆进弹窗
        notifyNotice({
          tone: 'warning',
          ack: true,
          title: `已上传 ${sessionCount} 个成员会话到 ${BAY_NAME}，${missingSessions.length} 个缺正文`,
          description: '这些成员会话不在 insight，包内缺其正文',
          detail: missingSessions.join('\n'),
          detailLabel: '缺正文的成员会话',
        })
      } else {
        notifyNotice({
          tone: 'success',
          title: unchanged ? '包内容与数据仓一致，无需重新上传' : `已上传 ${sessionCount} 个成员会话到 ${BAY_NAME}`,
          description: stageSummary(data) || null,
        })
      }
      onOpenChange(false)
      onResult?.({ ok: true, message: null, warnings: Array.isArray(data.warnings) ? data.warnings : [] })
    } catch (e) {
      const message = e instanceof Error ? e.message : '网络错误'
      notifyError('上传失败', message)
      onResult?.({ ok: false, message })
    } finally {
      tracker.stop()
      setUploading(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v || !uploading) onOpenChange(v) }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>上传 Run 到 {BAY_NAME}</DialogTitle>
          <DialogDescription>
            整个 run 作为一个包上传到所选范式目录（含 manifest、体检报告与成员会话）；同名包再次上传会整体替换，换目录上传会自动迁移旧位置
          </DialogDescription>
        </DialogHeader>
        <div className="text-sm bg-muted/50 px-3 py-2 rounded-md truncate" title={runId}>
          {runName || runId}
        </div>
        <UploadFormFields
          form={form}
          descPlaceholder="选填，预填 run 名称，可修改"
          disabled={uploading}
          onRetry={() => { cred.recheck(); form.paradigm.reload() }}
        />
        <div className="text-xs text-muted-foreground space-y-1">
          <p>包里的对话记录会先做敏感信息清洗，洗不干净的会拒绝上传</p>
        </div>
        {uploading && <UploadProgressPanel tracker={tracker} />}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={uploading}>
            关闭
          </Button>
          <Button onClick={() => startUpload()} disabled={uploadGate(form, uploading)}>
            {uploading ? (
              <span className="flex items-center gap-1.5">
                <LoaderIcon className="size-4 animate-spin" />
                上传中...
              </span>
            ) : (
              '确认上传'
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
      {/* 令牌引导弹窗（与会话体同款：open-precheck 保存后重载范式列表，
          submit-retry 保存后自动续传） */}
      <LakeTokenDialog
        open={cred.tokenDialogOpen}
        onOpenChange={cred.setTokenDialogOpen}
        reason={cred.tokenReason}
        onSaved={() => {
          if (cred.tokenFlow === 'submit-retry' && cred.tokenReason === 'unconfigured') {
            cred.setTokenDialogOpen(false)
            startUpload()
          } else if (cred.tokenFlow === 'open-precheck') {
            form.paradigm.reload()
          }
        }}
      />
    </Dialog>
  )
}

export function UploadDialog({ open, onOpenChange, kind, target, onUploadStart, onResult }: UploadDialogProps) {
  if (kind === 'run') {
    const runTarget = target != null && 'runId' in target ? target : null
    return (
      <RunUploadBody
        open={open}
        onOpenChange={onOpenChange}
        target={runTarget}
        onUploadStart={onUploadStart}
        onResult={onResult}
      />
    )
  }
  const sessionTarget = target != null && 'taskId' in target ? target : null
  return (
    <SessionUploadBody
      open={open}
      onOpenChange={onOpenChange}
      target={sessionTarget}
      onUploadStart={onUploadStart}
      onResult={onResult}
    />
  )
}
