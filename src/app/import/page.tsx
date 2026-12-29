// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

// /import 深链消费页（设计稿 §6.2「导入到 insight」：contextbay-viewer 只给跳转链接，
// 导入由 insight 完成）。地址形态由 viewer 的 apps/viewer/src/lib/insight-link.ts 生成：
//   会话：  /import?sid=<sid>&recording=<capture|native>
//   运行包：/import?runId=<runId>[&paradigm=<范式>]
// 本页只在服务端解析查询参数（parseImportTarget），执行交给 ImportDeepLink 走既有
// 动作（/api/ingest/lake 的 import / bundle-import + import-bundle/status 轮询），
// 成功后跳到既有的运行页。force-dynamic：深链每次都是新请求，参数不能烘进静态页。

import { ImportDeepLink } from '@/components/collection/ImportDeepLink';
import { AppHeader } from '@/components/layout/AppHeader';
import { AppShell } from '@/components/layout/AppShell';
import { AppLink as Link } from '@/components/layout/navigation';
import { HEADER_PILL_TINTED } from '@/components/layout/header-actions';
import { BRAND_NAME } from '@/lib/branding';
import { parseImportTarget } from '@/lib/import-deeplink';
import { VERSION_DISPLAY } from '@/lib/version';
import { ArrowLeftIcon } from 'lucide-react';

export const dynamic = 'force-dynamic';

export default async function ImportPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const target = parseImportTarget(await searchParams);
  return (
    <AppShell
      active="assets"
      toolbar={
        <AppHeader
          title="导入"
          actions={
            <Link href="/" className={`${HEADER_PILL_TINTED} lg:hidden`}>
              <ArrowLeftIcon className="size-4 text-muted-foreground" />
              返回
            </Link>
          }
        />
      }
      statusBar={
        <footer className="flex h-7 shrink-0 items-center justify-between gap-4 border-t border-border/40 bg-card/30 px-4 text-[11px] text-muted-foreground">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex items-center gap-1.5 whitespace-nowrap">
              <span className="size-1.5 rounded-full bg-emerald-500" />
              导入 · Lake
            </span>
            <span className="hidden text-muted-foreground/60 sm:inline">{BRAND_NAME}</span>
          </div>
          <span className="whitespace-nowrap text-muted-foreground/60">{VERSION_DISPLAY}</span>
        </footer>
      }
    >
      <ImportDeepLink target={target} />
    </AppShell>
  );
}
