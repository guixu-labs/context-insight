// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 数据仓上传的进度与取消（真实浏览器 → 测试服务器 → 本地 bare 仓库真实推送）。
// 远端装一个「接收前等 30 秒」的钩子，让推送有足够长的时间处在进行中：
// 上传中界面显示「正在推送」→ 点「取消上传」→ 提示已取消、仓库没有新提交；
// 去掉钩子再传一次 → 成功。

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { expect, test } from "./fixtures";
import { E2E_RUN_ID, BASE_URL } from "./constants";
import { RunWorkbenchPO } from "./support/pom/RunWorkbenchPO";

const HOME = path.resolve(process.cwd(), "tmp/insight-e2e-home");
// 服务端的数据仓配置和凭据在 context-bay 的本机目录（boot-server.sh 的 CBAY_HOME=$HOME/context-bay）
const CBAY_HOME = path.join(HOME, "context-bay");
const CONFIG_FILE = path.join(CBAY_HOME, "config.json");
const AUTH_FILE = path.join(CBAY_HOME, "credentials", "lake-auth.json");
const LAKE_TMP = path.resolve(process.cwd(), "tmp/e2e-lake-remote");
const BARE = path.join(LAKE_TMP, "remote.git");
const SEED = path.join(LAKE_TMP, "seed");
const PARADIGM = "e2e-paradigm";
const HOOK = path.join(BARE, "hooks", "pre-receive");

function git(cmd: string, cwd: string): string {
  return execSync(cmd, { cwd, stdio: "pipe", timeout: 60_000 }).toString();
}

const headOf = () => git("git rev-parse main", BARE).trim();

/** 打开上传弹窗、填好表单、点「确认上传」（不等待结果） */
async function startUpload(page: import("@playwright/test").Page): Promise<void> {
  await page.getByRole("button", { name: "上传到contextBay" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.locator("select").selectOption(PARADIGM);
  await dialog.getByPlaceholder("必填：真实姓名或账号").fill("张三");
  await dialog.getByRole("button", { name: "成功", exact: true }).click();
  await dialog.getByRole("button", { name: "确认上传" }).click();
}

test.describe("数据湖上传：进度与取消", () => {
  test.beforeAll(() => {
    fs.rmSync(LAKE_TMP, { recursive: true, force: true });
    fs.mkdirSync(LAKE_TMP, { recursive: true });
    execSync(`git init --bare -b main "${BARE}"`, { stdio: "pipe" });
    git("git config uploadpack.allowFilter true", BARE);
    git("git config uploadpack.allowAnySHA1InWant true", BARE);
    execSync(`git clone --quiet "${BARE}" "${SEED}"`, { stdio: "pipe" });
    fs.writeFileSync(path.join(SEED, "README.md"), "# e2e lake cancel\n");
    fs.mkdirSync(path.join(SEED, PARADIGM), { recursive: true });
    fs.writeFileSync(path.join(SEED, PARADIGM, ".gitkeep"), "");
    git("git add .", SEED);
    git("git -c user.name=seed -c user.email=seed@t commit -q -m init", SEED);
    git("git push -q origin main", SEED);
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ address: BARE, branch: "main", lfs: false }) + "\n");
    fs.writeFileSync(AUTH_FILE, JSON.stringify({ remotes: { [BARE]: { username: "e2e", token: "e2e-not-a-real-token" } } }) + "\n", { mode: 0o600 });
  });

  test.afterAll(() => {
    fs.rmSync(HOOK, { force: true });
    fs.rmSync(CONFIG_FILE, { force: true });
    fs.rmSync(AUTH_FILE, { force: true });
    fs.rmSync(LAKE_TMP, { recursive: true, force: true });
  });

  test("推送进行中取消：提示已取消、仓库没有新提交；随后正常上传成功", async ({ page }) => {
    test.setTimeout(180_000);
    // 远端接收前等 30 秒（模拟慢的网络 / 服务端）
    fs.writeFileSync(HOOK, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const seedHead = headOf();

    const run = new RunWorkbenchPO(page);
    await run.goto(E2E_RUN_ID);
    await run.expectTabActive("overview");
    await startUpload(page);

    // 上传进行中：界面显示现在在推送（进度每 0.8 秒查询一次；推送期间服务器照常响应查询）
    const stage = page.locator("[data-upload-stage]");
    await expect(stage).toHaveText(/正在推送/, { timeout: 30_000 });

    // 取消：推送被及时结束（不等钩子的 30 秒），提示「已取消」；弹窗留着、表单原样可重试
    const t = Date.now();
    await page.getByRole("button", { name: "取消上传" }).click();
    await expect(page.getByText("上传已取消")).toBeVisible({ timeout: 20_000 });
    expect(Date.now() - t).toBeLessThan(20_000);
    expect(headOf()).toBe(seedHead);

    // 弹窗还开着、表单原样：去掉钩子后直接再点一次「确认上传」，正常完成，仓库里有新提交
    fs.rmSync(HOOK, { force: true });
    await page.getByRole("dialog").getByRole("button", { name: "确认上传" }).click();
    await expect(page.getByText(/已上传 \d+ 个成员会话到 contextBay/)).toBeVisible({ timeout: 120_000 });
    expect(headOf()).not.toBe(seedHead);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("进度与取消接口：不存在的任务查不到进度、取消返回 not-found", async ({ request }) => {
    const progress = await request.post(`${BASE_URL}/api/ingest/lake`, { data: { action: "upload-progress", jobId: "no-such-job" } });
    expect(await progress.json()).toEqual({ job: null });
    const cancel = await request.post(`${BASE_URL}/api/ingest/lake`, { data: { action: "upload-cancel", jobId: "no-such-job" } });
    expect(await cancel.json()).toEqual({ status: "not-found" });
  });
});
