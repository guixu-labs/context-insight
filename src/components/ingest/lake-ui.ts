// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software and you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 数据仓导入 UI 共享 helper：统一导入向导（ImportDialog）与 /import 深链消费页
// （ImportDeepLink）的会话/bundle 双通路共用——判定与文案只写一份。

/** lake 路由错误（带结构化 code）：凭据类错误附弹窗指引，其余原样。 */
export function lakeErrorMessage(data: { error?: string; code?: string }): string {
  const base = String(data.error ?? "Import failed");
  if (["no-credentials", "auth-failed", "forbidden"].includes(data.code ?? "")) {
    return `${base} —— 请在弹窗中配置凭据后重试`;
  }
  return base;
}

/** 导入向导的会话导入结果文案（import 动作 / 本地 import-file 同形状）。
 *  imported:false has three distinct causes — label them accurately instead of
 *  blanket "Already exists" (which hid file-missing behind an exists message) */
export function importResultMessage(data: { imported?: boolean; reason?: string; error?: string }): string {
  if (data.imported) return data.reason === "imported-empty" ? "Imported (empty capture — turns appear via refresh)" : "Imported";
  if (data.reason === "no-interactions") return "No parseable records (empty or unrecognized file)";
  return "Already exists (merged)";
}
