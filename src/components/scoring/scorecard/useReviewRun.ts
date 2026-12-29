// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See the LICENSE in the root of the software repository for the full text of the License.

'use client';

// 评审入口的运行状态（会话卡与 run 卡共用）：选哪个评审器、本机有哪些 agent 工具、
// 发起评审、读 NDJSON 进度流。两个评审器的端点与请求体由调用方给——会话卡指向
// 成员会话的端点，run 卡指向 run 级端点；评审结果怎么落到页面上也由调用方决定。

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Scorecard } from '@/lib/scoring/definitions';
import type { ReviewRun } from './ReviewProgress';

export type Reviewer = 'mate' | 'llm';

/** 评审端点：Mate 与 LLM 各一个 */
export interface ReviewTarget {
  /** GET 探测本机可用的 agent 工具；POST { tool } 发起 Mate 评审 */
  mateUrl: string;
  /** POST llmBody() 发起 LLM 评审 */
  llmUrl: string;
  /** LLM 评审的请求体；返回 null = 没有可用的模型配置（不发请求，转 onNotice） */
  llmBody: () => Record<string, unknown> | null;
  /** Mate 要评的维度数（进度条的总数）；只补评其中几个维度时按那几个的数算 */
  mateTotal: number;
  /** Mate 这次只评这几个维度（补评上次没评成的）；不传 = 全部重评 */
  dimensions?: string[];
  /** Mate 每维实测均值，进度估算用；默认按会话卡 70s */
  perDimMs?: number;
}

export interface ReviewHandlers {
  /** 评审开始（用于把页面切到「评审中」） */
  onStart?: (reviewer: Reviewer) => void;
  /** 评审产出整卡；failureNote 非空 = 有维度没评出来 */
  onDone: (card: Scorecard, failureNote?: string) => void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
}

interface StreamEvent {
  type: 'progress' | 'done' | 'error';
  done?: number; total?: number; current?: string;
  card?: Scorecard | null;
  failureNote?: string;
  message?: string;
}

/** 读一条 NDJSON 评审流：逐行回调；解析不了的行按评审失败处理 */
async function readReviewStream(res: Response, onEvent: (evt: StreamEvent) => void): Promise<void> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      onEvent(JSON.parse(line) as StreamEvent);
    }
  }
}

const NO_LLM_NOTICE = '未配置 LLM：先到「设置」页填好 baseUrl / apiKey / model 并保存，再回来运行 LLM 评审。确定性层（零 LLM）不受影响。';

export function useReviewRun(target: ReviewTarget, handlers: ReviewHandlers) {
  const [reviewer, setReviewer] = useState<Reviewer>('mate');
  const [mateTools, setMateTools] = useState<string[]>([]);
  const [mateTool, setMateTool] = useState('opencode');
  const [run, setRun] = useState<ReviewRun | null>(null);
  // 换了评审对象（同位复用不重挂载）后，旧评审流的晚到事件不再落到新对象上
  const tokenRef = useRef(0);
  const firstRef = useRef(true);
  useEffect(() => {
    if (firstRef.current) { firstRef.current = false; return; }
    tokenRef.current++;
    setRun(null);
  }, [target.mateUrl, target.llmUrl]);
  const handlersRef = useRef(handlers);
  useEffect(() => { handlersRef.current = handlers; });

  // 本机装了哪些 agent 工具（claude / opencode）；探测失败只影响 Mate 入口
  useEffect(() => {
    let cancelled = false;
    void fetch(target.mateUrl)
      .then(res => res.json() as Promise<{ tools?: string[] }>)
      .then(data => {
        if (cancelled) return;
        const tools = data.tools ?? [];
        setMateTools(tools);
        if (tools.length > 0) setMateTool(prev => (tools.includes(prev) ? prev : tools[0]));
      })
      .catch(() => { /* 探测失败静默，按钮禁用即可 */ });
    return () => { cancelled = true; };
  }, [target.mateUrl]);

  // override.dimensions：这次只评哪几个维度；传 undefined 表示全部重评（不看 target.dimensions）
  const start = useCallback(async (override?: { dimensions?: string[] }) => {
    if (run) return;
    const h = handlersRef.current;
    const mate = reviewer === 'mate';
    // 没有要补评的维度（列表为空）就是全部重评
    const wanted = override ? override.dimensions : target.dimensions;
    const dimensions = wanted?.length ? wanted : null;
    let url = target.mateUrl;
    let body: Record<string, unknown>;
    if (mate) {
      if (mateTools.length === 0) return;
      body = dimensions?.length ? { tool: mateTool, dimensions } : { tool: mateTool };
    } else {
      const llmBody = target.llmBody();
      if (!llmBody) { h.onNotice(NO_LLM_NOTICE); return; }
      url = target.llmUrl;
      body = llmBody;
    }
    const token = tokenRef.current;
    const stale = () => tokenRef.current !== token;
    const startedAt = Date.now();
    // Mate 一开始就按维度数打底（当前段按均值估算爬升）；LLM 等第一条进度事件给总数
    const total = mate ? dimensions?.length ?? target.mateTotal : 0;
    setRun({ reviewer, tool: mate ? mateTool : undefined, startedAt, done: 0, total, current: mate ? '评分中' : '' });
    h.onStart?.(reviewer);
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}) as { error?: string });
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      await readReviewStream(res, evt => {
        if (stale()) return;
        if (evt.type === 'progress') {
          setRun(r => r && { ...r, done: evt.done ?? r.done, total: evt.total ?? r.total, current: evt.current ?? '' });
        } else if (evt.type === 'done') {
          if (evt.card) handlersRef.current.onDone(evt.card, evt.failureNote);
          else throw new Error('未产出评分卡');
        } else if (evt.type === 'error') {
          throw new Error(evt.message ?? '评审失败');
        }
      });
    } catch (e) {
      if (!stale()) handlersRef.current.onError(e instanceof Error ? e.message : 'network error');
    } finally {
      if (!stale()) setRun(null);
    }
  }, [run, reviewer, mateTools, mateTool, target]);

  return { reviewer, setReviewer, mateTools, mateTool, setMateTool, run, start };
}

export type ReviewRunApi = ReturnType<typeof useReviewRun>;
