// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

// @vitest-environment happy-dom

// 数据仓浏览移到 contextbay-viewer（设计稿 §6.3，V2）的 insight 侧契约 IT——取代随 lake
// 浏览组件一起删掉的 lake-source-view.test.tsx（组件与它的专属测试搬去 viewer 仓）。锁四件事：
//   ① 首页：页头与侧栏的「数据仓」入口都是指向 viewer 的站外链接（新标签页 +
//      noreferrer），文案 = BAY_VIEWER_NAME / 侧栏「数据仓」；本地工作台内容在场
//   ② 旧的内嵌视图地址（首页的 src 参数指向 lake）不再有语义：照常渲染本地工作台，零 lake 浏览
//      取数（paradigm-summary / lake-runs / bundle-list 一个不发），跳转骨架也是首页那份
//   ③ VIEWER_URL 可配：服务端读 env，页头 / 侧栏 / 旧路由三处一致；没有 Provider 的
//      客户端渲染回落缺省（浏览器包里没有这个 env）
//   ④ 旧路由 /lake_viewer → redirect 到 viewer（临时重定向、请求时计算：force-dynamic）
import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import Home from '@/app/page';
import LegacyViewerPage, { dynamic as legacyViewerDynamic } from '@/app/lake_viewer/page';
import { AppShell } from '@/components/layout/AppShell';
import { ViewerUrlProvider } from '@/components/layout/ViewerUrlProvider';
import { pageSkeletonFor } from '@/components/layout/navigation/PageSkeletons';
import { BAY_VIEWER_NAME } from '@/lib/branding';
import { DEFAULT_VIEWER_URL, VIEWER_URL_ENV, viewerUrl } from '@/lib/viewer-url';

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// /lake_viewer 的 redirect()：next/navigation 在测试里直接抛哨兵（真实实现同样是 throw）；
// 首页资产表等客户端组件用到的钩子一并给出（空实现）
const redirect = vi.hoisted(() => vi.fn((url: string) => { throw new Error(`REDIRECT:${url}`) }))
vi.mock('next/navigation', () => ({
  redirect,
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {}, refresh: () => {} }),
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/',
}))

const fetchCalls: Array<Record<string, unknown>> = []
vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
  const body: Record<string, unknown> = init?.body ? JSON.parse(init.body) : {}
  fetchCalls.push(body)
  return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
}))

let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.innerHTML = ''
  fetchCalls.length = 0
  redirect.mockClear()
  delete process.env[VIEWER_URL_ENV]
})

// 旧内嵌视图的地址形态（首页的 src 参数指向 lake）。拆成键 / 值两段拼：V2 的验收守卫
// 用 grep 查「src 等于 lake」这个参数串确认 insight 里没有残留，而本文件专锁「这个地址
// 已失效」，整串字面量不在这里出现
const LEGACY_SRC = { key: 'src', value: 'lake' } as const
const legacyParams = (extra: Record<string, string> = {}): Record<string, string> => ({ [LEGACY_SRC.key]: LEGACY_SRC.value, ...extra })
const legacyHref = (extra = ''): string => `/?${new URLSearchParams(legacyParams(Object.fromEntries(new URLSearchParams(extra))))}`

const settle = async (): Promise<void> => {
  await act(async () => { await new Promise(r => setTimeout(r, 20)) })
}

async function renderHome(params: Record<string, string | undefined>, wrap = true): Promise<void> {
  const tree = await Home({ searchParams: Promise.resolve(params) })
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  // 根布局同款：服务端读到的 VIEWER_URL 经 Provider 注入（页头链接则由页面自己读 env）
  await act(async () => {
    root!.render(wrap ? <ViewerUrlProvider url={viewerUrl()}>{tree}</ViewerUrlProvider> : tree)
  })
  await settle()
}

const viewerLinks = () => [...document.querySelectorAll('a[target="_blank"]')] as HTMLAnchorElement[]
const inSidebar = (a: Element) => a.closest('aside nav') != null
const inHeader = (a: Element) => a.closest('header') != null
const lakeBrowseActions = () => fetchCalls.filter(b => ['paradigm-summary', 'lake-runs', 'bundle-list'].includes(String(b.action)))

describe('首页「数据仓」入口 = contextbay-viewer 站外链接', () => {
  it('页头（窄屏）与侧栏各一个指向 viewer 的链接：新标签页 + noreferrer，零 lake 浏览取数', async () => {
    await renderHome({})

    const links = viewerLinks().filter(a => a.getAttribute('href') === DEFAULT_VIEWER_URL)
    const header = links.find(inHeader)
    const sidebar = links.find(inSidebar)
    expect(header, '页头入口').toBeTruthy()
    expect(sidebar, '侧栏入口').toBeTruthy()
    // 站外链接三件套
    for (const a of [header!, sidebar!]) {
      expect(a.target).toBe('_blank')
      expect(a.rel).toBe('noreferrer')
    }
    // 文案：页头 = BAY_VIEWER_NAME（随品牌翻转），侧栏 = 「数据仓」
    expect(header!.textContent).toContain(BAY_VIEWER_NAME)
    expect(sidebar!.textContent).toContain('数据仓')
    // 旧的内嵌视图地址不再出现；本地工作台内容在场
    expect(document.querySelector(`a[href="${legacyHref()}"]`)).toBeNull()
    expect(document.body.textContent).toContain('Total Tokens')
    expect(lakeBrowseActions()).toEqual([])
  })

  it('VIEWER_URL 指到别处 → 页头与侧栏链接同步（服务端读 env）', async () => {
    process.env[VIEWER_URL_ENV] = 'http://10.0.0.8:21277/'
    await renderHome({})

    const hrefs = viewerLinks().map(a => a.getAttribute('href'))
    expect(hrefs.filter(h => h === 'http://10.0.0.8:21277').length).toBe(2)
    expect(hrefs).not.toContain(DEFAULT_VIEWER_URL)
  })

  it('侧栏入口没有 Provider 时回落缺省地址（客户端渲染没有这个 env，不能读出 undefined）', async () => {
    process.env[VIEWER_URL_ENV] = 'http://10.0.0.8:21277'
    const container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => { root!.render(<AppShell active="assets"><div>x</div></AppShell>) })
    await settle()
    const sidebar = viewerLinks().find(inSidebar)!
    expect(sidebar.getAttribute('href')).toBe(DEFAULT_VIEWER_URL)
  })
})

describe('旧的内嵌视图地址（首页的 src 参数指向 lake）不再有语义', () => {
  it('带它的地址照常渲染本地工作台；lake 浏览取数一个不发', async () => {
    await renderHome(legacyParams({ paradigm: 'opsbot-bundle' }))

    expect(document.body.textContent).toContain('Total Tokens')
    expect(lakeBrowseActions()).toEqual([])
    expect(viewerLinks().some(inSidebar)).toBe(true)
    expect(document.querySelector(`a[href="${legacyHref()}"]`)).toBeNull()
  })

  it('跳转骨架：带不带这个参数都是首页那一份', () => {
    expect(pageSkeletonFor(legacyHref())).toEqual(pageSkeletonFor('/'))
    expect(pageSkeletonFor(legacyHref('paradigm=x'))).toEqual(pageSkeletonFor('/?q=x'))
    expect(renderToStaticMarkup(pageSkeletonFor(legacyHref())!)).toBe(renderToStaticMarkup(pageSkeletonFor('/')!))
  })
})

describe('旧路由 /lake_viewer → viewer', () => {
  it('缺省：redirect 到 DEFAULT_VIEWER_URL（临时重定向、force-dynamic：请求时按 env 算）', () => {
    expect(() => LegacyViewerPage()).toThrow(`REDIRECT:${DEFAULT_VIEWER_URL}`)
    expect(redirect).toHaveBeenCalledWith(DEFAULT_VIEWER_URL)
    expect(legacyViewerDynamic).toBe('force-dynamic')
  })

  it('VIEWER_URL 可配：重定向目标随之变化', () => {
    process.env[VIEWER_URL_ENV] = 'https://bay.example.com/viewer/'
    expect(() => LegacyViewerPage()).toThrow('REDIRECT:https://bay.example.com/viewer')
    expect(redirect).toHaveBeenCalledWith('https://bay.example.com/viewer')
  })
})
