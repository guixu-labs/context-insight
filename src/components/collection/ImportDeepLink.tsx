// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

"use client";

// 「导入到 insight」深链的消费执行体（设计稿 §6.2：导入归 insight，viewer 只给跳转
// 链接；参数契约见 lib/import-deeplink）。两步：
//
// ① 挂载只做只读预检（serverLakeConfigStatus：服务端配置了数据仓没有）→ 确认卡。
//    深链可以被任何网页用 window.open 打开，而 src/proxy.ts / origin-guard 依赖「页面
//    导航无写副作用」的不变量——写操作必须等用户在本页点击「导入」之后才开始，
//    一律确认、不按 Sec-Fetch-Site 门控。viewer 侧按钮的语义是「在 insight 里打开
//    导入向导」，这一步就是向导的第一屏。
// ② 点击后按目标类型走既有动作——不新建 API、不改动作形状：
//    会话   POST /api/ingest/lake {action:'import', sid, recording}
//           → 200 { result, insightUrl }。insightUrl 是服务端回传的权威深链
//             （/run/solo:<taskId>?framework=<DB 行记录类>，session-link 契约：导入前
//             framework 不可知，禁止预拼），成功后整页跳过去
//    运行包 POST /api/ingest/lake {action:'bundle-import', runId, paradigm?}
//           → { jobId, state }，再每秒轮询 /api/ingest/import-bundle/status 到终态，
//             成功跳 /run/<runId>
// 与导入向导（ImportDialog）同一组接口与判定（importResultMessage / 凭据类错误码 /
// 未配置预检）。整页跳转（window.location）而非 router.push：导入改了本地库，新页面
// 要拿全新数据（与向导收尾的 reload 同理）。

import { useEffect, useState } from "react";
import type { BundleJobState } from "@/components/collection/steps/ImportProgress";
import { importResultMessage } from "@/components/ingest/lake-ui";
import { AppLink } from "@/components/layout/navigation";
import { Button, buttonVariants } from "@/components/ui/button";
import { LoadState } from "@/components/ui/loading";
import { runHrefOf, type ImportTarget } from "@/lib/import-deeplink";
import { isCredentialErrorCode, serverLakeConfigStatus } from "@/lib/lake-token-prompt";
import { cn } from "@/lib/utils";

type Phase = "checking" | "ready" | "importing" | "polling" | "navigating" | "error";

interface Failure {
  message: string;
  /** 凭据类失败（no-credentials / auth-failed / forbidden）：附「去设置页更新凭据」指引 */
  credential: boolean;
  /** 服务端未配置数据仓地址：附「去设置页配置」指引 */
  unconfigured: boolean;
}

const fail = (message: string, extra: Partial<Failure> = {}): Failure => ({ message, credential: false, unconfigured: false, ...extra });

/** 深链缺参数（viewer 不会发出这种链接；手工拼错时给出路） */
const MISSING_PARAM_MESSAGE = "链接缺少导入目标：需要 ?sid=<会话 id>&recording=<capture|native>（会话）或 ?runId=<运行包 id>[&paradigm=<目录>]（运行包）。";

const POLL_INTERVAL_MS = 1000;
/** 轮询上限：运行包导入是后台 job，大包可能要几分钟；超过后不再空转，提示去资产库查看 */
const MAX_POLL_TICKS = 600;
/** 状态查询连续失败（job 过期 / 服务重启）这么多次就放弃 */
const MAX_STATUS_FAILURES = 5;

const LAKE_HEADERS = { "Content-Type": "application/json" };

function targetLabel(target: ImportTarget | null): string {
  if (!target) return "";
  if (target.kind === "session") {
    return `会话 ${target.sid} · ${target.recording === "native" ? "原生记录" : "抓取记录"}`;
  }
  return `运行包 ${target.runId}${target.paradigm ? ` · 目录 ${target.paradigm}` : " · 全仓搜索"}`;
}

export function ImportDeepLink({ target }: { target: ImportTarget | null }) {
  const [phase, setPhase] = useState<Phase>(target ? "checking" : "error");
  const [failure, setFailure] = useState<Failure | null>(target ? null : fail(MISSING_PARAM_MESSAGE));
  const [job, setJob] = useState<BundleJobState | null>(null);
  /** 成功后的跳转目标（自动跳转之外给一个兜底链接）与一句话结果 */
  const [href, setHref] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /** 写流程的发起次数：0 = 用户还没点「导入」（一个写请求都不发）；≥1 = 第 N 次发起 */
  const [attempt, setAttempt] = useState(0);
  /** 只读预检的重跑计数（预检失败后点「重新检查」） */
  const [precheck, setPrecheck] = useState(0);

  // ① 只读预检（挂载时 / 「重新检查」后）：与导入向导同款——服务端未配置数据仓 → 直接
  //    指引设置页（数据动作的远端一律服务端单源解析）。这里不发任何写请求
  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    void (async () => {
      const server = await serverLakeConfigStatus();
      if (cancelled) return;
      if (!server.configured) {
        setFailure(fail("尚未配置数据仓地址", { unconfigured: true }));
        setPhase("error");
        return;
      }
      setFailure(null);
      setPhase("ready");
    })();
    return () => {
      cancelled = true;
    };
  }, [target, precheck]);

  // ② 写流程：只在用户点「导入」（或确认之后的「重试」）后运行——attempt 由 0 变 1 才开始
  useEffect(() => {
    if (!target || attempt === 0) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => { if (timer) clearTimeout(timer); };
    const failWith = (f: Failure) => {
      if (cancelled) return;
      setFailure(f);
      setPhase("error");
    };
    const go = (url: string, summary: string | null) => {
      if (cancelled) return;
      setHref(url);
      setNote(summary);
      setPhase("navigating");
      window.location.assign(url);
    };
    const settleJob = (j: BundleJobState, runId: string) => {
      if (j.step === "done") {
        const extra = [
          j.missingFile > 0 ? `缺文件 ${j.missingFile}` : null,
          j.failed > 0 ? `失败 ${j.failed}` : null,
        ].filter(Boolean);
        go(runHrefOf(runId), `完成：新导入 ${j.imported} · 已存在 ${j.existing}${extra.length > 0 ? ` · ${extra.join(" · ")}` : ""}`);
      } else {
        failWith(fail(j.error ?? "导入失败"));
      }
    };
    void (async () => {
      const body = target.kind === "session"
        ? { action: "import", sid: target.sid, recording: target.recording }
        : { action: "bundle-import", runId: target.runId, ...(target.paradigm ? { paradigm: target.paradigm } : {}) };
      let data: Record<string, unknown>;
      try {
        const res = await fetch("/api/ingest/lake", { method: "POST", headers: LAKE_HEADERS, body: JSON.stringify(body) });
        data = await res.json().catch(() => ({})) as Record<string, unknown>;
        if (!res.ok) {
          failWith(fail(String(data.error ?? `导入失败（HTTP ${res.status}）`), { credential: isCredentialErrorCode(data.code) }));
          return;
        }
      } catch (e) {
        failWith(fail(e instanceof Error ? e.message : "网络错误"));
        return;
      }
      if (target.kind === "session") {
        // 只认响应回传的权威深链：framework = 刚落库行的记录类，导入前无从预拼
        const url = typeof data.insightUrl === "string" && data.insightUrl ? data.insightUrl : null;
        if (!url) {
          failWith(fail("导入响应缺少运行页链接"));
          return;
        }
        const result = (data.result ?? {}) as { imported?: boolean; reason?: string };
        go(url, result.imported === false ? importResultMessage(result) : null);
        return;
      }
      // 运行包：POST 内同步物化并建 job，随后轮询到终态
      const runId = target.runId;
      const jobId = typeof data.jobId === "string" ? data.jobId : "";
      if (!jobId) {
        failWith(fail("导入响应缺少 jobId"));
        return;
      }
      const first = (data.state ?? null) as BundleJobState | null;
      if (first) setJob(first);
      if (first && (first.step === "done" || first.step === "error")) {
        settleJob(first, runId);
        return;
      }
      setPhase("polling");
      let ticks = 0;
      let statusFailures = 0;
      const poll = async () => {
        if (cancelled) return;
        ticks += 1;
        try {
          const res = await fetch(`/api/ingest/import-bundle/status?jobId=${encodeURIComponent(jobId)}`);
          if (!res.ok) {
            statusFailures += 1;
          } else {
            statusFailures = 0;
            const j = ((await res.json()).job ?? null) as BundleJobState | null;
            if (j) {
              setJob(j);
              if (j.step === "done" || j.step === "error") {
                settleJob(j, runId);
                return;
              }
            }
          }
        } catch {
          statusFailures += 1;
        }
        if (cancelled) return;
        if (statusFailures >= MAX_STATUS_FAILURES) {
          failWith(fail(`查不到导入任务的状态（jobId ${jobId}）：服务可能已重启。导入是幂等的，可先到资产库确认，再重新打开本链接。`));
          return;
        }
        if (ticks >= MAX_POLL_TICKS) {
          failWith(fail("导入仍在进行，已超过等待上限。可稍后到资产库查看，或重新打开本链接确认。"));
          return;
        }
        timer = setTimeout(poll, POLL_INTERVAL_MS);
      };
      timer = setTimeout(poll, POLL_INTERVAL_MS);
    })();
    return () => {
      cancelled = true;
      stop();
    };
  }, [target, attempt]);

  /** 确认卡上的「导入」：写流程从这里开始（也是确认后「重试」的入口） */
  function startImport(): void {
    setFailure(null);
    setJob(null);
    setPhase("importing");
    setAttempt(a => a + 1);
  }

  /** 错误卡上的按钮：确认后的失败 → 重发写流程（用户已点过「导入」）；预检失败 → 只读重检，
   *  通过了回到确认卡，仍要再点「导入」 */
  function retry(): void {
    if (attempt > 0) {
      startImport();
      return;
    }
    setFailure(null);
    setPhase("checking");
    setPrecheck(p => p + 1);
  }

  const importedSoFar = (job?.imported ?? 0) + (job?.existing ?? 0);

  return (
    <main className="mx-auto w-full max-w-xl px-6 py-12">
      <section className="rounded-2xl border border-border/50 bg-card/60 p-6 shadow-[0_1px_2px_rgba(0,0,0,0.03),0_20px_48px_-24px_rgba(0,0,0,0.25)] backdrop-blur-2xl backdrop-saturate-150">
        <h2 className="text-sm font-semibold tracking-tight text-foreground">从数据仓导入</h2>
        {target && (
          <p data-import-target className="mt-1 font-mono text-xs text-muted-foreground break-all">{targetLabel(target)}</p>
        )}

        {phase === "checking" && <LoadState label="正在检查数据仓配置…" className="py-10" />}

        {phase === "ready" && target && (
          <div data-testid="import-deeplink-confirm" className="space-y-4 pt-4">
            <p className="text-xs leading-relaxed text-muted-foreground">
              从 contextbay-viewer 发起的导入。点击「导入」后，把{target.kind === "session" ? "该会话" : "该运行包"}
              从数据仓取回并导入 insight 本地库，完成后打开运行页。
            </p>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
              {target.kind === "session" ? (
                <>
                  <dt className="text-muted-foreground">会话</dt>
                  <dd className="font-mono break-all">{target.sid}</dd>
                  <dt className="text-muted-foreground">记录</dt>
                  <dd>{target.recording === "native" ? "原生记录（native）" : "抓取记录（capture）"}</dd>
                </>
              ) : (
                <>
                  <dt className="text-muted-foreground">运行包</dt>
                  <dd className="font-mono break-all">{target.runId}</dd>
                  <dt className="text-muted-foreground">目录</dt>
                  <dd className="font-mono break-all">{target.paradigm ?? "全仓搜索"}</dd>
                </>
              )}
            </dl>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={startImport}>导入</Button>
              <AppLink href="/" className={buttonVariants({ variant: "ghost", size: "sm" })}>返回资产库</AppLink>
            </div>
          </div>
        )}

        {phase === "importing" && (
          <LoadState label={target?.kind === "session" ? "正在从数据仓导入会话…" : "正在从数据仓取回运行包…"} className="py-10" />
        )}

        {phase === "polling" && (
          <div className="space-y-3 pt-4">
            <div role="status" aria-live="polite" className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
              <span>
                导入进度：{importedSoFar}/{job?.total ?? 0}
                {job?.step === "validate" ? " · 校验 manifest…" : job?.step === "store" ? " · 写入 manifest…" : ""}
              </span>
            </div>
            {job?.currentSid && (
              <p className="truncate font-mono text-xs text-muted-foreground" title={job.currentSid}>{job.currentSid}</p>
            )}
          </div>
        )}

        {phase === "navigating" && (
          <div className="space-y-3 pt-4">
            <p role="status" className="text-emerald-600 dark:text-emerald-400">
              导入成功，正在打开运行页…
              {note ? <span className="mt-1 block text-xs text-muted-foreground">{note}</span> : null}
            </p>
            {href && (
              <a href={href} className={cn(buttonVariants({ variant: "outline", size: "sm" }))}>没有自动跳转？点这里打开</a>
            )}
          </div>
        )}

        {phase === "error" && failure && (
          <div role="alert" className="space-y-3 pt-4">
            <p className="text-sm text-red-600 dark:text-red-400 break-words whitespace-pre-wrap">{failure.message}</p>
            {failure.unconfigured && (
              <p className="text-xs text-muted-foreground">请先在设置页填写数据仓地址与推送凭据，然后回到本页重新检查。</p>
            )}
            {failure.credential && (
              <p className="text-xs text-muted-foreground">数据仓拒绝了访问：请在设置页更新该地址的推送凭据，然后重试。</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {target && <Button size="sm" onClick={retry}>{attempt > 0 ? "重试" : "重新检查"}</Button>}
              {(failure.unconfigured || failure.credential) && (
                <AppLink href="/settings" className={buttonVariants({ variant: "outline", size: "sm" })}>去设置页</AppLink>
              )}
              <AppLink href="/" className={buttonVariants({ variant: "ghost", size: "sm" })}>返回资产库</AppLink>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
