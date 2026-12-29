// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

'use client';

// Run 评分卡：一个 run 一张卡（只有一个会话的 run 也是它）。这里只做页面的编排——
// 取卡 / 重算 / 评审 / 人工复核 / 基线 / 评分配置，版式走评分卡骨架（scorecard/ScorecardView）。
// 评分口径在 lib/scoring，不在页面上。

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FlaskConicalIcon, RefreshCwIcon, SettingsIcon, ShareIcon, TargetIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { notifyError } from '@/components/NoticeHud';
import { BAY_NAME } from '@/lib/branding';
import { isSoloRunId, soloTaskIdOf } from '@/lib/run/identity';
import { useRunDataEpoch } from '@/lib/run/data-epoch';
import { useRunHostCaps } from '@/lib/run/host-caps';
import { loadProviderConfig } from '@/lib/ai-provider-config';
import type { Evidence, Scorecard } from '@/lib/scoring/definitions';
import { BUILTIN_DIMENSIONS } from '@/lib/scoring/definitions';
import { incompleteDimensionsOf } from '@/lib/scoring/core/review-dimensions';
import { ScoringCriteria } from '@/components/scoring/ScoringCriteria';
import { UserDimensionManager } from '@/components/scoring/UserDimensionManager';
import { ProfileManager } from '@/components/scoring/ProfileManager';
import { BenchReportDialog } from '@/components/scoring/BenchReportDialog';
import { ScorecardBanner, ScorecardView, type ScorecardState } from '@/components/scoring/scorecard/ScorecardView';
import { ReviewProgressCard } from '@/components/scoring/scorecard/ReviewProgress';
import { ReviewerActions } from '@/components/scoring/scorecard/ReviewerActions';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { MoreActions, type MoreAction } from '@/components/scoring/scorecard/MoreActions';
import { OUTDATED_TEXT } from '@/components/scoring/scorecard/score-view';
import { useReviewRun } from '@/components/scoring/scorecard/useReviewRun';

type CardState = 'ok' | 'none' | 'error';

/** Mate Agent 要评的维度数（有 LLM 子项的维度），进度条的总数 */
const MATE_DIM_TOTAL = BUILTIN_DIMENSIONS.filter(def => def.items.some(i => i.scorerKind === 'llm')).length;

/** 总分算式的一句话说明：权重与评分卡上实际使用的权重一致，没有卡时取维度定义里的默认权重 */
function formula(weightsUsed?: Record<string, number>): string {
  const weights = weightsUsed ?? Object.fromEntries(
    BUILTIN_DIMENSIONS.filter(def => (def.weightInTotal ?? 0) > 0).map(def => [def.id, def.weightInTotal!]),
  );
  return `总分 = 各维度得分 × 权重后相加，再按已评分的项占比折算。权重：${BUILTIN_DIMENSIONS
    .filter(def => (weights[def.id] ?? 0) > 0)
    .map(def => `${def.name} ${Math.round(weights[def.id] * 100)}%`)
    .join(' · ')}。任务没有完成时总分为 0，其他维度照常评分，供参考。`;
}

interface Snapshot {
  /** 取数时的数据纪元：与当前纪元不符即视为过期（显示加载态） */
  epoch: number;
  state: CardState;
  card: Scorecard | null;
}

export function RunScorecard({ runId, members, framework, onEvidence, actions }: {
  runId: string;
  /** run 的会话清单（证据芯片、逐会话结果用它们的名字） */
  members: Array<{ taskId: string; displayName: string }>;
  /** solo run 成员会话的 framework（同 sid 双行消歧——捕获行评捕获行）；bundle 无 */
  framework?: string;
  /** 证据去哪由宿主决定：跳到来源会话的那一轮 */
  onEvidence: (e: Evidence) => void;
  /** 宿主的动作（导出评分 JSON），挂在吸顶工具条尾部 */
  actions?: ReactNode;
}) {
  const { offline } = useRunHostCaps();
  const dataEpoch = useRunDataEpoch();
  const baseUrl = `/api/observe/run/${encodeURIComponent(runId)}/scorecard`;
  // 离线档案的 scorecard 按导出时解析的那一行归档（键无 query）：离线取卡不拼
  // framework 消歧参数，否则运行时带 query 的键对不上无 query 的档案键。
  const fw = !offline && framework ? `?framework=${encodeURIComponent(framework)}` : '';
  const cardUrl = baseUrl + fw;
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [recomputing, setRecomputing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [showUserDefs, setShowUserDefs] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [showBenchReport, setShowBenchReport] = useState(false);
  const [adjBusy, setAdjBusy] = useState(false);
  /** 设为基线 / 上传进行中（与评审互斥） */
  const [busy, setBusy] = useState(false);
  const [reportConfirm, setReportConfirm] = useState<{ latest: { totalScore?: number | null; completedAt?: string } } | null>(null);
  // 重算确认：卡上有评审结果或人工复核时，重算前先问一句（重算会把这些清掉）
  const [recomputeConfirm, setRecomputeConfirm] = useState(false);
  // 换 run（App Router 同位复用不重挂载）后旧请求的晚到响应不覆盖新卡
  const tokenRef = useRef(0);
  const tokenFirstRef = useRef(true);
  useEffect(() => {
    if (tokenFirstRef.current) { tokenFirstRef.current = false; return; }
    tokenRef.current++;
  }, [runId]);

  const read = useCallback(async (): Promise<Omit<Snapshot, 'epoch'>> => {
    try {
      const res = await fetch(cardUrl);
      if (!res.ok) return { state: 'error', card: null };
      const data = (await res.json()) as { scorecard: Scorecard | null; reason: string | null };
      return { state: data.scorecard ? 'ok' : 'none', card: data.scorecard };
    } catch {
      return { state: 'error', card: null };
    }
  }, [cardUrl]);

  // 纪元变化 → 重取；取数期间的旧快照按过期处理（显示加载态）
  useEffect(() => {
    let cancelled = false;
    void read().then(got => { if (!cancelled) setSnap({ ...got, epoch: dataEpoch }); });
    return () => { cancelled = true; };
  }, [read, dataEpoch]);

  const fresh = snap != null && snap.epoch === dataEpoch;
  const card = fresh ? snap.card : null;

  async function recompute() {
    if (recomputing) return;
    setRecomputing(true);
    const token = tokenRef.current;
    try {
      const res = await fetch(cardUrl, { method: 'POST' });
      const data = (await res.json().catch(() => null)) as { scorecard: Scorecard | null; error?: string } | null;
      if (!res.ok) {
        notifyError('重算失败', String(data?.error ?? res.status));
        return;
      }
      if (token !== tokenRef.current) return;
      setSnap({ epoch: dataEpoch, state: data?.scorecard ? 'ok' : 'none', card: data?.scorecard ?? null });
    } catch {
      notifyError('重算失败', 'Network error');
    } finally {
      setRecomputing(false);
    }
  }

  /** 请求重算：卡上有评审结果或人工复核时先确认，否则直接重算 */
  function requestRecompute() {
    if (locked || recomputing) return;
    const reviewed = card?.review != null;
    const adjudicated = card?.dimensions.some(d => d.items.some(it => it.adjState != null)) ?? false;
    if (reviewed || adjudicated) { setRecomputeConfirm(true); return; }
    void recompute();
  }

  // 上次评审没评成的维度：有就只补评这几个（本机 Agent）
  const incomplete = useMemo(() => incompleteDimensionsOf(card), [card]);
  const incompleteLabels = incomplete.map(id => BUILTIN_DIMENSIONS.find(d => d.id === id)?.name ?? id);
  // 评审（Mate Agent / LLM）：入口、进度流读取与骨架共用；这里只定端点与结果怎么落
  const review = useReviewRun(
    {
      mateUrl: `${baseUrl}/mate-agent${fw}`,
      llmUrl: `${baseUrl}/semantic${fw}`,
      llmBody: () => {
        const cfg = loadProviderConfig();
        return cfg?.apiKey && cfg.baseUrl && cfg.model
          ? { provider: { baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model } }
          : null;
      },
      mateTotal: MATE_DIM_TOTAL,
      dimensions: incomplete,
    },
    {
      onStart: () => { setNotice(null); setReviewError(null); },
      onDone: (got, failureNote) => {
        setSnap({ epoch: dataEpoch, state: 'ok', card: got });
        // 评审只完成了一部分：哪几项没评出来、为什么，说明由服务端写全，页面照实显示
        if (failureNote) setNotice(failureNote);
      },
      onError: setReviewError,
      onNotice: setNotice,
    },
  );
  const reviewing = review.run != null;
  const locked = recomputing || reviewing || busy;

  /** 疑似点人工复核：确认一条（problem=有问题扣分 / fine=没问题出池），服务端返回重聚合后的整卡 */
  async function adjudicate(itemId: string, e: Evidence, confirmed: 'problem' | 'fine') {
    setAdjBusy(true);
    try {
      const res = await fetch(`${baseUrl}/adjudicate${fw}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId, member: e.member ?? null, turnIndex: e.turnIndex, label: e.label, confirmed }),
      });
      const data = await res.json();
      if (!res.ok || !data?.framework) { setNotice(data.error ?? `HTTP ${res.status}`); return; }
      setSnap({ epoch: dataEpoch, state: 'ok', card: data as Scorecard });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'network error');
    } finally {
      setAdjBusy(false);
    }
  }

  /** 把这个 run 设为其任务类型的基线样例 */
  async function setBaseline() {
    setBusy(true);
    try {
      const res = await fetch(`${baseUrl}/baseline${fw}`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) { setNotice(data.error ?? `HTTP ${res.status}`); return; }
      setNotice(`已设为 ${data.taskType} 类基线「${data.label}」（${data.metricsCount} 项度量）。之后重算时，「完成效率」会与它比较。`);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'network error');
    } finally {
      setBusy(false);
    }
  }

  // 评分上传（单会话的 run）：把评分卡快照写到数据湖的实验记录里；已有快照时先确认
  const soloTaskId = isSoloRunId(runId) ? soloTaskIdOf(runId) : null;
  const lakeNotes = useCallback((body?: Record<string, unknown>): Promise<Response> =>
    fetch('/api/ingest/lake', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'lake-notes', sid: soloTaskId, ...(body ?? {}) }),
    }), [soloTaskId]);
  const uploadToLake = useCallback(async () => {
    setBusy(true);
    try {
      const res = await lakeNotes({ kind: 'scorecard' });
      const data = await res.json() as { error?: string; records?: unknown[] };
      if (!res.ok) {
        setNotice(`上传 ${BAY_NAME} 失败：${data.error ?? `HTTP ${res.status}`}——本地评分卡不受影响，稍后重试即可。`);
        return;
      }
      const latest = (data.records ?? []).filter((r): r is { type: string; totalScore?: number | null } =>
        typeof r === 'object' && r !== null && (r as { type?: string }).type === 'scorecard').pop();
      setNotice(`已上传 ${BAY_NAME}：评分卡快照已覆盖${latest?.totalScore != null ? `（总分 ${Math.round(latest.totalScore * 100)}）` : ''}。`);
    } catch (e) {
      setNotice(`上传 ${BAY_NAME} 失败：${e instanceof Error ? e.message : 'network error'}——本地评分卡不受影响，稍后重试即可。`);
    } finally {
      setBusy(false);
    }
  }, [lakeNotes]);
  const reportToLake = useCallback(async () => {
    setNotice(null);
    setBusy(true);
    try {
      const res = await lakeNotes();
      const data = await res.json() as { error?: string; records?: Array<{ type?: string; totalScore?: number | null; completedAt?: string }> };
      if (!res.ok) {
        setNotice(`上传 ${BAY_NAME} 失败：${data.error ?? `HTTP ${res.status}`}`);
        return;
      }
      const snaps = (data.records ?? []).filter(r => r.type === 'scorecard');
      if (snaps.length > 0) { setReportConfirm({ latest: snaps[snaps.length - 1] }); return; }
      await uploadToLake();
    } catch (e) {
      setNotice(`上传 ${BAY_NAME} 失败：${e instanceof Error ? e.message : 'network error'}`);
    } finally {
      setBusy(false);
    }
  }, [lakeNotes, uploadToLake]);

  if (fresh && snap.state === 'none') return null;

  const rootTaskId = card?.meta?.rootTaskId;
  const memberLabel = (taskId: string): string => {
    if (taskId === rootTaskId && members.length > 1) return '发起会话';
    return members.find(m => m.taskId === taskId)?.displayName ?? taskId;
  };
  const reviewingLlm = review.run?.reviewer === 'llm';
  const fetchFailed = fresh && snap.state === 'error';
  // 评审没跑成不等于没有分：卡还在就照常展示，只在上方说明评审失败的原因；
  // 卡本身取不到（或评审失败时连卡都没有）才进错误态
  const reviewFailed = reviewError != null && card != null && card.status !== 'aborted';
  const viewState: ScorecardState = (reviewError != null && !reviewFailed) || fetchFailed ? 'error' : reviewingLlm || !fresh ? 'loading' : 'ok';
  const viewError = reviewError && !reviewFailed ? reviewError : fetchFailed ? '评分卡取不到' : null;
  const completed = card?.status === 'completed';

  const moreActions: MoreAction[] = [
    {
      id: 'recompute', label: '重算', icon: <RefreshCwIcon className="size-4" />, onClick: requestRecompute, disabled: locked, busy: recomputing,
      title: '重新计算规则评分（不调用模型）；评审进行中不可用',
    },
    ...(completed && card!.taskType === 'operator' ? [{
      id: 'bench', label: '基准测试填报', icon: <FlaskConicalIcon className="size-4" />, onClick: () => setShowBenchReport(true), disabled: locked,
      title: '填入基准测试排行榜总分（百分制）；没有填写时这一项不出分',
    }] : []),
    ...(completed && soloTaskId ? [{
      id: 'lake', label: '评分上传', icon: <ShareIcon className="size-4" />, onClick: () => void reportToLake(), disabled: locked, busy: busy,
      title: `把当前评分卡快照上传到 ${BAY_NAME} 的实验记录；已有快照时覆盖（先确认）`,
    }] : []),
    ...(completed && card!.taskType !== 'unknown' ? [{
      id: 'baseline', label: '设为基线', icon: <TargetIcon className="size-4" />, onClick: () => void setBaseline(), disabled: locked, busy: busy,
      title: '把这次运行的用量设为同类任务的基线；之后「完成效率」都与它比较',
    }] : []),
    {
      id: 'profile', label: '评分配置', icon: <SettingsIcon className="size-4" />, onClick: () => setShowProfile(true), disabled: locked,
      title: '选择评哪些维度、每一项占多少比重，也可以添加自定义维度',
    },
  ];

  return (
    <div data-run-scorecard={viewState}>
      <ScorecardView
        // 离线档案里只有卡：评审、重算、基线、配置这些要服务端的动作不出现，导出照常
        toolbar={{
          leading: <span className="text-[15px] font-semibold" data-run-score-title>评分</span>,
          actions: offline ? undefined : (
            <>
              <ReviewerActions review={review} disabled={recomputing || busy} incomplete={incomplete} incompleteLabels={incompleteLabels} />
              <MoreActions actions={moreActions} />
            </>
          ),
          trailing: actions,
        }}
        state={viewState}
        loadingText="正在计算评分…"
        error={viewError}
        reviewFailure={reviewFailed ? reviewError : null}
        errorActions={(
          <Button variant="outline" size="sm" className="rounded-full" onClick={() => { if (reviewError) setReviewError(null); else void read().then(got => setSnap({ ...got, epoch: dataEpoch })); }}>
            {reviewError ? '返回评分卡' : '重试'}
          </Button>
        )}
        // 评分定义更新后，已有的卡不改写：说明原因，请用户重新计算（没评审过的卡）或重新评审
        outdated={card?.outdated && card.status !== 'aborted' && (
          <ScorecardBanner tone="warn" data-scorecard-outdated={card.outdated}>
            <p className="min-w-0 flex-1">{OUTDATED_TEXT[card.outdated]}</p>
            {!offline && (
              <Button size="sm" className="h-7 shrink-0 rounded-full px-3 text-xs" disabled={locked} onClick={() => void (card.review ? review.start() : recompute())}>
                {card.review ? '重新评审' : '重新计算'}
              </Button>
            )}
          </ScorecardBanner>
        )}
        notice={notice}
        progress={review.run && <ReviewProgressCard run={review.run} />}
        card={card}
        aborted={card?.status === 'aborted' && (
          <div className="flex items-start gap-2 rounded-2xl bg-amber-500/10 px-4 py-3 text-[13px] text-amber-700 dark:text-amber-400" data-scorecard-aborted>
            <span className="font-medium">评价中止：发起会话被截断</span>
            <span className="text-muted-foreground">这次运行的记录不完整（发起会话被截断），无法判断任务是否完成，所以不评分。</span>
          </div>
        )}
        memberLabel={memberLabel}
        onEvidence={e => onEvidence(e.member ? e : { ...e, member: rootTaskId ?? runId })}
        onAdjudicate={(iid, e, c) => void adjudicate(iid, e, c)}
        adjBusy={adjBusy}
        onRequestReview={() => { if (!locked) void review.start(); }}
        criteria={(
          <>
            <p className="text-xs leading-relaxed text-muted-foreground">
              能直接从记录里算出的项由代码计算，可以随时重算；需要理解内容才能判断的项，要点「运行评审」后才有分数；基准测试成绩按填报计算（没有填写时这一项不出分）。
            </p>
            <ScoringCriteria definitions={BUILTIN_DIMENSIONS} formula={formula(card?.framework.weightsUsed)} profilesUrl="/api/observe/scoring/profiles" />
          </>
        )}
      />
      <UserDimensionManager open={showUserDefs} onOpenChange={setShowUserDefs} onChanged={() => { if (!locked) requestRecompute(); }} taskId={rootTaskId} framework={framework} />
      <ProfileManager open={showProfile} onOpenChange={setShowProfile} onChanged={() => { if (!locked) requestRecompute(); }} onOpenD7={() => { setShowProfile(false); setShowUserDefs(true); }} />
      <ConfirmDialog
        open={reportConfirm != null}
        onOpenChange={o => { if (!o) setReportConfirm(null); }}
        title="评分上传确认"
        confirmLabel="确认上传"
        onConfirm={() => void uploadToLake()}
        description={
          <>
            {BAY_NAME} 上已有这个会话的评分卡快照
            {reportConfirm?.latest?.totalScore != null ? `（总分 ${Math.round(reportConfirm.latest.totalScore * 100)}${reportConfirm.latest.completedAt ? `，评于 ${reportConfirm.latest.completedAt.slice(0, 16).replace('T', ' ')}` : ''}）` : ''}。确认用当前快照覆盖？旧快照只留在 git 提交历史里，记录中不再保留。
          </>
        }
      />
      <ConfirmDialog
        open={recomputeConfirm}
        onOpenChange={setRecomputeConfirm}
        title="重算评分卡"
        confirmLabel="确认重算"
        onConfirm={() => void recompute()}
        description={
          <>
            重算会按记录里能直接算出的项重新生成评分卡
            {card?.review ? `，已有的${card.review.reviewer === 'mate' ? '本机 Agent 评审' : '模型评审'}结果会被清掉，之后需要重新运行评审` : ''}
            {card?.dimensions.some(d => d.items.some(it => it.adjState != null)) ? '，人工复核的结论也会清掉' : ''}。确认重算？
          </>
        }
      />
      <BenchReportDialog open={showBenchReport} onOpenChange={setShowBenchReport} runId={runId} onSaved={() => {
        // 填报是读时覆盖：GET 刷新即生效，不整卡重算（不动评审卡）；未跑评审时提醒
        void read().then(got => {
          setSnap({ ...got, epoch: dataEpoch });
          if (got.card && !got.card.review) {
            setNotice('基准测试填报已保存（立即生效）。当前评分还没有运行过评审，需要判断的项还没有分数，建议运行一次评审。');
          }
        });
      }} />
    </div>
  );
}
