"use client"
// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You should not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 工具调用块（叙事舞台下半）：skill 与普通调用同一块语法（detail-blocks），
// 区别只在头行的 ⚡ 前缀与 skill 名。状态 = 字色（不再药丸徽标）；Args /
// Result 走发丝分节 + 长内容夹断（ExpandableText，与整页「一条滚动条」
// 哲学一致——旧 max-h + overflow 滚动条退役）。三角唯一触发点契约保持。
// 行内读取事实标记（ReadNotice）从原始参数 / 结果现算：工具输出截断（琥珀）、
// 按行范围只读了 SKILL.md 的一段（中性「部分读取」）。
import { Fragment, useState, useEffect, useMemo, useRef } from "react"
import { ZapIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { CopyButton } from "./CopyButton"
import { ExpandableText } from "./ExpandableText"
import { OutputSeam, SkillReadChip } from "./ReadNotice"
import { BLOCK, BLOCK_ROW, BLOCK_SUB, BLOCK_TRI } from "./detail-blocks"
import { highlightKeyword, type TurnHighlight } from "@/lib/shared/highlight"
import { toolCallOutcomeView, type ToolCallOutcomeView } from "@/lib/tool-call-errors"
import { skillReadMarksOfCalls } from "@/lib/skill-content"
import { splitOutputSeams, toolOutputTruncationOf } from "@/lib/tool-output-truncation"

interface ToolCallItem {
  id: string
  toolCallId: string
  toolName: string
  argsJson: string | null
  resultJson: string | null
  state: string
  errorType: string | null
  errorMessage: string | null
  durationMs: number
  isSkillRelated: boolean
  /** 开始时刻（turn 详情 API 的 JSON 载荷为 ISO 字符串） */
  startedAt?: string | null
}

interface ToolCallListProps {
  toolCalls: ToolCallItem[]
  highlight?: TurnHighlight | null
}

// 工具行错误判定走 tool-call-errors 单点（cancelled / failed / null）——展示层
// 不再持框架词表副本（此前内联 claude 词表，codex 派生拒绝/参数畸形形态漏判）
type DisplayVariant = "green" | "red" | "gray" | "orange"

const OUTCOME_DISPLAY: Record<ToolCallOutcomeView, { label: string; variant: DisplayVariant; note: string }> = {
  failed: { label: "error", variant: "red", note: "来源记录的失败" },
  failed_inferred: { label: "failed", variant: "red", note: "根据结果内容判断的失败" },
  interrupted: { label: "interrupted", variant: "orange", note: "超时、被中止或被拒绝，没有做完" },
  suspected: { label: "疑似失败", variant: "orange", note: "输出里有报错的迹象，没有确认" },
  no_result: { label: "没有结果", variant: "gray", note: "这次调用没有留下结果" },
  cleared: { label: "已清空", variant: "gray", note: "结果内容已被清除，无法判断" },
  ok: { label: "completed", variant: "green", note: "" },
}

function toolCallDisplayState(tc: ToolCallItem): { label: string; variant: DisplayVariant; note: string } {
  const display = OUTCOME_DISPLAY[toolCallOutcomeView(tc)]
  return display.variant === "green" && tc.state !== "ok" && tc.state !== "completed"
    ? { ...display, label: tc.state }
    : display
}

const STATUS_TEXT: Record<string, string> = {
  green: "text-emerald-600 dark:text-emerald-400",
  red: "text-red-600 dark:text-red-400",
  orange: "text-orange-600 dark:text-orange-400",
  gray: "text-muted-foreground",
}

function formatDuration(ms: number): string {
  if (ms === 0) return ""
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function truncateJson(json: string | null, maxLen: number): string | null {
  if (!json) return null
  if (json.length <= maxLen) return json
  return json.substring(0, maxLen) + `... (${json.length} chars total)`
}

/** 结果正文渲染：被判截断的结果把 harness 写入的截断痕迹衬出来（横幅在正文
 *  开头、丢弃标记在接缝处），其余段落照常走搜索高亮 */
function renderResultText(text: string, highlight: TurnHighlight | null | undefined, truncated: boolean) {
  const terms = highlight?.terms ?? highlight?.keyword
  if (!truncated) return highlightKeyword(text, terms)
  return splitOutputSeams(text).map((seg, i) => seg.seam
    ? <OutputSeam key={i}>{seg.text}</OutputSeam>
    : <Fragment key={i}>{highlightKeyword(seg.text, terms)}</Fragment>)
}

function extractSkillLabel(argsJson: string | null): string | null {
  if (!argsJson) return null
  try {
    const args = JSON.parse(argsJson)
    return args.skill_name ?? args.name ?? null
  } catch { /* ignore */ }
  return null
}

export function ToolCallList({ toolCalls, highlight }: ToolCallListProps) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set())
  const [prevKw, setPrevKw] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  // 工具输出截断判定（原文 → 语义单点）：按调用记忆一次，展开/收起重渲染不重算
  const truncationById = useMemo(
    () => new Map(toolCalls.map(tc => [tc.id, toolOutputTruncationOf(tc.resultJson)])),
    [toolCalls],
  )
  // 读取事实（原文 → 语义单点 skill-content 的调用级入口）：这次调用读到了多少
  // SKILL.md——输出被截断标琥珀，命令自带行范围没读全标「部分读取」，读完 /
  // 证明不了不标。与截断判定同模式：从原始参数 / 结果现算，collector / 离线内核 /
  // 客户端三条数据路径天然同口径；文件总行数在本组调用范围内共享
  const markById = useMemo(() => {
    // 只投影引擎需要的字段：载荷经 JSON 往返后时间是字符串，引擎要 Date
    const marks = skillReadMarksOfCalls(toolCalls.map(tc => ({
      toolName: tc.toolName,
      argsJson: tc.argsJson,
      resultJson: tc.resultJson,
      startedAt: tc.startedAt ? new Date(tc.startedAt) : null,
    })))
    return new Map(toolCalls.map((tc, i) => [tc.id, marks[i] ?? null]))
  }, [toolCalls])

  const skillCalls = toolCalls.filter(tc => tc.isSkillRelated)
  const nonSkillCalls = toolCalls.filter(tc => !tc.isSkillRelated)

  function toggleExpanded(id: string) {
    setExpandedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // Trace-search jump: when the highlight keyword changes, auto-expand tool
  // calls that carry the match. Render-phase prop-change pattern (no
  // setState-in-effect).
  const currentKw = highlight?.keyword ?? null
  if (currentKw !== prevKw) {
    setPrevKw(currentKw)
    if (currentKw && highlight) {
      const isToolMatch = highlight.matchField === "toolResult" || highlight.matchField === "toolError" || highlight.matchField === "toolArgs" || highlight.matchField === "toolName"
      // 文本定位走查询解析出的正词（多词任一命中；算子与负词不参与）——
      // 缺省回落原关键词
      const lowers = (highlight.terms ?? [highlight.keyword])
        .map(t => t.trim().toLowerCase())
        .filter(t => t.length > 0)
      if (isToolMatch && lowers.length > 0) {
        const toExpand = new Set<string>()
        for (const tc of nonSkillCalls) {
          if (highlight.toolName && tc.toolName === highlight.toolName) {
            toExpand.add(tc.id)
            continue
          }
          if (
            lowers.some(l =>
              (tc.argsJson?.toLowerCase().includes(l) ?? false) ||
              (tc.resultJson?.toLowerCase().includes(l) ?? false) ||
              (tc.errorMessage?.toLowerCase().includes(l) ?? false),
            )
          ) {
            toExpand.add(tc.id)
          }
        }
        // 工具名命中：名字含任一正词的工具一并展开（关键词常是名字子串，
        // 如搜 codebase-memory 命中同前缀的多个 MCP 工具）
        if (highlight.matchField === "toolName") {
          for (const tc of nonSkillCalls) {
            if (lowers.some(l => tc.toolName.toLowerCase().includes(l))) toExpand.add(tc.id)
          }
        }
        if (toExpand.size > 0) {
          setExpandedIds(prev => {
            const next = new Set(prev)
            for (const id of toExpand) next.add(id)
            return next
          })
        }
      }
    }
  }

  // Scroll the first highlighted match into view once expanded.
  useEffect(() => {
    if (!highlight?.keyword) return
    const t = setTimeout(() => {
      rootRef.current?.querySelector("mark")?.scrollIntoView({ behavior: "smooth", block: "center" })
    }, 60)
    return () => clearTimeout(t)
  }, [highlight, expandedIds])

  // skill 调用排前（派发语义先于执行细节），渲染同一块语法
  const ordered = [...skillCalls, ...nonSkillCalls]

  return (
    <div ref={rootRef} className="space-y-2">
      {ordered.map(tc => {
        const isExpanded = expandedIds.has(tc.id)
        const displayState = toolCallDisplayState(tc)
        const skillLabel = tc.isSkillRelated ? extractSkillLabel(tc.argsJson) : null
        const truncation = truncationById.get(tc.id) ?? null
        const mark = markById.get(tc.id) ?? null

        return (
          <div key={tc.id} className={BLOCK} data-tool-read-mark={mark?.kind}>
            <div className={cn(BLOCK_ROW, "text-sm")}>
              {tc.isSkillRelated && <ZapIcon className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />}
              <span className="font-medium truncate">{skillLabel ?? tc.toolName}</span>
              {skillLabel && <span className="text-xs text-muted-foreground shrink-0">{tc.toolName}</span>}
              <span className={cn("text-xs shrink-0", STATUS_TEXT[displayState.variant])} title={displayState.note || undefined}>{displayState.label}</span>
              {mark && <SkillReadChip mark={mark} truncation={truncation} />}
              {tc.durationMs > 0 && (
                <span className="text-xs text-muted-foreground tabular-nums shrink-0">{formatDuration(tc.durationMs)}</span>
              )}
              {tc.errorType && displayState.variant !== "orange" && (
                <span className="text-xs text-red-600 dark:text-red-400 shrink-0 truncate">{tc.errorType}</span>
              )}
              {(tc.argsJson || tc.resultJson) ? (
                <CopyButton text={[tc.argsJson, tc.resultJson].filter(Boolean).join("\n\n---\n\n")} className="ml-auto size-4 text-muted-foreground hover:text-foreground shrink-0" />
              ) : (
                <span className="ml-auto" />
              )}
              <span
                role="button"
                tabIndex={0}
                className={BLOCK_TRI}
                onClick={() => toggleExpanded(tc.id)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") toggleExpanded(tc.id) }}
              >
                {isExpanded ? "▼" : "▶"}
              </span>
            </div>

            {isExpanded && (
              <>
                {tc.errorMessage && (
                  <div className={cn(BLOCK_SUB, "text-xs leading-relaxed", displayState.variant === "orange" ? "text-orange-600 dark:text-orange-400" : "text-red-600 dark:text-red-400")}>
                    {highlightKeyword(tc.errorMessage, highlight?.terms ?? highlight?.keyword)}
                  </div>
                )}
                {tc.argsJson && (
                  <div className={BLOCK_SUB}>
                    <div className="flex items-center gap-1.5 mb-1">
                      <span className="text-[11px] font-medium text-muted-foreground">Args</span>
                      <CopyButton text={tc.argsJson} className="size-3.5 text-muted-foreground hover:text-foreground" />
                    </div>
                    <ExpandableText clampPx={200}>
                      <pre className="text-xs font-mono whitespace-pre-wrap break-words">
                        {highlightKeyword(highlight?.keyword ? tc.argsJson : (truncateJson(tc.argsJson, 2000) ?? tc.argsJson), highlight?.terms ?? highlight?.keyword)}
                      </pre>
                    </ExpandableText>
                  </div>
                )}
                {tc.resultJson && (
                  <div className={BLOCK_SUB}>
                    <div className="flex items-center gap-1.5 mb-1">
                      <span className="text-[11px] font-medium text-muted-foreground">Result</span>
                      <CopyButton text={tc.resultJson} className="size-3.5 text-muted-foreground hover:text-foreground" />
                    </div>
                    <ExpandableText clampPx={200}>
                      <pre className="text-xs font-mono whitespace-pre-wrap break-words">
                        {renderResultText(highlight?.keyword ? tc.resultJson : (truncateJson(tc.resultJson, 2000) ?? tc.resultJson), highlight, truncation != null)}
                      </pre>
                    </ExpandableText>
                  </div>
                )}
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}
