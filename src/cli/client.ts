// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import { ApiError, NetworkError } from './errors';
import type {
  ApiSessionListResponse,
  ApiSessionDetailResponse,
  ApiGlobalStatsResponse,
  ApiSessionStatsResponse,
  ApiExecutionsResponse,
  ApiTurnsResponse,
  ApiTurnDetailResponse,
  ApiSearchResponse,
  WorkflowTree,
  ApiBridgesResponse,
  ApiImportResponse,
  ApiImportableSessionsResponse,
  ApiDeleteResponse,
  ApiAnalyzeWorkflowResponse,
  ApiTestProviderResponse,
  ApiAIProviderConfig,
  ApiUploadResponse,
  ApiImportBundleJob,
  ApiRunsResponse,
  ApiRunDetailResponse,
  ApiRunMembership,
} from './types';
import { soloRunIdOf } from '@/lib/run/identity';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline as pipelineAsync } from 'node:stream/promises';

export interface ClientConfig {
  baseUrl: string;
  timeout: number;
  retries: number;
  retryDelay: number;
  authToken?: string;
}

export class InsightClient {
  private config: ClientConfig;

  constructor(baseUrl: string = 'http://localhost:21025', config?: Partial<ClientConfig>) {
    this.config = {
      baseUrl,
      timeout: 15000,
      retries: 2,
      retryDelay: 1000,
      ...config,
    };
  }

  getConfig(): ClientConfig {
    return { ...this.config };
  }

  /** 会话身份 → run 端点动态段。所有「按 taskId 取会话」的请求都从这里拼：
   *  给了 framework 就是 solo:<taskId>:<framework>（同 taskId 多行时精确命中
   *  那一行），不给就是旧写法 solo:<taskId>（服务端按默认规则选行） */
  private soloRunSegment(taskId: string, framework?: string | null): string {
    return encodeURIComponent(soloRunIdOf(taskId, framework));
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    apiPath: string,
    params?: Record<string, string | number | boolean>,
    body?: Record<string, unknown>,
    timeoutOverride?: number,
  ): Promise<T> {
    const url = new URL(apiPath, this.config.baseUrl);
    if (params && method === 'GET') {
      for (const [key, val] of Object.entries(params)) {
        url.searchParams.set(key, String(val));
      }
    }

    const requestTimeout = timeoutOverride ?? this.config.timeout;

    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= this.config.retries; attempt++) {
      try {
        const init: RequestInit = {
          method,
          headers: {
            'Content-Type': 'application/json',
            ...(this.config.authToken ? { Authorization: `Bearer ${this.config.authToken}` } : {}),
          },
          signal: AbortSignal.timeout(requestTimeout),
        };
        if (body && (method === 'POST' || method === 'DELETE')) {
          init.body = JSON.stringify(body);
        }

        const res = await fetch(url.toString(), init);
        if (!res.ok) {
          const errorBody = await res.text();
          let errorMessage: string;
          try {
            const parsed = JSON.parse(errorBody);
            errorMessage = parsed.error ?? errorBody;
          } catch {
            errorMessage = errorBody;
          }
          if (res.status >= 400 && res.status < 500) {
            throw new ApiError(res.status, errorMessage, false);
          }
          throw new ApiError(res.status, errorMessage, true);
        }

        return await res.json() as T;
      } catch (err) {
        lastError = err instanceof ApiError
          ? err
          : new NetworkError(err instanceof Error ? err.message : String(err));

        if (err instanceof ApiError && !err.retryable) throw err;
        if (attempt < this.config.retries) {
          await new Promise(r => setTimeout(r, this.config.retryDelay * (attempt + 1)));
        }
      }
    }
    throw lastError ?? new NetworkError('Unknown error');
  }

  /** 会话列表（资产列表端点的会话视图）：固定 kind=session——不带 kind 时端点
   *  返回会话与 run 混排，run 行没有会话字段。offset（按条跳过）优先于 page。 */
  async listSessions(opts?: {
    page?: number;
    pageSize?: number;
    offset?: number;
    isSubagent?: boolean;
    user?: string;
  }): Promise<ApiSessionListResponse> {
    const params: Record<string, string | number | boolean> = { kind: 'session' };
    if (opts?.page) params.page = opts.page;
    if (opts?.pageSize) params.pageSize = opts.pageSize;
    if (opts?.offset != null) params.offset = opts.offset;
    if (opts?.isSubagent !== undefined) params.isSubagent = opts.isSubagent;
    if (opts?.user) params.user = opts.user;
    return this.request<ApiSessionListResponse>('GET', '/api/observe/data', params);
  }

  /** 会话详情（solo run 成员视图）。framework：同 taskId 有多行（原生 / 抓取）时
   *  指定看哪一行；不给则由服务端按默认规则选行 */
  async getSession(taskId: string, framework?: string | null): Promise<ApiSessionDetailResponse> {
    // run-first 刀J：session 端点退役——按 taskId 的会话详情走其 solo run 的
    // 成员视图（member-detail 转发，响应形状与原 session 详情逐字段一致）
    return this.request<ApiSessionDetailResponse>('GET', `/api/observe/run/${this.soloRunSegment(taskId, framework)}/member-detail`);
  }

  async getStats(taskId?: string, framework?: string | null): Promise<ApiGlobalStatsResponse | ApiSessionStatsResponse> {
    const params: Record<string, string> = {};
    if (taskId) params.taskId = taskId;
    if (taskId && framework) params.framework = framework;
    return this.request<ApiGlobalStatsResponse | ApiSessionStatsResponse>('GET', '/api/observe/stats', params);
  }

  async getExecutions(taskId: string): Promise<ApiExecutionsResponse> {
    return this.request<ApiExecutionsResponse>('GET', '/api/observe/executions', { taskId });
  }

  async getTurns(taskId: string, opts?: { isSubagent?: boolean; role?: string; framework?: string | null }): Promise<ApiTurnsResponse> {
    // 成员富轮次（run member-turns 转发；framework 由 scope 成员消歧行注入——
    // 要看哪一行由 run id 指定）
    const params: Record<string, string | boolean> = {};
    if (opts?.isSubagent !== undefined) params.isSubagent = opts.isSubagent;
    if (opts?.role) params.role = opts.role;
    return this.request<ApiTurnsResponse>('GET', `/api/observe/run/${this.soloRunSegment(taskId, opts?.framework)}/member-turns`, params);
  }

  async getTurnDetail(turnId: string): Promise<ApiTurnDetailResponse> {
    // turnId 全局唯一：顶级 turn 详情（session/turns/[turnId] 的刀J 迁移位）
    return this.request<ApiTurnDetailResponse>('GET', `/api/observe/turn/${encodeURIComponent(turnId)}`);
  }

  async searchTurns(taskId: string, keyword: string, framework?: string | null): Promise<ApiSearchResponse> {
    return this.request<ApiSearchResponse>('GET', `/api/observe/run/${this.soloRunSegment(taskId, framework)}/turns/search`, { keyword });
  }

  async getWorkflow(taskId: string, framework?: string | null): Promise<WorkflowTree> {
    return this.request<WorkflowTree>('GET', `/api/observe/run/${this.soloRunSegment(taskId, framework)}/workflow`);
  }

  async getBridges(taskId: string, framework?: string | null): Promise<ApiBridgesResponse> {
    return this.request<ApiBridgesResponse>('GET', `/api/observe/run/${this.soloRunSegment(taskId, framework)}/bridges`);
  }

  async importSession(source: string, filePath: string, sessionId: string): Promise<ApiImportResponse> {
    return this.request<ApiImportResponse>('POST', '/api/ingest/import-file', undefined, {
      source,
      filePath,
      sessionId,
    }, 60000);
  }

  async listImportableSessions(source: string, filePath: string): Promise<ApiImportableSessionsResponse> {
    return this.request<ApiImportableSessionsResponse>('POST', '/api/ingest/import-file/sessions', undefined, {
      source,
      filePath,
    });
  }

  // ── Run 观测域（workflow-bundle）────────────────────────────

  /** 导入 workflow-bundle 目录：校验通过立即返回 jobId，会话在后台全量导入。 */
  async importBundle(dirPath: string): Promise<{ ok: boolean; jobId: string; runId: string }> {
    return this.request<{ ok: boolean; jobId: string; runId: string }>(
      'POST',
      '/api/ingest/import-bundle',
      undefined,
      { dirPath },
    );
  }

  /** 导入 job 进度轮询（job 注册表进程内，完成态保留 10 分钟）。 */
  async getImportBundleStatus(jobId: string): Promise<{ job: ApiImportBundleJob }> {
    return this.request<{ job: ApiImportBundleJob }>(
      'GET',
      '/api/ingest/import-bundle/status',
      { jobId },
    );
  }

  async listRuns(): Promise<ApiRunsResponse> {
    return this.request<ApiRunsResponse>('GET', '/api/observe/runs');
  }

  async getRun(runId: string): Promise<ApiRunDetailResponse> {
    return this.request<ApiRunDetailResponse>('GET', `/api/observe/run/${encodeURIComponent(runId)}`);
  }

  async deleteRun(runId: string): Promise<{ ok: boolean; runId: string }> {
    return this.request<{ ok: boolean; runId: string }>(
      'DELETE',
      `/api/observe/run/${encodeURIComponent(runId)}`,
    );
  }

  async getRunBySession(taskId: string): Promise<{ taskId: string; memberships: ApiRunMembership[] }> {
    return this.request<{ taskId: string; memberships: ApiRunMembership[] }>(
      'GET',
      `/api/observe/run/by-session/${encodeURIComponent(taskId)}`,
    );
  }

  async deleteSession(taskId?: string, deleteAll?: boolean): Promise<ApiDeleteResponse> {
    return this.request<ApiDeleteResponse>('DELETE', '/api/ingest/delete-session', undefined, {
      ...(taskId ? { taskId } : {}),
      ...(deleteAll ? { deleteAll } : {}),
    });
  }

  /** AI 工作流分析。framework：同 taskId 多行时分析指定的那一行（原生 / 抓取） */
  async analyzeWorkflow(taskId: string, provider: ApiAIProviderConfig, framework?: string | null): Promise<ApiAnalyzeWorkflowResponse> {
    return this.request<ApiAnalyzeWorkflowResponse>('POST', '/api/ai/analyze-workflow', undefined, {
      taskId,
      ...(framework ? { framework } : {}),
      provider,
    });
  }

  async testProvider(baseUrl: string, apiKey: string): Promise<ApiTestProviderResponse> {
    return this.request<ApiTestProviderResponse>('POST', '/api/ai/test-provider', undefined, {
      baseUrl,
      apiKey,
    });
  }

  // Exports a session to a standalone SQLite database. Same endpoint as the run
  // workbench's "export SQLite" action (run member scope), so the file is
  // byte-equivalent to what the web UI downloads and re-imports as-is.
  // framework: which row to export when the same taskId has several rows
  // (native + captured); omitted = server's default row.
  async exportSession(taskId: string, outputPath: string, framework?: string | null): Promise<{ size: number }> {
    return this.downloadToFile(taskId, 'export-db', outputPath, 120000, framework);
  }

  // Exports a session's original source files as a zip. Same endpoint as the run
  // workbench's "export original files" action; sessions whose originals are no
  // longer on disk are shipped as the 7z-compressed SQLite export instead.
  async exportSessionArchive(taskId: string, outputPath: string, framework?: string | null): Promise<{ size: number }> {
    // 归档可过 GB：流式落盘（不整包进内存），时限按大件放宽
    return this.downloadToFile(taskId, 'export-archive', outputPath, 1800000, framework);
  }

  // GET 一个 run 级文件端点并流式落盘（不整包进内存）。失败抛 ApiError。
  private async downloadToFile(taskId: string, endpoint: string, outputPath: string, timeoutMs: number, framework?: string | null): Promise<{ size: number }> {
    const url = new URL(`/api/observe/run/${this.soloRunSegment(taskId, framework)}/${endpoint}`, this.config.baseUrl);
    const init: RequestInit = {
      method: 'GET',
      headers: this.config.authToken ? { Authorization: `Bearer ${this.config.authToken}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    };
    const res = await fetch(url.toString(), init);
    if (!res.ok) {
      const errorBody = await res.text();
      let errorMessage: string;
      try {
        errorMessage = (JSON.parse(errorBody) as { error?: string }).error ?? errorBody;
      } catch {
        errorMessage = errorBody;
      }
      throw new ApiError(res.status, errorMessage, res.status >= 500);
    }
    if (!res.body) throw new ApiError(res.status, 'Empty response body', true);

    await pipelineAsync(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>), fs.createWriteStream(outputPath));
    return { size: fs.statSync(outputPath).size };
  }

  async uploadSession(taskId: string, description: string, category?: string, baseline?: boolean, framework?: string, withNative?: boolean): Promise<ApiUploadResponse> {
    // framework：同 sid 双行（方案一）消歧——不带会裸 taskId 任选一行上传
    // withNative：捕获行上传后同步上传本机原生会话
    return this.request<ApiUploadResponse>('POST', '/api/ingest/lake', undefined, {
      action: 'upload',
      taskId,
      description,
      ...(category ? { category } : {}),
      ...(baseline ? { baseline: true } : {}),
      ...(framework ? { framework } : {}),
      ...(withNative ? { withNative: true } : {}),
    }, 300000);
  }

  // 数据仓顶层目录清单（范式目录注册表；排除 sessions 由调用方处理）
  async listRemoteDirs(prefix?: string): Promise<{ dirs: string[] }> {
    return this.request<{ dirs: string[] }>('POST', '/api/ingest/lake', undefined, {
      action: 'dirs',
      ...(prefix ? { prefix } : {}),
    });
  }

  // Exports a session to Markdown. Same code path as the web UI's "Export Markdown"
  // button and the audit pipeline's first step (exportSessionToMarkdown), so the
  // output is byte-identical to the run member-view export-md endpoint.
  // framework goes into the run id (solo:<taskId>:<framework>): the endpoint
  // takes the row from the run scope and ignores taskId/framework query params,
  // so passing framework as a query string silently exported the default row.
  /** 导出整个 run 的 Markdown（总览 + 每个成员会话一节） */
  async exportRunMarkdown(runId: string, outputPath: string): Promise<{ size: number }> {
    const url = new URL(`/api/observe/run/${encodeURIComponent(runId)}/export-md`, this.config.baseUrl);
    const res = await fetch(url.toString(), {
      headers: {
        ...(this.config.authToken ? { Authorization: `Bearer ${this.config.authToken}` } : {}),
      },
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) {
      const errorBody = await res.text();
      let errorMessage: string;
      try {
        const parsed = JSON.parse(errorBody);
        errorMessage = parsed.error ?? errorBody;
      } catch {
        errorMessage = errorBody;
      }
      throw new ApiError(res.status, errorMessage, res.status >= 500);
    }
    const buffer = Buffer.from(await res.text(), 'utf-8');
    fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
    fs.writeFileSync(outputPath, buffer);
    return { size: buffer.length };
  }

  async exportSessionMarkdown(taskId: string, outputPath: string, framework?: string | null): Promise<{ size: number }> {
    const url = new URL(`/api/observe/run/${this.soloRunSegment(taskId, framework)}/export-md`, this.config.baseUrl);
    url.searchParams.set('taskId', taskId);

    const res = await fetch(url.toString(), {
      headers: {
        ...(this.config.authToken ? { Authorization: `Bearer ${this.config.authToken}` } : {}),
      },
      signal: AbortSignal.timeout(120000),
    });

    if (!res.ok) {
      const errorBody = await res.text();
      let errorMessage: string;
      try {
        const parsed = JSON.parse(errorBody);
        errorMessage = parsed.error ?? errorBody;
      } catch {
        errorMessage = errorBody;
      }
      throw new ApiError(res.status, errorMessage, res.status >= 500);
    }

    const text = await res.text();
    const buffer = Buffer.from(text, 'utf-8');
    fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
    fs.writeFileSync(outputPath, buffer);

    return { size: buffer.length };
  }
}
