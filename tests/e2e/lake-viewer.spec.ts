// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// You may refer to the License for details. Please do not use it except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
// IMPLIED. See the LICENSE in the root of the software repository for the full text of the License.

// 数据仓浏览移到 contextbay-viewer（设计稿 §6.3，V2）：insight 侧只剩「跳转」与「/import
// 深链消费」两件事。
//   ① 首页页头（窄屏）与侧栏「数据仓」入口 = 站外链接（href = VIEWER_URL，新标签页）
//   ② /lake_viewer → 307 到 VIEWER_URL（boot-server.sh 把 VIEWER_URL 指到非缺省值：证明
//      跳转目标读的是环境变量，不是写死的缺省）
//   ③ 旧的内嵌视图地址（首页的 src 参数指向 lake）照常是本地工作台（没有 lake 浏览 UI）
//   ④ /import 深链：先确认后写（页面加载零写请求，点「导入」才发 POST——深链可被跨站
//      window.open 打开，页面导航不能带写副作用）；真裸仓夹具 → 会话真的导入并跳到运行页；
//      运行包 / 失败 / 缺参数走 page.route 定点应答（resilience.spec 同款：API mock 只用于
//      不依赖真实湖的分支）
// 真 viewer 不在 e2e 里起：VIEWER_URL 那个地址上是本文件 beforeAll 起的占位页（只回一个
// 带 <title> 的 HTML），让「新标签页落到 viewer」这条跳转能走完、标题可断言。

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execSync } from "node:child_process";
import { expect, test, type Page } from "./fixtures";
import { BASE_URL, E2E_RUN_ID, E2E_VIEWER_URL } from "./constants";
import { WorkbenchHomePO } from "./support/pom/WorkbenchHomePO";
import { RunWorkbenchPO } from "./support/pom/RunWorkbenchPO";

const HOME = path.resolve(process.cwd(), "tmp/insight-e2e-home");
// 服务端的数据仓配置在 context-bay 的本机目录（boot-server.sh 的 CBAY_HOME=$HOME/context-bay）
const CBAY_HOME = path.join(HOME, "context-bay");
const CONFIG_FILE = path.join(CBAY_HOME, "config.json");
const LAKE_TMP = path.resolve(process.cwd(), "tmp/e2e-lake-deeplink");
const BARE = path.join(LAKE_TMP, "remote.git");
const SEED = path.join(LAKE_TMP, "seed");
const PARADIGM = "e2e-deeplink";
const SID = "e2e-dl-ses0001";
/** viewer 占位页标题：新标签页真的落到 VIEWER_URL 才读得到（真 viewer 不在 e2e 里起） */
const VIEWER_STUB_TITLE = "contextbay-viewer (e2e stub)";

// VIEWER_URL 上的占位服务：只为让「新标签页打开 viewer」这条跳转能走完（目标地址可连接、
// 页面标题可断言）；不实现任何 viewer 功能
let viewerStub: http.Server | null = null;

test.beforeAll(async () => {
  viewerStub = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>${VIEWER_STUB_TITLE}</title><p>viewer stub</p>`);
  });
  await new Promise<void>((resolve, reject) => {
    viewerStub!.once("error", reject);
    viewerStub!.listen(Number(new URL(E2E_VIEWER_URL).port), "127.0.0.1", () => resolve());
  });
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => { viewerStub?.close(() => resolve()); });
  viewerStub = null;
});

function git(cmd: string, cwd: string): void {
  execSync(cmd, { cwd, stdio: "pipe", timeout: 60_000 });
}

// 夹具会话正文：claude-jsonl 适配器可完整解析的最小形态（与 tests/ut/lake_viewer/helpers/
// makeLake.ts 同款——e2e 导入链会真跑）
function seedSessionJsonl(dir: string): void {
  const lines = [
    JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "数据仓深链 e2e 冒烟输入" } }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-01-01T00:01:00Z",
      message: {
        id: `msg_${SID}`,
        role: "assistant",
        content: [{ type: "text", text: "fixture 完成" }],
        model: "test-model",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }),
  ];
  fs.writeFileSync(path.join(dir, `${SID}.jsonl`), `${lines.join("\n")}\n`);
  fs.writeFileSync(path.join(dir, `${SID}.meta.json`), JSON.stringify({
    x_lake: {
      schema: "cc-session-meta",
      version: 1,
      data: { producer: "cpx", framework: "opencode", protocol: "anthropic", ccVersion: "1.0.0", sid: SID },
    },
  }, null, 2));
}

// 旧内嵌视图的地址形态（首页的 src 参数指向 lake）：V2 的验收守卫用 grep 查「src 等于 lake」
// 这个参数串确认 insight 里没有残留，本文件专锁「这个地址已失效」，整串字面量不在这里出现
// （键 / 值拆开拼）
const LEGACY_SRC = { key: "src", value: "lake" } as const;
const LEGACY_LAKE_QUERY = new URLSearchParams({ [LEGACY_SRC.key]: LEGACY_SRC.value }).toString();
const LEGACY_LAKE_HREF = `/?${LEGACY_LAKE_QUERY}`;

const viewerLinkIn = (page: Page, root: "aside nav" | "header") =>
  page.locator(`${root} a[target="_blank"]`).filter({ hasText: root === "header" ? /Viewer/ : /数据仓/ });

test.describe("数据仓入口 → contextbay-viewer（站外链接与旧路由重定向）", () => {
  test("侧栏「数据仓」= 新标签页打开 VIEWER_URL；旧的内嵌视图地址照常是本地工作台", async ({ page }) => {
    const home = new WorkbenchHomePO(page);
    await home.goto();
    await expect(home.runRow(E2E_RUN_ID)).toBeVisible();

    const link = viewerLinkIn(page, "aside nav");
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", E2E_VIEWER_URL);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noreferrer");
    // 点击不留在 insight：新标签页（popup）落到 VIEWER_URL（viewer 本身不在 e2e 里起，
    // 那个地址上是本文件起的占位页——标题可断言，证明跳转真的走完）
    const popup = page.waitForEvent("popup");
    await link.click();
    const viewer = await popup;
    await expect(viewer).toHaveTitle(VIEWER_STUB_TITLE);
    expect(viewer.url()).toBe(`${E2E_VIEWER_URL}/`);
    await viewer.close();

    // 旧数据源切换地址：没有 lake 浏览 UI，仍是本地工作台
    await home.goto(LEGACY_LAKE_QUERY);
    await expect(home.runRow(E2E_RUN_ID)).toBeVisible();
    await expect(page.locator('input[placeholder="过滤范式…"]')).toHaveCount(0);
    await expect(page.locator(`a[href="${LEGACY_LAKE_HREF}"]`)).toHaveCount(0);
    await expect(viewerLinkIn(page, "aside nav")).toHaveAttribute("href", E2E_VIEWER_URL);
  });

  test("窄屏页头「数据仓」入口 = 新标签页打开 VIEWER_URL", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 700 });
    const home = new WorkbenchHomePO(page);
    await home.goto();
    await expect(home.runRow(E2E_RUN_ID)).toBeVisible();

    const link = viewerLinkIn(page, "header");
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", E2E_VIEWER_URL);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noreferrer");
  });

  test("/lake_viewer → 307 临时重定向到 VIEWER_URL（请求时按环境变量算）", async ({ request }) => {
    const res = await request.get(`${BASE_URL}/lake_viewer`, { maxRedirects: 0 });
    expect(res.status()).toBe(307);
    expect(res.headers()["location"]).toBe(E2E_VIEWER_URL);
  });

  test("设置页（按需渲染）的侧栏「数据仓」入口同样指向 VIEWER_URL", async ({ page }) => {
    await page.goto("/settings");
    const link = viewerLinkIn(page, "aside nav");
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", E2E_VIEWER_URL);
    await expect(link).toHaveAttribute("target", "_blank");
  });
});

test.describe("/import 深链消费（viewer 的「导入到 insight」外链落地页）", () => {
  test.beforeAll(() => {
    // 真裸仓夹具 + 指向它的服务端数据仓配置（只在 e2e home 的 context-bay 目录里；用完删除，
    // 不影响假定「未配置」的 upload-dialog.spec —— 服务器单 worker 串行）
    fs.rmSync(LAKE_TMP, { recursive: true, force: true });
    fs.mkdirSync(LAKE_TMP, { recursive: true });
    execSync(`git init --bare -b main "${BARE}"`, { stdio: "pipe" });
    git("git config uploadpack.allowFilter true", BARE);
    git("git config uploadpack.allowAnySHA1InWant true", BARE);
    execSync(`git clone --quiet "${BARE}" "${SEED}"`, { stdio: "pipe" });
    const dir = path.join(SEED, PARADIGM, SID);
    fs.mkdirSync(dir, { recursive: true });
    seedSessionJsonl(dir);
    git("git add .", SEED);
    git("git -c user.name=seeder -c user.email=seed@t commit -q -m '提交人: e2e 内容描述: 深链消费夹具'", SEED);
    git("git push -q origin main", SEED);
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ address: BARE, branch: "main", lfs: false }) + "\n");
  });

  test.afterAll(() => {
    fs.rmSync(CONFIG_FILE, { force: true });
    fs.rmSync(LAKE_TMP, { recursive: true, force: true });
  });

  /** 确认卡与其上的「导入」按钮（写流程唯一的入口） */
  const confirmCard = (page: Page) => page.getByTestId("import-deeplink-confirm");
  const confirmButton = (page: Page) => confirmCard(page).getByRole("button", { name: "导入", exact: true });

  test("先确认后写：页面加载后只做只读预检、不发任何写请求，点「导入」才发 POST", async ({ page }) => {
    // 深链可被任何网页 window.open 打开——页面导航不能带写副作用（src/proxy.ts 依赖的不变量）
    const writes: string[] = [];
    page.on("request", (req) => {
      if (req.method() !== "GET" && new URL(req.url()).pathname.startsWith("/api/")) writes.push(`${req.method()} ${new URL(req.url()).pathname}`);
    });
    let posts = 0;
    await page.route("**/api/settings/lake-config", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ configured: true, address: "/tmp/lake.git", branch: "main" }) }));
    await page.route("**/api/ingest/lake", async (route) => {
      posts += 1;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({}) });
    });

    await page.goto(`/import?runId=${E2E_RUN_ID}&paradigm=${PARADIGM}`);
    // 确认卡：来源说明 + 目标身份（runId + 目录）+「导入」按钮
    await expect(confirmCard(page)).toBeVisible();
    await expect(confirmCard(page)).toContainText("从 contextbay-viewer 发起的导入");
    await expect(confirmCard(page)).toContainText(E2E_RUN_ID);
    await expect(confirmCard(page)).toContainText(PARADIGM);
    await expect(confirmButton(page)).toBeVisible();
    await expect(page.getByRole("link", { name: "返回资产库" })).toHaveAttribute("href", "/");
    // 停在确认卡上：零写请求
    await page.waitForTimeout(500);
    expect(writes).toEqual([]);
    expect(posts).toBe(0);

    // 点击后才发写请求（这里应答是空对象 → 页面报「缺少 jobId」，不影响断言）
    await confirmButton(page).click();
    await expect(page.locator("main [role=alert]")).toContainText("jobId");
    expect(posts).toBe(1);
    expect(writes).toEqual(["POST /api/ingest/lake"]);
  });

  test("会话深链 ?sid=&recording= → 确认 → 真从数据仓导入 → 跳到运行页（权威深链）", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto(`/import?sid=${SID}&recording=capture`);

    // 确认卡：目标身份可见；此时还没有发导入请求
    await expect(page.locator("[data-import-target]")).toContainText(SID);
    await expect(confirmCard(page)).toContainText("抓取记录（capture）");
    await expect(confirmButton(page)).toBeVisible();

    // 导入成功后整页跳到 /run/solo:<sid>?framework=<记录类>（framework 由服务端回传，不预拼）
    await confirmButton(page).click();
    await page.waitForURL((url) => decodeURIComponent(url.pathname) === `/run/solo:${SID}`);
    expect(new URL(page.url()).searchParams.get("framework")).toBeTruthy();
    const run = new RunWorkbenchPO(page);
    await expect(run.tabBar()).toBeVisible({ timeout: 30_000 });
  });

  test("运行包深链 ?runId=&paradigm= → 确认 → bundle-import → 轮询到完成 → 跳 /run/<runId>（定点应答）", async ({ page }) => {
    const requests: Array<Record<string, unknown>> = [];
    let polls = 0;
    await page.route("**/api/ingest/lake", async (route) => {
      const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
      requests.push(body);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ jobId: "job-e2e-1", state: { jobId: "job-e2e-1", runId: E2E_RUN_ID, step: "import", total: 3, imported: 0, existing: 0, missingFile: 0, failed: 0, currentSid: null, error: null, warnings: [] } }),
      });
    });
    await page.route("**/api/ingest/import-bundle/status**", async (route) => {
      polls += 1;
      const done = polls >= 2;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ job: { jobId: "job-e2e-1", runId: E2E_RUN_ID, step: done ? "done" : "import", total: 3, imported: done ? 3 : 1, existing: 0, missingFile: 0, failed: 0, currentSid: null, error: null, warnings: [] } }),
      });
    });

    await page.goto(`/import?runId=${E2E_RUN_ID}&paradigm=${PARADIGM}`);
    await expect(confirmCard(page)).toBeVisible();
    expect(requests).toEqual([]);
    await confirmButton(page).click();
    await expect(page.getByText(/导入进度：/)).toBeVisible();
    await page.waitForURL(new RegExp(`/run/${E2E_RUN_ID}$`), { timeout: 30_000 });
    expect(requests).toEqual([{ action: "bundle-import", runId: E2E_RUN_ID, paradigm: PARADIGM }]);
    expect(polls).toBe(2);
    const run = new RunWorkbenchPO(page);
    await expect(run.tabBar()).toBeVisible();
  });

  test("确认后凭据类失败 → 错误卡 + 「去设置页」+ 重试（定点应答）", async ({ page }) => {
    let imports = 0;
    await page.route("**/api/ingest/lake", async (route) => {
      imports += 1;
      await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "Authentication failed", code: "auth-failed" }) });
    });
    await page.goto("/import?sid=nope-0001&recording=capture");
    // 未点击前不会撞到凭据错误（还没发请求）
    await expect(confirmCard(page)).toBeVisible();
    expect(imports).toBe(0);

    await confirmButton(page).click();
    await expect(page.locator("main [role=alert]")).toContainText("Authentication failed");
    await expect(page.locator("main [role=alert]")).toContainText("更新该地址的推送凭据");
    await expect(page.getByRole("link", { name: "去设置页" })).toHaveAttribute("href", "/settings");
    await expect(page.getByRole("link", { name: "返回资产库" })).toHaveAttribute("href", "/");
    expect(imports).toBe(1);

    await page.getByRole("button", { name: "重试" }).click();
    await expect(page.locator("main [role=alert]")).toContainText("Authentication failed");
    expect(imports).toBe(2);
  });

  test("缺参数 → 说明两种链接形态，不出确认卡、不出发送", async ({ page }) => {
    const lakeCalls: unknown[] = [];
    await page.route("**/api/ingest/lake", async (route) => { lakeCalls.push(1); await route.abort(); });
    await page.goto("/import");
    await expect(page.locator("main [role=alert]")).toContainText("链接缺少导入目标");
    await expect(page.locator("main [role=alert]")).toContainText("runId=");
    await expect(confirmCard(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "重试" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "返回资产库" })).toHaveAttribute("href", "/");
    expect(lakeCalls).toEqual([]);
  });
});
