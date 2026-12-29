// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

// @vitest-environment happy-dom

// /import 深链消费页 IT（ImportDeepLink，设计稿 §6.2「导入到 insight」）：viewer 的外链
// 落到 insight 后必须真的导入并跳到既有的运行页。锁六件事：
//   ① 确认前不写：深链可被任何网页 window.open 打开（src/proxy.ts / origin-guard 依赖
//      「页面导航无写副作用」），挂载只做只读预检并渲染确认卡；用户点「导入」之后才发
//      import / bundle-import 的 POST
//   ② 会话：POST /api/ingest/lake {action:'import', sid, recording} → 跳响应回传的
//      权威深链（/run/solo:<taskId>?framework=…），不预拼
//   ③ 运行包：POST {action:'bundle-import', runId, paradigm?} → 轮询
//      /api/ingest/import-bundle/status 到终态 → 跳 /run/<runId>
//   ④ 失败路径：HTTP 错误 / job 出错 / 缺权威链接 / 状态查不到 → 错误卡 + 重试，
//      凭据类附「去设置页」
//   ⑤ 未配置数据仓：不发导入请求，直接指引设置页（只读预检）；配置后「重新检查」回到
//      确认卡——仍要点「导入」
//   ⑥ 缺参数：不出重试，给出两种链接形态的说明
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { ImportDeepLink } from '@/components/collection/ImportDeepLink';
import type { ImportTarget } from '@/lib/import-deeplink';

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Reply = { status: number; data: unknown }

const h = vi.hoisted(() => ({
  configured: true,
  /** /api/ingest/lake 的应答器（按 action 分发；null = 网络异常） */
  lake: null as null | ((body: Record<string, unknown>) => Reply),
  /** /api/ingest/import-bundle/status 的应答序列（按次消费；用尽后 404 = job 过期） */
  status: [] as Reply[],
  calls: [] as Array<{ url: string; body: Record<string, unknown> | null }>,
  assign: vi.fn(),
}))

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })

;(globalThis as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  let body: Record<string, unknown> | null = null
  try { body = init?.body ? JSON.parse(String(init.body)) : null } catch { /* 非 JSON body */ }
  h.calls.push({ url, body })
  if (url.startsWith('/api/settings/lake-config')) {
    return json(200, h.configured ? { configured: true, address: '/tmp/lake.git', branch: 'main' } : { configured: false, address: '', branch: 'main' })
  }
  if (url.startsWith('/api/ingest/import-bundle/status')) {
    const next = h.status.shift()
    return next ? json(next.status, next.data) : json(404, { error: 'Job not found' })
  }
  if (url.startsWith('/api/ingest/lake')) {
    if (!h.lake) throw new TypeError('Failed to fetch')
    const reply = h.lake(body ?? {})
    return json(reply.status, reply.data)
  }
  throw new Error(`unexpected fetch: ${url}`)
}) as typeof fetch

// 成功后 window.location.assign 整页跳转——测试环境替换为 spy
vi.stubGlobal('location', { ...window.location, assign: h.assign })

let root: Root | null = null

const SESSION: ImportTarget = { kind: 'session', sid: 'dl-ses-0001', recording: 'native' }
const BUNDLE: ImportTarget = { kind: 'bundle', runId: 'dl-run-0001', paradigm: 'deeplink' }

const jobState = (patch: Partial<{ step: string; total: number; imported: number; existing: number; missingFile: number; failed: number; currentSid: string | null; error: string | null }>) => ({
  jobId: 'job-dl-1', runId: 'dl-run-0001', step: 'import', total: 3, imported: 0, existing: 0, missingFile: 0, failed: 0, currentSid: null, error: null, warnings: [], ...patch,
})

let fakeTimers = false
function useFakeTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  fakeTimers = true
}

async function settle(ms = 40): Promise<void> {
  if (fakeTimers) {
    // 假定时器下真 setTimeout 永不触发：推进假时钟，顺带冲掉微任务（fetch 应答链）
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    return
  }
  await act(async () => { await new Promise(r => setTimeout(r, ms)) })
}

async function mount(target: ImportTarget | null): Promise<void> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root!.render(createElement(ImportDeepLink, { target })) })
  await settle()
}

/** 点确认卡上的「导入」——写流程从这里开始 */
async function confirmImport(): Promise<void> {
  const btn = document.querySelector<HTMLButtonElement>('[data-testid="import-deeplink-confirm"] button')
  expect(btn, '确认卡上的「导入」按钮').toBeTruthy()
  expect(btn!.textContent?.trim()).toBe('导入')
  await act(async () => { btn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
  await settle()
}

const confirmCard = () => document.querySelector('[data-testid="import-deeplink-confirm"]')
const lakeCalls = () => h.calls.filter(c => c.url.startsWith('/api/ingest/lake')).map(c => c.body)
const statusCalls = () => h.calls.filter(c => c.url.startsWith('/api/ingest/import-bundle/status'))
const alertText = () => document.querySelector('[role="alert"]')?.textContent ?? ''

async function click(text: string): Promise<void> {
  const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text)
  expect(btn, `button "${text}"`).toBeTruthy()
  await act(async () => { btn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
  await settle()
}

afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.innerHTML = ''
  h.configured = true
  h.lake = null
  h.status = []
  h.calls.length = 0
  h.assign.mockClear()
  vi.useRealTimers()
  fakeTimers = false
})

describe('确认前不写（深链可被跨站打开：页面导航无写副作用）', () => {
  it('会话：挂载后未点击前没有发出 import 的 POST——只有只读预检 + 确认卡', async () => {
    h.lake = () => ({ status: 200, data: { insightUrl: '/run/solo:dl-ses-0001' } })
    await mount(SESSION)

    expect(lakeCalls()).toEqual([])
    expect(h.assign).not.toHaveBeenCalled()
    // 挂载期间唯一的请求 = 只读预检
    expect(h.calls.map(c => c.url)).toEqual(['/api/settings/lake-config'])
    // 确认卡：来源说明 + 目标身份（sid + recording）+「导入」按钮
    const card = confirmCard()
    expect(card).not.toBeNull()
    expect(card!.textContent).toContain('从 contextbay-viewer 发起的导入')
    expect(card!.textContent).toContain('该会话')
    expect(card!.textContent).toContain('dl-ses-0001')
    expect(card!.textContent).toContain('原生记录（native）')
    expect(card!.textContent).toContain('导入 insight 本地库')
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('运行包：挂载后未点击前没有发出 bundle-import 的 POST；确认卡显示 runId + 目录', async () => {
    h.lake = () => ({ status: 200, data: { jobId: 'job-dl-1', state: jobState({ step: 'done' }) } })
    await mount(BUNDLE)

    expect(lakeCalls()).toEqual([])
    expect(statusCalls()).toEqual([])
    expect(h.assign).not.toHaveBeenCalled()
    const card = confirmCard()
    expect(card).not.toBeNull()
    expect(card!.textContent).toContain('该运行包')
    expect(card!.textContent).toContain('dl-run-0001')
    expect(card!.textContent).toContain('deeplink')
  })

  it('运行包 paradigm 缺省时确认卡目录写「全仓搜索」', async () => {
    await mount({ kind: 'bundle', runId: 'dl-run-0002', paradigm: null })
    expect(confirmCard()?.textContent).toContain('全仓搜索')
    expect(lakeCalls()).toEqual([])
  })

  it('点「导入」后才发写请求（会话一例）', async () => {
    h.lake = () => ({ status: 200, data: { result: { imported: true }, insightUrl: '/run/solo:dl-ses-0001?framework=x' } })
    await mount(SESSION)
    expect(lakeCalls()).toEqual([])
    await confirmImport()
    expect(lakeCalls()).toEqual([{ action: 'import', sid: 'dl-ses-0001', recording: 'native' }])
    expect(confirmCard()).toBeNull()
  })
})

describe('会话深链（sid + recording）', () => {
  it('确认后发 import 动作（sid + recording）→ 跳响应回传的权威深链', async () => {
    h.lake = body => body.action === 'import'
      ? { status: 200, data: { result: { sessionId: '7', imported: true, query: 'hi', framework: 'claude-code', version: '1.0.0' }, insightUrl: '/run/solo:dl-ses-0001?framework=claude-code' } }
      : { status: 400, data: { error: `unexpected action ${String(body.action)}` } }
    await mount(SESSION)
    await confirmImport()

    expect(lakeCalls()).toEqual([{ action: 'import', sid: 'dl-ses-0001', recording: 'native' }])
    expect(h.assign).toHaveBeenCalledTimes(1)
    expect(h.assign).toHaveBeenCalledWith('/run/solo:dl-ses-0001?framework=claude-code')
    // 目标身份在卡片上可见；无错误
    expect(document.querySelector('[data-import-target]')?.textContent).toContain('dl-ses-0001')
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('响应缺权威深链 → 报错、不预拼、不跳转', async () => {
    h.lake = () => ({ status: 200, data: { result: { sessionId: '7', imported: true } } })
    await mount(SESSION)
    await confirmImport()

    expect(h.assign).not.toHaveBeenCalled()
    expect(alertText()).toContain('导入响应缺少运行页链接')
  })

  it('已导入过（imported:false，合并）仍跳运行页，并说明是已存在', async () => {
    h.lake = () => ({ status: 200, data: { result: { sessionId: '7', imported: false }, insightUrl: '/run/solo:dl-ses-0001?framework=claude-code' } })
    await mount(SESSION)
    await confirmImport()

    expect(h.assign).toHaveBeenCalledWith('/run/solo:dl-ses-0001?framework=claude-code')
    expect(document.body.textContent).toContain('Already exists (merged)')
  })

  it('HTTP 失败 → 错误卡 + 重试（重试重新发请求）；非凭据类不出「去设置页」', async () => {
    let n = 0
    h.lake = () => { n += 1; return { status: 500, data: { error: 'materialize failed', code: 'unknown' } } }
    await mount(SESSION)
    await confirmImport()

    expect(n).toBe(1)
    expect(alertText()).toContain('materialize failed')
    expect(document.querySelector('a[href="/settings"]')).toBeNull()
    expect(document.querySelector('a[href="/"]')?.textContent).toContain('返回资产库')
    // 确认后的失败：「重试」= 用户已确认过，重发写流程
    await click('重试')
    expect(n).toBe(2)
  })

  it('凭据类失败（code=auth-failed）→ 错误 + 「去设置页」入口', async () => {
    h.lake = () => ({ status: 401, data: { error: 'Authentication failed', code: 'auth-failed' } })
    await mount(SESSION)
    await confirmImport()

    expect(alertText()).toContain('Authentication failed')
    expect(alertText()).toContain('更新该地址的推送凭据')
    expect(document.querySelector('a[href="/settings"]')?.textContent).toContain('去设置页')
    expect(h.assign).not.toHaveBeenCalled()
  })

  it('网络异常 → 错误卡', async () => {
    h.lake = null
    await mount(SESSION)
    await confirmImport()
    expect(alertText()).toContain('Failed to fetch')
  })

  it('服务端未配置数据仓 → 不发导入请求（预检失败，不出确认卡），指引设置页；配置后「重新检查」回到确认卡', async () => {
    h.configured = false
    h.lake = () => ({ status: 200, data: {} })
    await mount(SESSION)

    expect(lakeCalls()).toEqual([])
    expect(confirmCard()).toBeNull()
    expect(alertText()).toContain('尚未配置数据仓地址')
    expect(document.querySelector('a[href="/settings"]')).not.toBeNull()

    // 去设置页配好回来：「重新检查」只读重检 → 确认卡，仍然一个写请求都没发
    h.configured = true
    await click('重新检查')
    expect(confirmCard()).not.toBeNull()
    expect(lakeCalls()).toEqual([])
    // 再点「导入」才写
    await confirmImport()
    expect(lakeCalls()).toEqual([{ action: 'import', sid: 'dl-ses-0001', recording: 'native' }])
  })
})

describe('运行包深链（runId + paradigm）', () => {
  it('确认后发 bundle-import（paradigm 透传）→ 每秒轮询状态到 done → 跳 /run/<runId>', async () => {
    useFakeTimers()
    h.lake = () => ({ status: 200, data: { jobId: 'job-dl-1', state: jobState({ step: 'import' }) } })
    h.status = [
      { status: 200, data: { job: jobState({ step: 'import', imported: 1, currentSid: 'ses_a' }) } },
      { status: 200, data: { job: jobState({ step: 'done', imported: 2, existing: 1 }) } },
    ]
    await mount(BUNDLE)
    await confirmImport()

    expect(lakeCalls()).toEqual([{ action: 'bundle-import', runId: 'dl-run-0001', paradigm: 'deeplink' }])
    // 轮询中：进度播报在场，未跳转
    expect(document.body.textContent).toContain('导入进度：0/3')
    expect(h.assign).not.toHaveBeenCalled()

    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(statusCalls()).toHaveLength(1)
    expect(statusCalls()[0].url).toBe('/api/ingest/import-bundle/status?jobId=job-dl-1')
    expect(document.body.textContent).toContain('导入进度：1/3')
    expect(document.body.textContent).toContain('ses_a')
    expect(h.assign).not.toHaveBeenCalled()

    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(statusCalls()).toHaveLength(2)
    expect(h.assign).toHaveBeenCalledWith('/run/dl-run-0001')
    expect(document.body.textContent).toContain('完成：新导入 2 · 已存在 1')
    // 终态后不再轮询
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(statusCalls()).toHaveLength(2)
  })

  it('POST 内已到终态（物化后校验即完成的小包）→ 直接跳转，不轮询', async () => {
    h.lake = () => ({ status: 200, data: { jobId: 'job-dl-1', state: jobState({ step: 'done', imported: 3 }) } })
    await mount(BUNDLE)
    await confirmImport()

    expect(statusCalls()).toEqual([])
    expect(h.assign).toHaveBeenCalledWith('/run/dl-run-0001')
  })

  it('POST 返回已出错的任务 → 错误卡带 job.error，不跳转', async () => {
    h.lake = () => ({ status: 200, data: { jobId: 'job-dl-1', state: jobState({ step: 'error', error: 'bundle 校验失败：workflow.json 缺失' }) } })
    await mount(BUNDLE)
    await confirmImport()

    expect(alertText()).toContain('workflow.json 缺失')
    expect(h.assign).not.toHaveBeenCalled()
  })

  it('轮询中 job 出错 → 错误卡', async () => {
    useFakeTimers()
    h.lake = () => ({ status: 200, data: { jobId: 'job-dl-1', state: jobState({}) } })
    h.status = [{ status: 200, data: { job: jobState({ step: 'error', error: 'ses_x 文件缺失' }) } }]
    await mount(BUNDLE)
    await confirmImport()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })

    expect(alertText()).toContain('ses_x 文件缺失')
    expect(h.assign).not.toHaveBeenCalled()
  })

  it('状态查不到（job 过期 / 服务重启）连续 5 次 → 放弃并提示到资产库确认', async () => {
    useFakeTimers()
    h.lake = () => ({ status: 200, data: { jobId: 'job-dl-1', state: jobState({}) } })
    await mount(BUNDLE)
    await confirmImport()
    for (let i = 0; i < 5; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1000) })

    expect(statusCalls()).toHaveLength(5)
    expect(alertText()).toContain('查不到导入任务的状态')
    expect(h.assign).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(statusCalls()).toHaveLength(5)
  })

  it('POST 失败 → 错误卡；无 paradigm 时不带该参数（缺省全仓搜索）', async () => {
    h.lake = () => ({ status: 404, data: { error: 'Bundle "nope" not found' } })
    await mount({ kind: 'bundle', runId: 'nope', paradigm: null })
    await confirmImport()

    expect(lakeCalls()).toEqual([{ action: 'bundle-import', runId: 'nope' }])
    expect(alertText()).toContain('not found')
  })
})

describe('缺参数', () => {
  it('没有 sid / runId → 说明两种链接形态，不出发送、无重试，可返回资产库', async () => {
    await mount(null)

    expect(h.calls).toEqual([])
    expect(confirmCard()).toBeNull()
    expect(alertText()).toContain('链接缺少导入目标')
    expect(alertText()).toContain('sid=')
    expect(alertText()).toContain('runId=')
    expect([...document.querySelectorAll('button')].some(b => b.textContent?.trim() === '重试')).toBe(false)
    expect(document.querySelector('a[href="/"]')?.textContent).toContain('返回资产库')
  })
})
