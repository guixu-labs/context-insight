// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance
// with the License. THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND,
// EITHER EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR
// FITNESS FOR A PARTICULAR PURPOSE. See the License for the specific language governing permissions and
// limitations under the License.
"use client";

// 侧栏的一个入口。正在打开它指向的页面时，图标换成转圈——反馈落在点下的位置上。
// 图标用名字传入（而不是图标组件）：侧栏外壳在服务端渲染，组件不能当作参数传过来。

import { DatabaseIcon, LayersIcon, SettingsIcon, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { AppLink } from "./AppLink";
import { NavSpinner } from "./NavSpinner";
import { isNavigationTarget, useNavigation } from "./use-navigation";

export type NavIconName = "assets" | "lake" | "settings";

const NAV_ICONS: Record<NavIconName, LucideIcon> = {
  assets: LayersIcon,
  lake: DatabaseIcon,
  settings: SettingsIcon,
};

export function NavItem({
  icon,
  label,
  href,
  active,
  badge,
  iconOnly = false,
  external = false,
}: {
  icon: NavIconName;
  label: string;
  href: string;
  active?: boolean;
  /** 右侧的数量角标 */
  badge?: number;
  /** 只显示图标的入口（侧栏底部的设置） */
  iconOnly?: boolean;
  /** 站外链接（如 contextbay-viewer）：新标签页打开，不走站内跳转的进行中提示 */
  external?: boolean;
}) {
  const navigation = useNavigation();
  const opening = !external && isNavigationTarget(navigation, href);
  const Icon = NAV_ICONS[icon];
  const className = cn(
    "flex items-center transition-colors duration-200",
    iconOnly ? "size-8 justify-center rounded-lg" : "h-9 gap-2.5 rounded-lg px-3 text-sm",
    active || opening
      ? "bg-emerald-500/[0.09] font-medium text-emerald-700 dark:text-emerald-300"
      : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground",
  );
  const content = (
    <>
      {opening ? <NavSpinner /> : <Icon className="size-4 shrink-0" />}
      {!iconOnly && (
        <>
          <span className="min-w-0 truncate">{label}</span>
          {badge !== undefined && badge > 0 && (
            <span className="ml-auto rounded-full bg-foreground/[0.06] px-1.5 py-px text-[10px] font-medium tabular-nums text-muted-foreground">{badge}</span>
          )}
        </>
      )}
    </>
  );
  if (external) {
    return (
      <a href={href} target="_blank" rel="noreferrer" title={iconOnly ? label : undefined} aria-label={iconOnly ? label : undefined} className={className}>
        {content}
      </a>
    );
  }
  return (
    <AppLink
      href={href}
      title={iconOnly ? label : undefined}
      aria-label={iconOnly ? label : undefined}
      className={className}
    >
      {content}
    </AppLink>
  );
}
