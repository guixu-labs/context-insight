// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 数据湖上传的分阶段计时（真实浏览器 + 测试服务器 + 本地 bare 远端，不模拟接口）：
// 页面上传一个 run → 接口把文件真正推送到 bare 仓库 → 成功提示的副文里写明
// 「总共用时、最慢的三步」→ 仓库里能看到传上去的目录。
// 服务器是单 worker 串行跑的：本用例前后写入、删除测试服务器的数据仓配置，不影响别的用例。

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { expect, test } from "./fixtures";
import { E2E_RUN_ID } from "./constants";
import { RunWorkbenchPO } from "./support/pom/RunWorkbenchPO";

const HOME = path.resolve(process.cwd(), "tmp/insight-e2e-home");
// 服务端的数据仓配置和凭据在 context-bay 的本机目录（boot-server.sh 的 CBAY_HOME=$HOME/context-bay）：
// <CBAY_HOME>/config.json + <CBAY_HOME>/credentials/lake-auth.json
const CBAY_HOME = path.join(HOME, "context-bay");
const CONFIG_FILE = path.join(CBAY_HOME, "config.json");
const AUTH_FILE = path.join(CBAY_HOME, "credentials", "lake-auth.json");
const LAKE_TMP = path.resolve(process.cwd(), "tmp/e2e-lake-remote");
const BARE = path.join(LAKE_TMP, "remote.git");
const SEED = path.join(LAKE_TMP, "seed");
const PARADIGM = "e2e-paradigm";

function git(cmd: string, cwd: string): void {
  execSync(cmd, { cwd, stdio: "pipe", timeout: 60_000 });
}

test.describe("数据湖上传：分阶段计时", () => {
  test.beforeAll(() => {
    fs.rmSync(LAKE_TMP, { recursive: true, force: true });
    fs.mkdirSync(LAKE_TMP, { recursive: true });
    execSync(`git init --bare -b main "${BARE}"`, { stdio: "pipe" });
    git("git config uploadpack.allowFilter true", BARE);
    git("git config uploadpack.allowAnySHA1InWant true", BARE);
    execSync(`git clone --quiet "${BARE}" "${SEED}"`, { stdio: "pipe" });
    fs.writeFileSync(path.join(SEED, "README.md"), "# e2e lake\n");
    fs.mkdirSync(path.join(SEED, PARADIGM), { recursive: true });
    fs.writeFileSync(path.join(SEED, PARADIGM, ".gitkeep"), "");
    git("git add .", SEED);
    git("git -c user.name=seed -c user.email=seed@t commit -q -m init", SEED);
    git("git push -q origin main", SEED);
    // 关掉 LFS（bare 仓库没有 LFS 服务）。本地路径的远端推送时不用凭据，但上传弹窗要求
    // 这个地址有一条凭据记录才不弹配置引导——写一条假的（只在测试服务器的数据目录里）
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ address: BARE, branch: "main", lfs: false }) + "\n");
    fs.writeFileSync(AUTH_FILE, JSON.stringify({ remotes: { [BARE]: { username: "e2e", token: "e2e-not-a-real-token" } } }) + "\n", { mode: 0o600 });
  });

  test.afterAll(() => {
    fs.rmSync(CONFIG_FILE, { force: true });
    fs.rmSync(AUTH_FILE, { force: true });
    fs.rmSync(LAKE_TMP, { recursive: true, force: true });
  });

  test("上传 run 到本地 bare 仓库：成功提示写出各阶段用时，仓库里有传上去的目录", async ({ page }) => {
    test.setTimeout(180_000);
    const run = new RunWorkbenchPO(page);
    await run.goto(E2E_RUN_ID);
    await run.expectTabActive("overview");
    await page.getByRole("button", { name: "上传到contextBay" }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    // 已配置数据仓：不弹配置引导，直接是上传表单，范式目录里有种子提交带出来的目录
    await expect(page.getByRole("dialog", { name: "连接数据仓" })).toHaveCount(0);
    await dialog.locator("select").selectOption(PARADIGM);
    await dialog.getByPlaceholder("必填：真实姓名或账号").fill("张三");
    await dialog.getByRole("button", { name: "成功", exact: true }).click();
    await dialog.getByRole("button", { name: "确认上传" }).click();

    // 成功提示：标题 + 副文里的各阶段用时（接口返回的 stages 经 summarizeStages 排成一句话）
    const notice = page.getByText(/已上传 \d+ 个成员会话到 contextBay/);
    await expect(notice).toBeVisible({ timeout: 120_000 });
    const text = await notice.locator("..").locator("..").textContent();
    expect(text).toMatch(/用时 \d+(\.\d+)?(ms|s|m\d+s)，其中 /);
    // 导出成员会话材料、推送这几步一定在副文最慢的三步里出现过之一（按耗时排序，取前三）
    expect(text).toMatch(/导出材料|推送|拷入文件|提交|敏感信息清洗/);
    await expect(dialog).toHaveCount(0);

    // 文件真的推到了 bare 仓库：<范式>/<runId>/ 下有包的清单文件
    const top = execSync(`git ls-tree --name-only main "${PARADIGM}/${E2E_RUN_ID}/"`, { cwd: BARE, stdio: "pipe" }).toString();
    expect(top).toContain("workflow.json");
  });
});
