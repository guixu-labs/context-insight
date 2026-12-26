"use client";
// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 时间线图例 = 子代理类型过滤：点一个类型隐藏它的条子，再点恢复。
//
// 图例住在时间线的最下面，它有多高，下面的节点列表和轮次详情就少多高——所以它
// 默认只占一行：类型一行放得下时照常排开；放不下时条目区在一行里横向滚动，右端
// 常驻「显示全部 / 隐藏全部」和展开钮，点开才排成多行，再点收起。放不放得下
// 只能量出来（条目排成一行的总宽度超过条目区分到的宽度），不按条数猜——窗口
// 宽窄会变。

import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SwimLegendItem } from "@/lib/swimlane-model";

/** 图例条目之间的横向间隔（与条目区的 gap-x-1 一致），量一行要多少宽度时用 */
const ITEM_GAP = 4;

/** 分隔线（data-legend-divider）的 mx-1 左右外边距：offsetWidth 不含 margin，量一行要多少宽度时单独计入 */
const DIVIDER_MARGIN = 8;

export interface TimelineLegendProps {
  items: SwimLegendItem[];
  /** 当前隐藏的类型 */
  hiddenTypes: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onToggleAll: () => void;
}

export function TimelineLegend({ items, hiddenTypes, onToggle, onToggleAll }: TimelineLegendProps) {
  const itemsRef = useRef<HTMLDivElement>(null);
  const dividerRef = useRef<HTMLSpanElement>(null);
  const allRef = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const anyHidden = items.some(item => hiddenTypes.has(item.key));

  // 只在收起状态（条目排成一行）时量：把各个条目连同分隔线和「显示全部/隐藏全部」
  // 的宽度与间隔加起来，超过条目区分到的宽度就是一行放不下。不能用条目区自己的
  // 内容宽度来量——条目区可以换行，换行后内容宽度恒等于容器宽度，量不出「排成
  // 一行要多少」。展开后保持上一次的结论，收起时重量
  useLayoutEffect(() => {
    if (expanded) return;
    const el = itemsRef.current;
    if (!el) return;
    const measure = () => {
      const chips = el.querySelectorAll<HTMLElement>("[data-legend-item]");
      let needed = 0;
      chips.forEach(chip => {
        needed += chip.offsetWidth;
      });
      needed += Math.max(0, chips.length - 1) * ITEM_GAP;
      // 一行放得下时，分隔线和「显示全部/隐藏全部」也跟在条目后面占同一行（在
      // flex-wrap 容器里），要把它们连同两侧 gap 与分隔线 mx-1 一起计入，否则边界
      // 窗口下条目刚好塞得下、加上这两个控件就折成两行，且此时没有展开钮可纠正。
      // 这两个控件在收起/展开两种形态下都会渲染，用 ref 量它们的实际宽度（ref 始终
      // 指向当前渲染的那一份，不因它们在溢出时挪到右端常驻区而失手）。
      if (chips.length > 0) {
        needed += (dividerRef.current?.offsetWidth ?? 0) + DIVIDER_MARGIN + ITEM_GAP;
        needed += (allRef.current?.offsetWidth ?? 0) + ITEM_GAP;
      }
      setOverflowing(needed > el.clientWidth + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [items, expanded]);

  const toggleAll = (
    <button
      ref={allRef}
      type="button"
      data-legend-all
      className="h-5 cursor-pointer rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
      onClick={onToggleAll}
    >
      {anyHidden ? "显示全部" : "隐藏全部"}
    </button>
  );
  const divider = <span ref={dividerRef} data-legend-divider className="mx-1 h-3 w-px shrink-0 bg-foreground/[0.1]" aria-hidden />;

  return (
    <div
      data-legend
      data-legend-expanded={expanded || undefined}
      className="flex items-center gap-2 border-t border-foreground/[0.06] px-4 py-1.5"
    >
      <div
        ref={itemsRef}
        data-legend-items
        className={cn(
          "flex min-w-0 flex-1 items-center gap-x-1 gap-y-0.5",
          overflowing && !expanded && "flex-nowrap overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          (!overflowing || expanded) && "flex-wrap",
        )}
      >
        {items.map(item => {
          const on = !hiddenTypes.has(item.key);
          return (
            <button
              key={item.key}
              type="button"
              data-legend-item={item.key}
              aria-pressed={on}
              title={on ? "点击隐藏该类型" : "点击显示该类型"}
              className={cn(
                "flex h-5 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-[11px] transition-colors hover:bg-muted/60",
                on ? "text-foreground/85" : "text-muted-foreground/70",
              )}
              onClick={() => onToggle(item.key)}
            >
              <span
                className="size-2 shrink-0 rounded-full ring-1 ring-foreground/15 transition-colors"
                style={{ backgroundColor: on ? item.color : "transparent" }}
                aria-hidden
              />
              <span className="max-w-[160px] truncate">{item.key}</span>
              <span className="tabular-nums text-muted-foreground">{item.count}次</span>
            </button>
          );
        })}
        {/* 一行放得下：全部开关跟在条目后面，和以前一样 */}
        {!overflowing && (
          <>
            {divider}
            {toggleAll}
          </>
        )}
      </div>
      {/* 一行放不下：全部开关和展开钮常驻右端，不随条目横向滚走 */}
      {overflowing && (
        <div data-legend-tail className="relative flex shrink-0 items-center bg-background pl-4">
          {/* 条目区右缘渐隐，和右端常驻区接上 */}
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 -left-6 w-6 bg-gradient-to-r from-transparent to-background"
          />
          {toggleAll}
          {divider}
          <button
            type="button"
            data-legend-expand
            aria-expanded={expanded}
            aria-label={expanded ? "收起图例" : "展开图例"}
            className="flex h-5 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            onClick={() => setExpanded(prev => !prev)}
          >
            <span className="tabular-nums">{expanded ? "收起" : `全部 ${items.length} 类`}</span>
            <ChevronDownIcon className={cn("size-3 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)]", expanded && "-rotate-180")} />
          </button>
        </div>
      )}
    </div>
  );
}
