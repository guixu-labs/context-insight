// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 重算评分卡前的确认（真实浏览器；评审用测试夹具里的假评审工具）：
// 卡上有评审结果 → 「重算」先弹确认 → 取消：评审结果还在 → 确认：评审结果被清掉 →
// 之后再点「重算」不再弹确认，直接重算。

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures";
import { E2E_TOOL_RUN_ID } from "./constants";
import { RunWorkbenchPO } from "./support/pom/RunWorkbenchPO";

const HOME = path.resolve(process.cwd(), "tmp/insight-e2e-home");

function btn(panel: ReturnType<RunWorkbenchPO["panel"]>, name: string) {
  return panel.getByRole("button", { name, exact: true });
}

test.describe("评分卡：重算前确认", () => {
  test("有评审结果的卡：重算先确认；取消保留，确认清掉", async ({ page }) => {
    test.setTimeout(300_000);
    fs.mkdirSync(HOME, { recursive: true });
    fs.writeFileSync(path.join(HOME, "fake-mate-fail.txt"), "");
    const run = new RunWorkbenchPO(page);
    await run.goto(E2E_TOOL_RUN_ID, "tab=score");
    const panel = run.panel("score");
    await expect(panel.locator("[data-run-scorecard]")).toHaveAttribute("data-run-scorecard", "ok", { timeout: 90_000 });

    // 卡上还没有评审结果时先评一次（假 claude）
    if (await btn(panel, "运行评审").count()) {
      await panel.locator("select").selectOption("claude");
      await btn(panel, "运行评审").click();
      await expect(panel.locator('[data-score-reviewing="mate"]')).toBeVisible({ timeout: 30_000 });
      await expect(panel.locator('[data-score-reviewing="mate"]')).toHaveCount(0, { timeout: 180_000 });
    }
    await expect(panel.locator("[data-run-scorecard]")).toContainText("本机 Agent · claude 评审", { timeout: 30_000 });

    // 重算 → 弹确认，说明评审结果会被清掉
    const dialog = page.locator("[data-confirm-dialog]");
    await panel.locator("[data-score-more-trigger]").click();
    await panel.getByRole("menuitem", { name: "重算" }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("已有的本机 Agent 评审结果会被清掉");

    // 取消：评审结果还在
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(panel.locator("[data-run-scorecard]")).toContainText("本机 Agent · claude 评审");

    // 确认重算：评审结果清掉，卡回到「按规则评分（未运行评审）」
    await panel.locator("[data-score-more-trigger]").click();
    await panel.getByRole("menuitem", { name: "重算" }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "确认重算" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(panel.locator("[data-run-scorecard]")).toContainText("按规则评分（未运行评审）", { timeout: 30_000 });
    await expect(panel.locator("[data-run-scorecard]")).not.toContainText("本机 Agent · claude 评审");

    // 没有评审结果的卡：重算不再弹确认
    await panel.locator("[data-score-more-trigger]").click();
    await panel.getByRole("menuitem", { name: "重算" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(panel.locator("[data-run-scorecard]")).toHaveAttribute("data-run-scorecard", "ok");
    await expect(btn(panel, "运行评审")).toBeVisible();
  });
});
