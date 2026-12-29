// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 评分卡的「只重评没评成的维度」（真实浏览器 + 测试服务器 + 真实的评审程序，评审员是假的
// claude 命令，见 fixtures/fake-mate/claude）：
//   ① 第一次评审有一个维度（自主性）没评成 → 卡照常出，按钮变成「重评没评成的 1 个维度」
//   ② 点它 → 只启动了那一个维度，其余维度没有重跑；评成后按钮恢复成「运行评审」
//   ③ 「全部重评」→ 每个维度从头评

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures";
import { E2E_TOOL_RUN_ID } from "./constants";
import { RunWorkbenchPO } from "./support/pom/RunWorkbenchPO";

// 测试服务器的数据目录（tests/e2e/boot/boot-server.sh 里的 CONTEXT_INSIGHT_HOME）；playwright 从仓库根运行
const HOME = path.resolve(process.cwd(), "tmp/insight-e2e-home");
const FAIL_FILE = path.join(HOME, "fake-mate-fail.txt");
const CALLS_LOG = path.join(HOME, "fake-mate-calls.log");

function setFailing(dims: string[]): void {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(FAIL_FILE, dims.join(" "));
}

/** 按完整文字找按钮（页面上还有别的按钮文字里带着「运行评审」几个字） */
function btn(panel: ReturnType<RunWorkbenchPO["panel"]>, name: string) {
  return panel.getByRole("button", { name, exact: true });
}

/** 从现在起评审员被调用的记录（按调用顺序，每条是「工具名 维度名」） */
function callsFrom(): () => string[] {
  const before = fs.existsSync(CALLS_LOG) ? fs.readFileSync(CALLS_LOG, "utf8").split("\n").filter(Boolean).length : 0;
  return () => fs.readFileSync(CALLS_LOG, "utf8").split("\n").filter(Boolean).slice(before);
}

/** 这些记录里被评审的维度（去掉工具名，去重） */
const dimsOf = (calls: string[]): string[] => [...new Set(calls.map(c => c.split(" ")[1]))];

test.describe("评分卡：只重评没评成的维度", () => {
  test("① 有维度没评成 → ② 只补评它 → 评成", async ({ page }) => {
    test.setTimeout(300_000);
    setFailing(["D6"]);
    const run = new RunWorkbenchPO(page);
    await run.goto(E2E_TOOL_RUN_ID, "tab=score");
    const panel = run.panel("score");
    await expect(panel.locator("[data-run-scorecard]")).toHaveAttribute("data-run-scorecard", "ok", { timeout: 90_000 });

    // 选本机 Agent（claude，测试服务器上是假命令）并发起评审
    const called = callsFrom();
    await panel.locator("select").selectOption("claude");
    await btn(panel, "运行评审").click();
    await expect(panel.locator('[data-score-reviewing="mate"]')).toBeVisible({ timeout: 30_000 });
    await expect(panel.locator('[data-score-reviewing="mate"]')).toHaveCount(0, { timeout: 180_000 });
    await expect(panel.locator("[data-run-scorecard]")).toContainText("本机 Agent · claude 评审", { timeout: 30_000 });

    // ① D6 没评成：卡照常出，页面上说明有维度没评成，按钮变成只补评
    // 需要评审员下结论的五个维度都启动了（完成效率 D4 在这份语料里没有要评审的子项，不启动）
    expect(dimsOf(called()).sort()).toEqual(["D1", "D2", "D3", "D5", "D6"]);
    // 用的是测试夹具里的假 claude，不是本机真实的那个
    expect(called()[0]).toMatch(/^claude D\d$/);
    expect(called().filter(c => c === "claude D6").length).toBeGreaterThan(1); // 失败后重试过一次
    const supplement = btn(panel, "重评没评成的 1 个维度");
    await expect(supplement).toBeVisible();
    await expect(supplement).toHaveAttribute("title", /自主性/);
    await expect(btn(panel, "全部重评")).toBeVisible();
    await expect(btn(panel, "运行评审")).toHaveCount(0);

    // ② 这次评审员正常回答：只启动 D6
    setFailing([]);
    const retry = callsFrom();
    await supplement.click();
    await expect(panel.locator('[data-score-reviewing="mate"]')).toBeVisible({ timeout: 30_000 });
    await expect(panel.locator('[data-score-reviewing="mate"]')).toHaveCount(0, { timeout: 180_000 });
    expect(dimsOf(retry())).toEqual(["D6"]);
    await expect(panel.locator("[data-run-scorecard]")).toContainText("本机 Agent · claude 评审");
    await expect(btn(panel, "运行评审")).toBeVisible();
    await expect(btn(panel, "重评没评成")).toHaveCount(0);
    await expect(btn(panel, "全部重评")).toHaveCount(0);
  });

  test("③ 全部重评：每个维度从头评", async ({ page }) => {
    test.setTimeout(300_000);
    // 先造出「有维度没评成」的卡
    setFailing(["D6"]);
    const run = new RunWorkbenchPO(page);
    await run.goto(E2E_TOOL_RUN_ID, "tab=score");
    const panel = run.panel("score");
    await expect(panel.locator("[data-run-scorecard]")).toHaveAttribute("data-run-scorecard", "ok", { timeout: 90_000 });
    // 这一条用 opencode 评审（同样是测试夹具里的假命令）：两种工具都走一遍真实的评审程序
    await panel.locator("select").selectOption("opencode");
    // 卡上还没有「没评成的维度」时先做一次评审，造出 D6 没评成的卡
    if (await btn(panel, "运行评审").count()) {
      await btn(panel, "运行评审").click();
      await expect(panel.locator('[data-score-reviewing="mate"]')).toBeVisible({ timeout: 30_000 });
      await expect(panel.locator('[data-score-reviewing="mate"]')).toHaveCount(0, { timeout: 180_000 });
    }
    await expect(btn(panel, "重评没评成的 1 个维度")).toBeVisible({ timeout: 30_000 });

    setFailing([]);
    const again = callsFrom();
    await btn(panel, "全部重评").click();
    await expect(panel.locator('[data-score-reviewing="mate"]')).toBeVisible({ timeout: 30_000 });
    await expect(panel.locator('[data-score-reviewing="mate"]')).toHaveCount(0, { timeout: 180_000 });
    expect(dimsOf(again()).sort()).toEqual(["D1", "D2", "D3", "D5", "D6"]);
    expect(again().every(c => c.startsWith("opencode "))).toBe(true);
    await expect(btn(panel, "运行评审")).toBeVisible();
  });
});
