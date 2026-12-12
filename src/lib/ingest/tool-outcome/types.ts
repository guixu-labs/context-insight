// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with
// the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

/** 工具调用的错误类别（闭集）。每次失败的调用归入其中一类。
 *  - exec_failed        命令执行了，但以非零状态退出
 *  - sandbox_rejected   运行环境拒绝执行这条命令（命令没有运行）
 *  - bad_args           传给工具的参数不合法
 *  - shell_syntax       shell 语法错误，或要执行的命令不存在
 *  - timeout            超过时间限制被终止
 *  - permission         权限不足：当前角色无权执行，或运行环境不允许
 *  - user_declined      用户拒绝了这次调用
 *  - interrupted        运行中途被打断（用户中止、任务被取消、运行环境打断）
 *  - not_found          要读的文件、要用的技能不存在
 *  - tool_error         工具自己报告执行失败
 *  - format             返回的内容格式不对
 *  - server_error       外部服务出错（网络请求失败、MCP 服务出错、子代理因限流失败）
 *  - unknown            确定失败了，但看不出原因
 *  - suspected          输出里有报错的迹象，但报错的命令可能已经被兜底，不能确定这次调用失败 */
export type ToolCallErrorType =
  | 'tool_error' | 'exec_failed' | 'sandbox_rejected' | 'bad_args' | 'shell_syntax'
  | 'timeout' | 'permission' | 'format' | 'server_error' | 'unknown'
  | 'interrupted' | 'user_declined' | 'not_found' | 'suspected';

/** 结论是怎么得出的：
 *  - source     数据来源明确给出了失败（协议里的标志、数据库里的状态）
 *  - harness    工具框架写在结果开头的固定用语
 *  - exit_code  结果开头的退出码
 *  - output     输出里的报错迹象（结合命令的写法，得出失败或疑似失败） */
export type ToolCallOutcomeBasis = 'source' | 'harness' | 'exit_code' | 'output';

export type ToolCallOutcomeStatus = 'failed' | 'suspected';

/** 这次失败该归谁：
 *  - agent        路径写错、参数写错、用法不对，agent 换个做法就能避免
 *  - environment  超时、外部服务出错，不是 agent 的问题
 *  - external     用户拒绝、运行被打断、权限不足，既不是 agent 的失误，也不是环境故障 */
export type ToolCallBlame = 'agent' | 'environment' | 'external';

export interface ToolCallOutcome {
  status: ToolCallOutcomeStatus;
  basis: ToolCallOutcomeBasis;
  errorType: ToolCallErrorType;
  /** 依据的原文片段 */
  evidence: string;
}

const BLAME_BY_ERROR_TYPE: Record<ToolCallErrorType, ToolCallBlame | null> = {
  exec_failed: 'agent',
  sandbox_rejected: 'agent',
  bad_args: 'agent',
  shell_syntax: 'agent',
  not_found: 'agent',
  tool_error: 'agent',
  format: 'agent',
  timeout: 'environment',
  server_error: 'environment',
  interrupted: 'external',
  user_declined: 'external',
  permission: 'external',
  unknown: null,
  suspected: null,
};

/** 错误类别对应的归属；疑似和原因不明的失败没有归属（返回 null）。 */
export function blameOfErrorType(errorType: string | null | undefined): ToolCallBlame | null {
  if (errorType == null) return null;
  return (BLAME_BY_ERROR_TYPE as Record<string, ToolCallBlame | null>)[errorType] ?? null;
}
