// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 多成员 run 导出 Markdown，两条真实路径：
//   ① 页头「导出」菜单里的 Markdown → 浏览器下载 run_<id>.md
//   ② 命令行 ctxi export-md --run <id> → 同一个接口落盘
// 文档结构：一级标题是 run 名 → 「总览」表（每个成员会话一行）→ 每个成员一节。

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect, test } from "./fixtures";
import { E2E_RUN_ID, BASE_URL, REPO_ROOT } from "./constants";
import { RunWorkbenchPO } from "./support/pom/RunWorkbenchPO";
import { stripFilePicker } from "./support/file-picker";

const MINI_BUNDLE_DIR = path.join(REPO_ROOT, "tests/ut/data/run/mini-bundle");
const WORKFLOW = JSON.parse(fs.readFileSync(path.join(MINI_BUNDLE_DIR, "workflow.json"), "utf-8")) as { name: string };
/** run 的成员会话（夹具事实：sessions/ 下被引用的会话目录） */
const MEMBERS = fs.readdirSync(path.join(MINI_BUNDLE_DIR, "sessions"))
  .filter(d => d.endsWith(".native") && !d.includes("unref"))
  .map(d => d.slice(0, -".native".length));

const h1 = (md: string) => md.split("\n").filter(l => l.startsWith("# "));
const h2 = (md: string) => md.split("\n").filter(l => l.startsWith("## "));

function expectRunDocument(md: string): void {
  expect(h1(md)).toEqual([`# ${WORKFLOW.name}`]);
  const sections = h2(md);
  expect(sections[0]).toBe("## 总览");
  expect(sections.slice(1).length).toBe(MEMBERS.length);
  // 总览表里每个成员会话一行
  const overviewEnd = md.indexOf(sections[1]);
  const overview = md.slice(0, overviewEnd);
  for (const sid of MEMBERS) expect(overview).toContain(sid);
  // 每个成员小节里是该会话自己的正文
  for (const [i, sid] of MEMBERS.entries()) {
    const start = md.indexOf(sections[i + 1]);
    const end = i + 2 < sections.length ? md.indexOf(sections[i + 2]) : md.length;
    expect(md.slice(start, end)).toContain(`**Session:** ${sid}`);
  }
}

test.describe("工作台导出 Markdown（多成员 run）", () => {
  test("页头「导出」→ Markdown：下载 run_<id>.md，总览 + 每个成员一节", async ({ page }) => {
    await stripFilePicker(page);
    const run = new RunWorkbenchPO(page);
    await run.goto(E2E_RUN_ID);
    await run.openExportMenu();
    const item = run.exportMenuItem("markdown");
    await expect(item).toHaveText("Markdown");

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      item.click(),
    ]);
    expect(download.suggestedFilename()).toBe(`run_${E2E_RUN_ID}.md`);
    const file = path.join(test.info().outputDir, "run.md");
    await download.saveAs(file);
    expectRunDocument(fs.readFileSync(file, "utf-8"));
  });

  test("命令行 ctxi export-md --run：同一个接口，落盘内容相同", async () => {
    const out = path.join(test.info().outputDir, "cli-run.md");
    execFileSync("npx", ["tsx", "src/cli/index.ts", "--server", BASE_URL, "export-md", "--run", E2E_RUN_ID, "--output", out, "--json"], {
      cwd: REPO_ROOT, stdio: "pipe", timeout: 120_000,
    });
    expectRunDocument(fs.readFileSync(out, "utf-8"));
  });
});
