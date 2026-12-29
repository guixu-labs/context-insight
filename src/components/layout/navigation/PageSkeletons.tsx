// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance
// with the License. THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND,
// EITHER EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR
// FITNESS FOR A PARTICULAR PURPOSE. See the License for the specific language governing permissions and
// limitations under the License.
// 各页面的骨架：跳转等得久时，盖在当前内容上，按要去的地址取一份（pageSkeletonFor）。
// 每份骨架的版面照着那一页的真实版面搭——外边距、卡片圆角、栏数、行高都对得上，
// 新页面到了以后内容落在同样的位置上，看不出换过一次。
// 会话工作台的骨架在 RunWorkbenchSkeleton（页面自己带加载态，这里不重复一份）。

import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";

/** 一块会呼吸的占位 */
function Block({ className, delay = 0, style }: { className?: string; delay?: number; style?: CSSProperties }) {
  return (
    <span
      className={cn("inline-block animate-pulse rounded-md bg-foreground/[0.07] dark:bg-foreground/[0.10]", className)}
      style={{ ...style, ...(delay ? { animationDelay: `${delay}ms` } : null) }}
    />
  );
}

const CARD = "rounded-2xl bg-card ring-1 ring-foreground/[0.06]";

function HomeSkeleton() {
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-6 py-8">
      <div className={cn(CARD, "grid grid-cols-5 divide-x divide-foreground/[0.06]")}>
        {["w-16", "w-24", "w-16", "w-24", "w-14"].map((label, i) => (
          <div key={i} className="px-6 py-5">
            <Block className={cn("h-2.5", label)} />
            <Block className="mt-2 h-7 w-28" delay={i * 60} />
            <Block className="mt-2 h-3 w-24" delay={i * 60 + 40} />
          </div>
        ))}
      </div>
      <div className={CARD}>
        <div className="flex items-center gap-4 px-4 py-3">
          <Block className="h-5 w-20" />
          <Block className="ml-auto h-8 w-56 rounded-full ring-1 ring-foreground/[0.06]" delay={80} />
          <Block className="h-8 w-40 rounded-full ring-1 ring-foreground/[0.06]" delay={140} />
        </div>
        <div className="divide-y divide-foreground/[0.06] border-t border-foreground/[0.06]">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="flex items-center gap-3 px-3 py-2.5">
              <Block className="size-10 rounded-xl" delay={i * 70} />
              <div>
                <Block className="h-3.5 w-56" delay={i * 70 + 30} />
                <Block className="mt-2 h-3 w-72" delay={i * 70 + 60} />
              </div>
              <div className="ml-auto flex items-center gap-10">
                <Block className="h-3.5 w-14" delay={i * 70 + 90} />
                <Block className="h-3.5 w-14" delay={i * 70 + 120} />
                <Block className="h-3.5 w-20" delay={i * 70 + 150} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function SettingsSection({ fields, buttons }: { fields: number; buttons?: boolean }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <Block className="size-9 rounded-full bg-emerald-500/[0.10]" />
        <div>
          <Block className="h-4 w-40" />
          <Block className="mt-2 h-3 w-[520px] max-w-full" delay={80} />
        </div>
      </div>
      <div className={cn(CARD, "space-y-5 px-5 py-5")}>
        {Array.from({ length: fields }, (_, i) => (
          <div key={i}>
            <Block className="h-3.5 w-16" delay={i * 80} />
            <Block className="mt-2 h-10 w-full ring-1 ring-foreground/[0.06]" delay={i * 80 + 40} />
          </div>
        ))}
        {buttons && (
          <div className="flex items-center gap-3 pt-1">
            <Block className="h-8 w-20" />
            <Block className="h-8 w-20 ring-1 ring-foreground/[0.06]" delay={80} />
          </div>
        )}
      </div>
    </div>
  );
}

function SettingsSkeleton() {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-12 px-6 py-12 lg:px-8">
      <SettingsSection fields={3} buttons />
      <SettingsSection fields={2} buttons />
      <SettingsSection fields={1} />
    </div>
  );
}

/** 要去的地址对应哪一份骨架；会话工作台、对比页等没有骨架的返回 null（当前内容保持退后的样子） */
export function pageSkeletonFor(target: string | null): ReactNode {
  if (!target) return null;
  const path = target.split('?', 1)[0];
  if (path === '/settings') return <SettingsSkeleton />;
  if (path === '/') return <HomeSkeleton />;
  return null;
}
