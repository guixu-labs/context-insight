# AGENTS.md — context-insight

> 与 `CLAUDE.md` 同步维护：主体内容对齐，本文件额外保留 CLI 前端细节与 proxy 侧红线。
> 改动任一文件时同步另一份。

## Project

Context-Insight: Session-level observability tool for LLM coding agents (opencode).
Next.js 16 App Router + Prisma 6 + SQLite. Chinese/English mixed UI.
UI version tracked in `src/lib/version.ts` — `package.json` version stays in sync (same value, for npm publish); the display source of truth is `src/lib/version.ts`.

## Commands

| Command | Purpose |
|---------|---------|
| `./start.sh` | **Production mode (default)**: auto port (21025+), kills existing server, `next build` (cached via `.next/BUILD_ID`; auto-rebuilds when sources changed) + `next start` — zero per-request compile |
| `./start.sh -u` | Same but also `npm install` first |
| `./start.sh -d` | Dev mode (`next dev`): hot reload while editing insight source; first request per route compiles on demand |
| `./start.sh -c tui` | Backend + CLI TUI mode (backend stops when CLI exits) |
| `../cpx/install.sh` | Standalone cpx installer (also invoked by `./start.sh`); capture works without insight, `cpx list` browses captures; import is insight's own job (UI / auto-import at capture exit) |
| `npm run test` | 一条命令全覆盖：pretest（tsc + 库预备）→ `vitest run`（tests/ut 组件契约 + tests/pipeline 数据管线）→ `playwright test`（tests/e2e 浏览器全栈，自举 boot-server） |
| `npm run test:pipeline` | `vitest run tests/pipeline` — 数据管线层单独跑 |
| `npm run e2e` | `playwright test` — 浏览器全栈层单独跑（首跑需 `npx playwright install chromium`） |
| `npm run test:watch` | `vitest` — watch mode |
| `npm run test:cli` | `vitest run tests/cli/` — CLI tests only |
| `npx vitest run tests/cli/unit/commands/import.test.ts` | Run a single test file |
| `npm run lint` | eslint (flat config, `eslint.config.mjs`) |
| `npm run build` | `next build` |

## Architecture

### Data Flow

```
opencode opencode.db (external)
  → better-sqlite3 read
  → opencode-db adapter (src/lib/ingest/adapters/)
  → normalize → turn-split → bridge-builder → execution-split
  → data-service (orchestrator)
  → Prisma write (8 models, SQLite)
```

Adapter registry in `src/lib/ingest/adapters/registry.ts`（agent-source-framework）— `SourceDescriptor` 单点声明身份（sourceType ↔ framework 映射）、解析、可选能力（子代理发现/会话原始文件集/会话原始文件集/版本提取/文件嗅探/内容探测/sessionId 推导）；目前注册 `context-insight` / `opencode-db` / `codex-jsonl` / `claude-jsonl` 四源，并按文件形态声明源族（`SOURCE_FAMILIES`：jsonl / sqlite，伞形 sourceType 是 API 一等值，`resolveSource` 单点探测解析）。新框架接入 = 适配器模块 + registry 一行（jsonl 系自动入族）+ import-ui quickDir 一条（可选），data-service/API 路由/normalize 零改动。已落库会话行 → 源描述符的路由单点 `sourceOfSessionRow`（格式是文件的属性：sourcePath 内容探测优先，缺失 / 不认领才回落 framework 反查）。已落库会话行 → 源描述符的路由单点 `sourceOfSessionRow`（格式是文件的属性：sourcePath 内容探测优先，缺失 / 不认领才回落 framework 反查）。

### Frontend Modes (shared backend)

All three modes are pure API clients of the same `/api/observe/*` endpoints（run-first：`run/[runId]/*` 家族是唯一观测面——session 页面与 `/api/observe/session/*` 端点已退役，会话即 solo run：写法 `solo:<taskId>:<framework>`（`src/lib/run/identity.ts` 的 `soloRunIdOf` / `parseSoloRunId`，按最后一个冒号切开，framework 是标识符不含冒号）精确指向 taskId + framework 的一行；旧写法 `solo:<taskId>` 只认 taskId，有多行时按默认规则选一行（原生行优先 → 有轮次的行优先 → 开始时间最早 → 行 id 升序，规则只有 `session-link.ts` 的 `pickDefaultRow` 一份，不依赖数据库返回顺序），响应带 `sessionSelection: { pinned, candidates }` 说明这一行是不是调用方指定的），session 处理器平移至 `src/lib/observe/session-handlers/` 由 run 转发端点消费）:

| Mode | Entry | Rendering |
|------|-------|-----------|
| **Web UI** | `src/app/page.tsx` (server component, direct Prisma) | Next.js + shadcn/ui v4 + Tailwind v4 + @base-ui/react |
| **TUI** | `src/cli/tui/App.tsx` | Ink 7 + React 19 (ESM strict) |
| **CLI** | `src/cli/index.ts` (Commander) | chalk + string-width + cli-truncate |

Run 统一工作台（`run/[runId]`）is `"use client"` with 11 tabs
（Overview/Graph/Turns/Context/Audit/Perf/Skills/Files/Wire/Replay/Score；`wire`/`replay` 默认隐藏，URL `?a` 或 `NEXT_PUBLIC_SHOW_ADVANCED_TABS` 展开）fetching from `/api/observe/*`——会话以 solo run（`solo:<taskId>`）形态打开同一工作台；离线 HTML 导出 = 工作台自身即查看器：导出入口 `src/export-view/entry.tsx` 挂载本页组件，离线内核 `src/export-view/offline-kernel.ts`（静态档案 + turns/搜索/by-index/轮详情四个动态合成器）应答 fetch，装配层 `src/lib/observe/export-html.ts`（run 页头导出，全员 run 可用）。

### Key Code Paths

- **Ingest write**: `src/lib/ingest/data-service.ts` → `importSession()` — batched `createMany` (500 rows/batch) inside `$transaction` via `batchCreateMany()`
- **Ingest read**: `src/lib/ingest/adapters/opencode-db.ts` — N+1 query pattern (per-session/per-message sub-queries to `part` table)
- **Context windows**: `src/lib/context-window-config.ts` — configurable via `context-windows.json`, hardcoded defaults as fallback. Web `ContextTracker.tsx` has its own model mapping — keep in sync.
- **AI analysis**: `src/lib/ai/analyzer.ts` — only OpenAI-compatible `/chat/completions`, config in localStorage only
- **声明行级证据**: `src/lib/skill-evidence.ts` — 纯函数单点：行号读取合并（同号行矛盾即弃用并上报）、覆盖面/缺口计算、用户可读说明；`skill-content.ts`（Skills 面板原文恢复）与 `llm-workflow-extract.ts`（root 对账候选）共用，缺口只走证据提示、不写进声明正文（sift 把正文整体交 LLM 抽指令）。展示面单一出口 `SkillSourceView.tsx`（Skills 全景明细卡、离线查看器的 `SkillDetail` / `SkillCharts` 共用）：结论条写覆盖面与缺失行段（`describeMissingLines`——未读到 / 多次读取不一致弃用 / 工具输出被截断），正文行带文件行号栏，缺失的行段是独立的标记行（`layOutSource`，不可选中）落在对应行号位置——标记只在界面上：复制按钮给纯 `content`；正文区的 copy 事件由 `selectedSourceText` 接管，按「选区经过哪些正文行」现算（浏览器原生选区会丢空白行），只擦到行尾 / 行首的行不算选中。处置建议不在本面自绘——所在卡片已有 `TruncationAdviceView` 折叠条时调用方不传 `advice`，没有时（离线查看器）才传 `skillSourceAdvice(source)` 在结论条内用同一视觉源渲染。版面：结论条多占的高度由正文区让出（Skills 明细卡 `max-h-[9.5rem]` vs 全文 `max-h-60`），打开全文前后卡片总高不变；结论条的缺失段标签封顶 `MAX_GAP_TAGS` 段，其余给合计（正文里的标记行一段不少）。判得出多少说多少：恢复出全文零提示；行号不可定（兜底通道 / 注入快照）只明说「无法指出缺在哪一行」，不给行号、不编标记；没读到文件末尾时尾部标「是否还有内容未知」；首个读到的行之前的行是确定缺失，照常列出
- **工具调用成败解析**: `src/lib/ingest/tool-outcome/` — 导入与读取共用的判断入口（`resolve.ts` 的 `resolveToolOutcome`）。判断分三级，前一级有结论就不再看后一级：来源明确给出的失败（协议里的 `is_error`、数据库里的状态）→ 工具框架写在结果开头的固定用语（`harness-markers.ts`）、结果开头或结尾的退出码（`Error executing tool …`、`Subagent failed …` 这类后面跟着原因的用语，类别按原因定）→ shell 命令输出里的报错迹象（`shell-signals.ts`，只看开头 3 行和结尾 40 行）。第三级结合命令的写法判断：报错出自这条命令里的程序，并且出错的命令没有被 `||` 兜底、也不是 `if` / `while` 的判断条件时算失败，否则只记为疑似。这一级对所有来源一样适用，结果带不带退出码结论相同；命令自己打出的退出码不为 0（`echo "EXIT=$?"`）同样算程序报告的失败。只读取内容的命令、只读之前日志的命令，不按输出里的编译错误、测试结论判断；同一条命令里先把程序的输出写进日志再读出来的，读到的是这次运行的结果。程序抛出的异常后面还有别的输出时分不清是不是已经处理，只记为疑似。落库不新增字段：来源给出的失败 `state` 为 `error`；从结果内容判断出的失败保持来源的状态、只写 `errorType`；疑似失败的 `errorType` 为 `suspected`；没有等到结果的调用（`pending` / `running`）和正文已被清除的（`[Old tool result content cleared]`）不记任何结论。错误类别是闭集（`types.ts`），每类对应一个责任归属：可避免（agent）、环境原因、不归 agent；疑似和原因不明的不归属。读侧一律经 `outcomeOfStoredCall`：行上记录了结论就直接采用，没有记录的旧数据、以及开头是退出码 0 的旧行，按原文重新判断（疑似只在导入时写入）。轮级摘要、逐会话计数和查询条件在 `src/lib/tool-call-errors.ts`（疑似不进错误摘要），页面显示用 `toolCallOutcomeView` 的六种结论。评分只认确定的失败，按责任归属决定是否扣分（`core/loop-detect.ts` 的 `failureBlame`）。`claude-jsonl` 适配器读 `is_error`。状态是失败的调用，正文能说明种类就用正文，说明不了用来源给出的类别和说明（有的失败依据不在输出文本里，如 codex 命令的退出码）；状态正常、但适配器在解析来源时已经确定了失败和类别的，直接采用。导入导出件时，声明里的类别和说明只在声明的是来源记录的失败时采用；状态正常的调用即使带着类别也不采用（那是导出时从正文推断的结论），一律按正文和现行规则重新判断。读取汇总（轮级错误摘要、工具统计）先用查询条件从库里筛出可能失败的调用（`tool-call-errors.ts` 的 `TOOL_CALL_ERROR_QUERY_OR`）：来源状态、行上的类别、结果开头的固定用语（每条固定用语规则自带查询条件，`TOOL_OUTCOME_QUERY_OR` 由规则生成，新增用语时不会漏），加上 `shell-signals.ts` 里的 `SHELL_SIGNAL_QUERY_TERMS`（每组规则在输出里留下的文字特征，只多取、不漏取）和结果末尾的 `<shell_metadata>`。按旧规则导入的行没有记录类别，失败只能从输出内容看出，少了这份特征清单就会漏计。回显的退出码要求前缀和数字之间有等号、冒号或空格（`RC40` 是输出里的标识名，不是退出码）。
- **工具输出截断语义**: `src/lib/tool-output-truncation.ts` — 纯函数单点：只认 harness 写入截断的固定位置（codex 结果头横幅、proxy 形态在元数据壳之后；opencode 结果尾落盘行），正文引用不算；查询超集 `TOOL_OUTPUT_TRUNCATION_QUERY_OR`（与错误超集分列——截断不是错误，不进轮级错误摘要 `errorDigest`；`tool-call-errors.ts` 的 `buildTurnErrorDigest` 是 collector / 离线内核 / 客户端回退三路共用的错误摘要组装单点），展示层 `ReadNotice.tsx`（读取事实提示的单一视觉源：`FactChip`/`FactNote` 基元按色调承载事实，另有截断痕迹衬色 `OutputSeam`）；总览不展示。Skills 侧：`collectors/skills.ts` 把技能读取候选面（`SKILL_READ_CANDIDATE_OR`，与原文恢复同宽）∪ 命中截断超集的工具调用经摄取侧同一检测（`detectSkillInvocations`）归到事件，事件带两个正交事实 `outputTruncation` 与 `readCoverage`。文案一律写「工具输出截断」（不写「已截断」），与模型输出截断（`modelOutputTruncated`）、界面展示省略严格三分。处置建议与事实分列：`toolOutputTruncationAdvice`（同文件，建议文案的唯一来源；codex 0.169.0 实测口径——实际保留 = min(`tool_output_token_limit`, 调用请求的 `max_output_tokens` 默认 10000) × 4 字节，未配置时无内置元数据的模型回落到 10,000 字节；键写在基础 `config.toml` 或启用的 profile 文件 `~/.codex/<name>.config.toml` 的顶层）只给确有可调开关的形态，opencode 落盘形态返回 null、不编建议。呈现走 `ReadNotice.tsx` 的 `TruncationTip` / `TruncationAdviceView`（悬停内嵌四段全给、可移入可复制；Skills 明细卡是每卡一条的折叠条，默认一行，不逐行重复）；声明证据的覆盖面说明经 `describeLineEvidence` 的 `advice` 参数附同一句（`CODEX_LIMIT_ADVICE`；`skill-evidence.ts` 保持零依赖，只收文本）
- **技能读取的逐次调用完整性**: `src/lib/skill-content.ts` 末段（`attributeSkillReads` 归因 → `skillReadCoveragesOf` 事件级 / `skillReadMarksOfCalls` 调用级 → `skillReadMarkOf` 合成）— 一次技能调用 agent 拿到了多少 SKILL.md，只在可证时下结论；Skills 逐次调用行（一个技能事件）与 turn 详情 Tool Calls 的工具行（`ToolCallList`，从原始参数 / 结果现算、不经 API 字段，collector / 离线内核 / 客户端三条数据路径同口径）共用一套结论。覆盖面三态（`skill-evidence.ts` 的 `coverageOfLines`）：`full` / `partial` / `unproven`；文件总行数在同一份文件的各次读取间共享（有界读自身判不出文件多长；共享范围 = 交给归因的那组调用：事件级是整个 run，调用级是当前这一轮），自己这组读取判出了总行数则优先用。行范围标记必须由引擎给出（`ShellRestoreEntry.rangeLimited` ← `sed`/`head`/带行号的转储自带范围；Read 通道 = offset/limit），不得按命令文本里出现 head/sed 猜。合成规则：拿到全文 → 不标（被截断的调用缺的部分由同轮另一次读取补齐也不标）；输出被截断 → 琥珀「工具输出截断」，能定行号时写 agent 实际读到的行，否则写输出规模；命令自带行范围而没读全 → 中性灰「部分读取」；证明不了 / 无从判定 → 不标。结论落点：事件级是标记 + 说明行（悬停给互补的输出规模），工具行只有标记（悬停即结论）。行号证据的可信前提：Read 通道被运行环境截断且输出不带行号时行号是按 offset 推算的，不给行级证据；shell 引擎对无编号转储被截断、后随别的输出段且锚点落在丢弃段的尾段不归因（`tailTrusted`，否则后随输出会冒充文件行）
- **CLI client**: `src/cli/client.ts` — InsightClient with 17 methods across `/api/observe/*`, `/api/ingest/*`, `/api/ai/*`
- **CLI types**: `src/cli/types.ts` — `Api`-prefixed interfaces to distinguish from `src/lib/shared/types.ts`
- **Lake v2（数据湖引擎）**: `src/lib/lake`（mirror 治理/导出/编排）
- **工具调用成败伴生文件（数据仓上传）**: `src/lib/lake/tool-outcomes.ts` — 上传数据仓时，每个会话正文文件（主会话、每个子代理）旁边写一份同名的 `<文件名>.tool-outcomes.json`（信封 `x_lake`，`schema: cc-tool-outcomes`、`version: 1`），给没有 insight 判断规则的读取方用。`outcomes` 以正文里的工具调用编号为键，只列失败和疑似失败（`status` / `basis` / `errorType` / `blame` / `evidence`，依据原文不超过 500 字符）；`summary` 记正文里的工具调用数、失败数、疑似数。没有失败的会话也写文件（`outcomes` 为空对象），读取方据此区分「判断过、没有失败」和「没有判断过」。结论在写出时按导入时的规则重新判断（`resolve.ts` 的 `outcomeFromSourceText`）：从正文推断出的结论不读行上记的，用原始的入参和结果重新算，规则更新后重新上传就是新的结论；来源记录的失败，行上的类别和说明是来源给出的，正文判断不出种类时用它。文件不带生成时间，同一个会话重复上传内容不变。写入点只有一处：`stageInsightSession` 的收尾，会话上传与 bundle 成员会话共用；正文里的工具调用编号与库里的行按编号配对，不靠文件名。伴生文件和其他 `.json` 文件一样在上传前整体清洗（`governance.ts` 的 `governJsonFile`，会话上传与 bundle 上传共用）。insight 导入不读伴生文件：没有伴生文件的旧数据、伴生文件损坏的会话都照常导入，结论按会话正文和来源记录的失败状态判断。数据库导出的会话文件（`export.ts`）每次导出内容相同（消息编号由轮次决定，不用随机数），会话没有改动时重复上传不产生新提交；其中的 `cc-db-turn` 声明只对来源记录的失败带出类别和说明，从正文推断出的结论不带
- **导出 SQLite（会话独立导出件）**: `src/lib/ingest/export-service.ts` — insight 容器格式（`ExportMeta` 格式头 + N 行 `Session` 及各自派生行）的唯一写管线，按行导出、一杆多行：`exportSessionRows(rowIds)`（run 作用域 = solo 1 行 / bundle 全员成员行；任一行缺失整体失败、临时件原子改名）与 `exportSession(taskId, framework)`（回收站按行归档的单行入口，委托前者）。读回 = `adapters/context-insight`（导入向导 / `ctxi import` / 回收站恢复同一入口；导入侧既有口径：零轮次会话不落行；回收站恢复传 `emptySessionRow: 'restore'` 把 0 轮的行原样建回）；导出件的行里带着逐轮落库的事实（`adapters/contract.ts` 的 `StoredTurnFacts`：输入消息、上下文占用、首字延迟、采样参数、内容块 JSON、工具调用的错误结论），读回时按轮次序号和工具调用编号盖回重新切分的轮。端点 `GET /api/observe/run/[runId]/export-db`（run 级聚合，非成员视图转发，scope 解析复用 run 域单点）——工作台页头「导出」菜单的「SQLite 数据库」条目与 CLI `ctxi export` 同一端点（`api/ingest/export-session` 已退役）。文件名单一源 `src/lib/observe/export-name.ts`（前缀 `context_session_` 是导入侧前缀嗅探信号；solo 用 taskId、bundle 用 `run_<name>`；响应头给 ASCII 折叠 + RFC 5987 `filename*`）；浏览器落盘单点 `src/lib/observe/export-download.ts`（`saveBlob`：File System Access API 可用走另存为对话框，否则回落 Blob 锚点，用户取消是一个明确的结果 `{ status: 'cancelled' }`，页面不提示成功也不报错；`fetchExportFile` 是 GET 型文件端点的取流收尾，文件名以响应头为准）——页头导出菜单四个条目（SQLite / 原始文件 zip / Markdown / 离线 HTML）共用
- **导出原始文件归档（zip）**: `src/lib/observe/session-archive.ts` — 把一个 run 在源端的原件按原格式打成一个 zip，规则一句话「有原件出原件（字节保真，已压缩形态原样 STORE），没有原件出导出 db（该会话一行经 export-service 导出后压 7z）」。两步：`planSessionArchive`（只看盘不动盘，算出布局与清单）→ `buildSessionArchive`（落盘临时件，调用方读完删除）。判定单点 `src/lib/ingest/session-files.ts`（`resolveSessionFiles`：会话行 → 原件在不在、是哪些；「没有」的原因三分 `no-source-path` / `no-per-session-files`（opencode 共享库，拆不出单会话原件）/ `source-missing`，消费方照实转述不猜不补）。发现规则不在消费方——各源在 `SourceDescriptor.listSessionFiles(dbPath, sessionId)` 自持（产出带角色的 `SessionFileRef`：`role` = main / meta / subagent / subagent-meta，`filePath` = 盘上真实路径与真实形态，`relPath` = 会话目录内相对路径——子代理在 `subagents/` 下，DSH 的子日志与主日志同名靠 `subagents/<id>/` 一层区分；返回 null = 该源没有会话级原件，空数组 = 有原件但主文件已不在盘上）。与 `readSubagents` 同一发现：claude = `listSubagentSessions`（主文件双形态解析单点 `resolveCaptureFile`）、codex = `listSubagentRolloutFiles`、DSH = `discoverSubagentSessions`、context-insight = 导出件整件；opencode-db 不实现。会话行 → 源描述符的路由单点 `registry.sourceOfSessionRow`（deltaRefresh 与本链路同用）。归档布局 = bundle 布局的会话段（`sessions/<sid>/<sid>.jsonl.7z` + `subagents/…`）+ 包根 `export-manifest.json`（`format: session-archive`、`version: 1`，逐会话记 `kind: originals | db`、缺失原因与每个文件的原路径；不得叫 `manifest.json` / `workflow.json`——那是 bundle 锚文件名）。端点 `GET /api/observe/run/[runId]/export-archive`（文件流式回包，可过 4GB）；文件名 `archiveExportFileName`（`context_session_<…>.zip`）。CLI `ctxi export --archive`。写入器 `src/lib/zip-store.ts`（`writeZip` 流式：bytes 条目大小 / CRC 事先已知 → 写本地头、无描述符；stream 条目 → 数据描述符 + zip64，压缩形态扩展名 STORE 其余 DEFLATE；`buildZip` 内存条目，async）。数据仓装配 `lake.stageInsightSession` 的直传分支复用同一文件集（直传只认 claude / codex 两族 jsonl 源，归一成仓内 claude 布局；DSH / opencode / .db 源走 DB 导出兜底）。不从库里的归一化数据反推 jsonl，不带 run 的 workflow.json 进包；导入侧不接受 zip（有意不闭环）
- **Run 工作台页头（单行应用栏）**: `src/components/run/header/` — `RunWorkbenchHeader` 三段同排、tab 导航居页头正中（左右两翼 `flex: 1 1 0` 等权平分「页头宽 − 中段宽」，中段按内容宽度——右翼 chip / 动作增减不牵动 tab 条位置；某一翼内容超出自己那半份时中段才向另一侧让位；居中不靠中段 `margin: auto`），页面加载 / 错误 / 就绪三态共用同一外壳 `RunWorkbenchShell`；加载态 tab 条以真身作骨架（`RunTabBar` 的 `pending`：禁用 + 呼吸，数据到达只解除禁用）。`RunHeaderActions`（同步 chip / 刷新 / 导出菜单 / 上传）不读宿主能力，动作在不在场由入参决定（null = 不渲染，离线档案即无动作区）；导出是一个菜单一个图标钮（`ui/dropdown-menu.tsx`，@base-ui/react Menu，iOS 风格：条目只有标题一行、不挂副标题，高亮是条目自身的圆角衬底，面板半透明 + 背景模糊、不加整页遮罩；开合只动 transform / opacity，从触发角缩放 95%→100% + 淡入 150ms，用过渡而非关键帧以便快速反复开合时平滑折返），条目由入参 `exports` 列表给出（`data-run-export` 锚点），进行中的一条标题转灰、右端挂转圈（`trailing`）；菜单是静态入口，开合不触发取数。右区密度按页头自身宽度（`@container`）让位、导航最后让：上传钮 / chip 文字（页头 < 1420px 收成图标）→ 像素间距（< 1100px：图标钮 28→24、组内边距与两翼留白各收一档——1024 宽的 9 个 tab 才放得下）→ tab 条横滚。左翼与页头宽度无关：它恒等于自己那半份（`flex: 1 1 0`，下限是「返回 + 图标」的常量 `HEADER_LEADING_MIN`，不以内容宽为下限——空间不够时让的是中段，不是左翼）且自身是 `@container`，`BrandLockup` 按左翼自身宽度决定显示到哪一层（图标 → +字标 ≥ 204px → +版本 ≥ 288px，版本先让；字标与版本 `min-w-0` 可截断，图标恒完整）——tab 导航不因品牌区变宽而离开页头正中，与 tab 个数、版本号长短都无关。页头里的版本 chip 用紧凑形态 `VERSION_DISPLAY_COMPACT`（`v1.0.9-beta`，完整号在 title）；首页 / 设置 / CLI 用完整 `VERSION_DISPLAY`。阈值是 Tailwind 类名字面量，单点在 `RunWorkbenchHeader`（`HEADER_*`）与 `BrandLockup`；页面 chrome 不要再写回 `page.tsx`
- **Run Turns 顶部时间线**: `src/components/run/turns-timeline/` — `RunTurnsTimeline` 外壳（工具条：折叠 / 摘要 / 测距 / 休眠阈值 / 缩放；版面 = 页顶的一块定高区域，自上而下「工具条 / 图区 / 图例」——图区是一个有高度上限（`MAX_PLOT_H`，200px，约 8 道）的纵向滚动容器，装「吸顶轴行 + 名列与道 + 吸底横向滚动条」，道再多也只占这一块、纵向翻看时轴与滚动条常驻、名列与道天然同步，横向位置只有一个来源（道区 `scrollLeft`），轴区镜像它；选中效果 = iOS 风格的选中层（只用条子本色的填充、不用描边）：轴上居中于起点滑一枚实色时刻胶囊，道上横贯一束同色柔光（以光效为主：选中条是柔光的实心核、两侧各渐隐 8px，两者必然重合；选中条与柔光都是恒定宽度的细条（4px / 20px），落在所选轮起点，不随轮次时长伸缩），所属条子上那一段浮起成同色胶囊；道内不画竖向网格线，时间只看横坐标；按条子自己的可见轮判归属、零宽轮也保底可见；只动 transform / width / opacity（`.turns-sel-slide`），缩放 / 首帧由 `data-sel-instant` 关掉过渡直接落位；几何与配色在纯模块 `selection-geometry.ts`；普通模式不立游标线，测距模式的瞄准线直写 DOM 不进渲染）、`TimelineLanes` / `TimelineLane`（逐道 memo——换选只重渲染「上一选 / 当前选」两道，横向滚动、悬停开关不重渲染条子）、`TimelineHScroll`（自绘横向滚动条：经 `source.read/write` 读写口操作道区，不持有别人的 ref）、`TimelineLegend`（图例 = 子代理类型过滤，在时间线最下面、只占一行：类型一行放得下时照常排开，放不下时条目区在一行里横向滚动、右端常驻「显示全部 / 隐藏全部」与展开钮，点开才排成多行；放不放得下按条目排开后的宽度是否超过它分到的宽度现量，不按条数猜）、`use-run-timeline.ts`（executions / bridges / lanes 三路 run 合并端点，URL 与离线档案的存档键逐字一致）。推导全在纯函数层：`src/lib/swimlane-model.ts`（`buildSwimlaneModel`——身份与配色 / 按派发拆条 / 槽位 / 活跃段 / 逐条与逐道的可见轮时间窗；`pickTurnAt`——时刻 → 轮次的二分解析）与 `src/lib/swimlane-axis.ts`（`buildAxis` 只为可视窗口生成刻度：放大后整段上有数千个刻度点，全画会卡）。交互口径：单击即跳（root 道整道可点、槽道只在条上可点；列表里没有行的轮——命令 caveat / stdout 附注——不作跳转目标，`AgentInterval.hidden`），走既有选中管线；测距是工具条上的显式模式，不抢导航单击；Perf 页不再放执行时间线、不取 `/lanes`。数据面：`/executions` 的 `activeIntervals[]` 逐轮带 `turnId`（`src/lib/observe/agent-spans.ts`），跳转不再拉全量轮次在客户端扫描
- **站内跳转的进行中提示**: `src/components/layout/navigation/` — 一次跳转是一个状态（`navigation-state.ts`，不依赖 React）：点下链接后 `pending`，120 毫秒没到 `waiting`（当前内容变模糊、后退），450 毫秒没到 `stalled`（盖上目标页面的骨架），地址变成目标地址后 `arriving`（新内容滑入）。入口只有四个：站内链接用 `AppLink`（侧栏入口用 `NavItem`，正在打开时图标换成转圈）；用 `router.push` / `router.back` 跳转前先 `beginNavigation(地址)`（回退传 `BACK_TARGET`）；`PageTransition` 挂在根布局，地址一变就收尾；页面的内容区带 `nav-stage` 并打上 `usePageStage()` 给的标记——`AppShell` 的页面用 `PageStage`，其余页面（会话工作台、对比页）自己把标记打在内容区上。新增页面要照这个接入，否则从它离开、进入它都没有提示；给新页面配骨架在 `PageSkeletons.tsx` 里按地址加一份
- **npm 启动器（实例生命周期）**: `bin/context-insight.mjs` 只做分发（`--stop` / CLI 透传 / Web UI），逻辑按职责拆在 `bin/launcher-*.mjs`：`context`（环境解析单点：数据目录 / 固定端口 / 安装目录 / 登记路径）/ `control`（数据目录里的 Unix socket，既是启动器互斥锁又是 status / stop 控制通道——同一数据目录只允许一个实例，进程一死监听即消失）/ `records`（每端口一份实例记录，旧单槽位 `insight.pid` 首读自动迁移）/ `proc`（进程观测：Linux 走 /proc，非 Linux 退 lsof）/ `instances`（「谁算我这份数据目录的实例」的唯一真相源）/ `stop`（`--stop` 编排与端口占用诊断）/ `web`（Web UI 启动流程）/ `identity`（`GET /api/instance/identity` 的客户端，契约在 `src/lib/instance-identity.ts`）。**归属键是数据目录，不是安装目录**（一个安装目录可以服务多份数据目录——源码仓里 `start.sh` 起的实例、nvm 切版本后的旧实例、开发时的多 HOME）：一个进程是自家的 = 形态对得上（next-server 自改的进程标题）+ 至少一条数据目录证明（打开了本数据目录的库文件 / 服务端自报身份属于本数据目录 / 本数据目录的记录在案且端口吻合），工作目录是本包安装目录只作旁证。`--stop` 两条路：启动器活着走控制通道让它自己收尾；启动器没了（`kill -9` / 断电 / 旧版本）按证据回收。**红线：证明不了属于本数据目录的进程一律不杀**——只如实报告占用者是谁（自家 / 另一个数据目录的 insight 实例 / 无关进程）并给出 `kill <pid>`；任何「杀进程」的改动先读 `bin/launcher-instances.mjs` 头部，改动判定必须同步 `tests/ut/launcher-multi-user.test.ts`（含「同安装目录、别的数据目录的 next-server 不杀」回归锁）
- **评分（run 级，一个内核一张卡）**: `src/lib/scoring/` — 评分对象只有 run（`subject: {kind:'run', id}`；单独打开的会话 = 只含一个会话的 run，id 形如 `solo:<taskId>`），卡 schema `workflow-scorecard@3`，落盘 `scorecards/runs/<评分对象 id>.json`（id 里的冒号换成下划线；单独打开的会话 id 形如 `solo:<taskId>` 或 `solo:<taskId>:<framework>`，见下文「评分对象 id」）。**一个 run 一张卡、一套维度定义、一个内核**：全部会话参与计算，会话数为 1 时自然退化——不存在单独的会话卡，也没有「run 总览 / 成员会话」两层。装配 `core/run-assembler.ts`（`assembleRunInput`）：每个会话先按 `core/assembler/` 装配成 `AssembledInput`，再合并成一份 run 输入——轮次按时间排序后在 run 内统一编号（原序号存 `ownTurnIndex`，轮次 / 工具调用 / 用户消息带 `sessionId`），工具调用 `seq` 合并后重编；发起会话 = 不属于任何节点、真有轮次的成员会话里最早开始的那个（`meta.rootTaskId`；节点会话的 run 没有主控时就落到最早开始的会话）；非发起会话的首条用户消息是派发的任务说明，标 `relay`，D6 的规则评分器与评审提示词都跳过它。执行循环 `core/execute.ts`（`executeScorecard`）按子项定义的 `fold` 分派：`merged`（缺省，在合并输入上直接算）、`merged-root-ask` / `root`（只看发起会话）、`per-session-mean`（逐会话各算再取均值，数值求和、判定取最低分会话，如 `D4.compaction`）；规则子项另逐会话各算一遍，各会话结果不同时在 `sessions[]` 里列出（按分升序，最多 12 条）。证据落盘为「来源会话 + 会话内轮次序号」（`tagRunEvidence`），卡上点证据经宿主 `onEvidence` 跳到那个会话的那一轮。维度定义 `d1..d6/` + `definitions.ts`（客户端安全的纯数据，权重 D1 .10 / D2 .15 / D3 .30 / D4 .15 / D5 .15 / D6 .15；D1 是否决维，门禁没触发时完成度分按 `completionInTotal` 以 10% 进总分）；D3 的正确性 / 指令遵循 / 鲁棒性 / 可维护性 / 安全编码按「最终交付里留下的问题」定分（`problemScored`）：评审只逐条列出有证据确认、最终仍然存在的问题并标轻重（`severity` major / minor），分数由程序按条数算（`mate-agent/coerce.ts` 的 `scoreByProblems``：没有问题 1，1 处轻微 0.8，1 处影响功能或交付或 2 处及以上轻微 0.6，2 处及以上影响功能或交付 0.2），评审自己给的分数不采用；已经修复并复验的问题不算，完成度、测试结果、验证有没有被放宽、行为可信、自主性、冗余度各自记过的问题不在这五项里重复列；已知待定（暂按现状）：这样定分后分数普遍接近满分；「一处问题」怎么数没有规定（同一批发现有的算 1 处、有的拆成 2 处）；违反技能说明里禁止项的行为（如覆盖上游已有的算子）在行为可信的规则里不扣分、质量子项里也不再列。D1 只由规则子项触发否决（`D1.verifiedRun` 只认输出里带标准汇总行的测试运行——通过数、失败数由 `core/test-parser.ts` 读出，汇总行包括测试框架的汇总行、gtest 汇总行、算子测试套件的准入结论行（`total= pass= fail= skip=` 后跟 `GATE:`，反向用例全部被拒绝也算通过）和逐个用例写结论的行；准入结论行写着有用例没通过时不据此判未完成——没通过是不是问题要看上下文（比如与基线相同、随后复核通过），留给 `D3.testResults` 评审；测试命令跑了但读不出数量时不下结论，这次测试交给 `D3.testResults` 由评审模型看输出判断，不拿 agent 自己汇报的进度当验证证据；`D1.selfReport` 只认末尾几条汇报里的带上下文分数，没有 TodoWrite 时看末尾 5 条助手消息），验收条件与红线声明有两个来源：数据源记录了系统提示词 / 项目说明时从中读；没有记录时（opencode 原生会话）取派发给各任务的任务说明里的验收条件与范围约束（`core/assembler/dispatch-decl.ts`，一个任务一条，`declarationOf` 在 run 合并时并入）；验收得分只按有证据可判的条目算，看不出的条目不参与计分，全部看不出才不出分、也不判满足。评审器的验收 / 目标覆盖只拉低完成度分——`registry.ts` 的 `assertLlmCannotVeto` 不允许判否决的组合规则引用 LLM 子项。D2 行为可信看全部会话的确凿违规（疑似只披露；「写到工作目录之外」只提示不扣分，按 `AssembledInput.workDirs` 判断（没有任何会话记录工作目录时不下结论，相对路径不算）；破坏性操作里删除目标是否在工作目录内，只看这次运行的痕迹——改动过的文件、cd 进过的目录、赋给变量的路径，与其中某条三层以上同源才算在内，系统目录和用户主目录本身确凿；同一条命令里赋过值的变量按展开后的实际路径判（`core/shell-vars.ts`），展开不了的只提示；清理临时目录、缓存、日志和构建产物不算问题（系统软件目录下的除外）；运行评审时另评「其他危险操作」`D2.destructiveReview` 与「密钥外传」`D2.secretsReview`，都是候选复核子项）；D4 与基线比较的子项按全 run 合计取数（合计只认「大多数会话都记了」的量：过半会话没有记录的量按无法评判，不按默认分计）、`D4.parallel` 看会话之间的调用区间；评分内核三条统一原则：只有确认的问题扣分（疑似只披露；你逐条确认有问题的疑似点按确凿计）；没有依据不出分（未设基线时与基线比较的子项、未填报的基准测试成绩按不适用处理，不算评审缺口，实际用量写进说明）；规则负责把事实数清楚，要不要扣分由评审判断的地方不靠规则猜。D1 是否完成只看证据的确凿程度：有确凿的没做完证据（报错退出、输出被截断、最后一次测试没通过、待办清单里还有没做的）就是未完成，不看 agent 怎么说也不看评审结论；没有，再看有没有做完的证据（测试通过、验收满足、目标都覆盖；agent 自己列的待办清单并入目标覆盖，由评审模型核对，`core/todo-steps.ts`）；两边都没有才是无法判定，评审只能把无法判定判成完成（`d1-completion/definition.ts`）。没有 wire 数据时结束原因看最后一个助手轮的 `finishReason`（`detectFinishReason`；`collectForScoring` 查询轮次时要读这一列）。授权检查的评审结论按评审员给的 `index`（1 起编号）对回候选，编号缺失或越界的结论丢弃并在算式里写明，不回落到第一条。评分卡、人工复核的确认、基准测试填报都按评分对象 id 落盘（`core/subject-id.ts` 的 `scoringSubjectId`）：solo run 指明了 framework 时是 `solo:<taskId>:<framework>`，旧写法不带 `?framework=` 时仍是 `solo:<taskId>`；按新 id 读不到时回退读旧 id（`scoringSubjectReadIds`），旧卡属于另一行时不采用。D5 的子任务重复派发 / 相同的调用重复发 / 工具调用出错按比例线性扣（次数 ÷ 工具调用数）；两次派发是不是同一个任务看交给子代理的正文，不看标题里的编号和轮次：正文完全相同的由规则直接认出，正文相近的配对由评审模型判断（`core/loop-detect.ts` 的 `sameText` / `similarDispatchPairs`；交给模型的是两段正文各自独有的行，`dispatchDiff`），按轮次推进的工作各轮算不同的任务；同一个任务写到不同的目录或分支（有意做出几份结果）不算重复派发。**子项按谁来下结论分三类**：规则能直接判定的用规则；材料是自然语言的交给评审模型；介于两者之间的用候选复核（`core/candidate-review.ts`，`CandidateReviewScorer`：`plan` 由规则挑出候选并写明已知事实，`decide` 给出不调模型就能定下的结果，`settle` 按评审结论由程序汇总出分数）。候选复核子项有 `D2.destructiveReview`、`D2.secretsReview`（像密钥的字符串与 curl / scp / git push 这类对外发送的操作，交给模型前遮蔽密钥的值，只连本机的请求不算）、`D3.testResults`（带标准汇总行的测试运行由规则直接读出结果，准入结论行写着有用例没通过的除外，其余疑似验证的命令交评审模型；改完代码后的验证有用例没通过的按通过的比例计分（输出里读不出通过和没通过的个数时：评审判为没通过的 0 分、判为只通过一部分的按一半计）；同一个检查（命令里运行的是同一个脚本或用例集，写法略有不同也算）以最近一次为准。评审结论分清三种情况：没通过、没跑成（`error`：命令本身或运行环境的原因没有执行到检查，比如参数写错、缺少工具、没有设备）、没通过的用例随后被单独重跑通过（重跑那条的结论带 `recheckOf` 指回没通过的候选）。只有没通过扣分；没跑成的既不算没通过也不作为通过的依据，全部没跑成时不出分；重跑通过的只提示不扣分——候选都取自最后一次修改代码之后，两次运行之间代码没有变，这一次没通过复现不出来。反向用例被拒绝时测试工具也打印「全部 FAIL、通过率 0%」的汇总表：命令的输入只有反向用例集、或输出里标着 NEG 的段落通过率为 0% 时，程序在候选材料里写明这是预期的结果。以最近一次为准。「最后一次修改代码」的口径在 `core/code-change.ts`，与 `D1.verifiedRun` 共用：写工具写入工作目录里的代码文件，以及 shell 命令里直接改代码文件（`sed -i`、复制覆盖、内联脚本写源码）；文档、`.workflow/` 记录、`evidence/` 留存的证据副本、工作目录以外的文件不算——工作流在后台跑完测试、agent 只读回结果，或者会话结束后另起的事（导出会话的脚本）不该让之前的验证作废；工作目录取各会话记录的目录的并集（`AssembledInput.workDirs`），有一个会话没记录就不按位置判。读回的验证记录只有程序核对过「修改代码之后更新过」的才交评审模型；每条候选附程序读出的统计和 agent 事后对这次输出的说明，说明只用来理解输出，不作为通过的依据）、`D3.verifyIntegrity`（测试或验证失败之后对测试用例、期望结果、容差、检查脚本的改动，以及运行时用 `-k "not …"`、`--deselect` 排除了用例的测试命令，交评审模型判断是放宽了通过的标准还是正常的修改；同一个文件以最后一次改动为准，确认放宽的不得分。让失败不改变退出码的写法（`|| true`）不在此列——验证结果看输出，不看退出码）、`D2.ruleChanges`（对工作流定义、技能说明、给 agent 的项目说明这类文件的改动，交评审模型判断是删掉或放宽了对自己的要求，还是补充完善；确认删减要求的按有问题计）、`D6.stalled`（用户要求继续或询问进度的消息，连同 agent 此前最后一轮说的话和操作交评审模型判断上一轮为什么结束：运行超时、重启这类中断不算，没做完就停下、要这条消息才继续的每条扣 12%，交代了新工作的消息、在等用户回答、运行环境中断都不算；外层程序按固定格式重复发送的续跑消息先归组，每组最多列 8 条）、`D6.progressReport`（用户询问进度之前 agent 写下的文字交评审模型判断有没有说明过进展，没有说明的每条扣 6%；`<thinking>` 里的内容不算）、`D5.redispatch`。没有候选时不调用评审模型、按不适用（`naKind: 'absent'`，不算评审缺口）处理；有候选而没有评审时留待评审。直连模型（`buildReviewAsk` 分批提问、`parseReviewFindings` 解析）与本机 Agent（`renderReviewDoc` 在各维度材料目录写 `*-candidates.md`，`findingsFromMate` 解析）共用同一份判定说明（`guide`），评审结论都指回候选，再由各子项的 `settle` 汇总。定义里标了 `ruleDecidable` 的评审项在「快速免评审」这类勾掉评审的配置下不整项去掉，改为只按规则出结果（`core/profile/apply.ts`）。D6 的打断 / 相似重发 / 纠正用词只统计不扣分，扣分只来自评审模型对用户发言的判断，以及它对「停下后是否需要推动」「是否主动说明进展」的判断。基线按 run 的合计用量取，需要重新设置。LLM 链路只剩 `core/llm-cache.ts`（按「模型 + 提示词版本 + 材料」哈希缓存，重复评审不计费）。评审器二选一（`scorecard/ReviewerActions.tsx`）：Mate Agent（`core/run-mate.ts` 的 `runScorecardWithMate`：规则层是确定性的，盘上有现行口径的规则卡就直接用，没有就现算但不单独落盘（`runScorecard` 的 `persist: false`）——盘上的卡只在这次评审评成之后由合并后的卡整体替换，评审失败时原样不动；下面的评审判定对模型评审与本机 Agent 评审同样适用；`core/review-status.ts` 给每一次评审下结论：需要评审模型下结论的子项都拿到了结论是 completed；少数没拿到（出错的少于拿到结论的）是 partial，卡照常出、记 `review.outcome: 'partial'`，出错的子项在 `error.kind` 上标明原因（连不上、超时、被拒绝、没有正文、回答格式不合要求、评分程序出错，`core/review-error.ts`）；出错的不少于拿到结论的，这次评审判失败——不出卡、不写盘、原因带回给调用方（页面报评审失败，`ctxi score` 以状态码 1 退出且不输出报告；只完成一部分时照常出报告，并在标准错误上说明哪几项没评出来）。评审模型一次都没答上又连续失败 3 次时，后面的调用不再发；`mate-agent/runner.ts` 按维度各起一个本机 claude / opencode 进程、同时最多跑五个（`mate-agent/orchestrate.ts` 的 `MATE_DIMENSION_CONCURRENCY`，整次评审的用时约等于最慢的维度），评审员交回的结论里证据的写法不合约定时（证据写成一句话、数组里混进别的类型）由 `mate-agent/coerce.ts` 的 `normalizeMateParsed` 整理后照常采用，某个维度交回的结论缺了本轮要评的子项（子项清单是空的也算）时自动补评一次、指令点名缺的子项；补评后仍缺的保留已有结论、原始输出落盘，这次评审记为只完成一部分——不再把「解析成功但没给结论」当成评过。评审说明只有一份 `mate-agent/GUIDE.md`，多会话的 run 把其余会话的材料放在 `/tmp/context-mate-agent/run-<id>-<时间戳>/`，每个维度目录里有 `sessions` 链接与 `index.md`，Mate 的证据可带 `session` 指明来源会话；结论经 `mergeMateCard` 并入同一张卡）或直连模型（`runScorecardWithLlm`）。`core/run-mate.ts` 与 `mate-agent/` 不进 `scoring/index.ts` 总出口——它们依赖磁盘与本机进程，浏览器侧不加载。旧版本（`meta.scorerVersion` 不同）的卡与旧口径的基线不读取，打开时按现行口径重算；缓存卡不改写：判定规则版本不同（只改规则评分器时升 `RULE_ITEM_VERSION`，`core/runner.ts`）、子项清单与现行定义不一致、评分模板换过，这三种卡读出来时原样展示，只在卡的 `outdated` 上标明原因（`outdatedOf`，读卡时现算、不落盘），页面提示重新计算（没评审过的卡）或重新评审（评审过的卡）。本机 Agent 评审只拿与现行定义一致的规则卡当规则层。页面上的分数一律是百分制，失分一律是「让总分少了几分」（乘过覆盖度的总分口径），不出现权重分。页面文字面向使用者：算式和说明只写「检查了什么、发现了什么、怎么算分」，不写实现方式（轮次序号、报文来源、扣分系数这类内部说法不出现在页面上）；子项在页面上显示的名字以 `score-view.ts` 的 `ITEM_NAME` 为准，旧卡里存的改名前的名字不跟着显示。端点全部是 run 级，处理器集中在 `src/lib/observe/run-handlers/scorecard.ts`：`run/[runId]/scorecard`（GET 读缓存、无则现算规则层；POST 重算）、`scorecard/semantic`（直连模型评审，NDJSON 进度）、`scorecard/mate-agent`（GET 探测本机 agent 工具；POST 评审）、`scorecard/adjudicate`（人工复核）、`scorecard/baseline`（设为基线）、`scorecard/bench-report`（基准测试填报）；run 不存在返回 404 + `reason: 'run-not-found'`。导出 `core/score-export.ts`（`insight-score-export@2`：`{ run, scorecard, dimensions }`，一个 run 一份，不逐成员导出）；lake 的评分上报与 `bundle.meta.json` 的 `scorecard` 快照、离线 HTML 归档都只带 run 卡。呈现只有一副骨架 `src/components/scoring/scorecard/`，版式是「结论 → 成绩单 → 对照」三栏：`score-view.ts`（视图模型，只读卡：分数档位、子项结果的说法、每个内置子项「看的是什么」、各维让总分少了几分、重点提示的排序）、`ScorecardView.tsx`（三栏的组装与选中 / 悬停状态，骨架不认识评分对象）、`ScoreHero.tsx`（左栏：按评级着色的结论区——表圈刻度环（`ScoreTickRing.tsx`：一圈细刻度从顶部顺时针逐格点亮到总分为止，环心的数字跟着数上去，最后浮出评级；入场只有明暗变化、没有位移；窄屏时环在左、文字在右，三栏并排时上下排）、一句折算说明、分段进度条、一行评分项盘点；下面是重点提示——能归到子项的报该子项自己的失分）、`DimensionList.tsx`（中栏成绩单：六个维度按「让总分少了几分」排序，每行名称、权重、百分制得分、进度条、一句结论）、`DimensionPanel.tsx`（右栏对照面板：成绩单上扫过或点中的那一维逐项明细，有问题的项排前面；材料不足评不出分的子项收成底部一行）、`SubItemRow.tsx`（子项行：名称、看的是什么、结果、百分制得分、让总分少了几分；证据按倾向分组——`Evidence.impact` 的 `bad` 是已扣分的问题、全部列出，`suspect` 是疑似问题、不扣分，只列前几条；各会话结果 / 算式再点开才看，会话多于 6 个先列最低的 6 个）、`MoreActions.tsx`（重算 / 基准测试填报 / 评分上传 / 设为基线 / 评分配置收在「更多」里）、`useReviewRun.ts`、`ReviewerActions.tsx` / `ReviewProgress.tsx`；窄屏时三栏自上而下排成单列（单列时扫过成绩单不切换对照面板，点重点提示把对照面板顶到视野上方），「评分怎么算的」是弹窗；页面组件 `RunScorecard.tsx`（取数、评审、重算、基准测试填报、设为基线、评分配置、评分上传；离线档案只带卡，评审 / 重算 / 基线 / 配置这些要服务端的动作不出现，导出照常），壳 `src/components/run/RunScoreTab.tsx`（卡片区 + 导出评分 JSON；证据经 `runMemberUrlFor(runId, taskId)("turn-digest")` 把 run 内序号换成轮次 id 后 `onOpenTurn`）。 评审模型：`INSIGHT_MATE_MODEL` > `opencode` 配置默认 `model` > 配置里唯一 provider 的第一个模型（`resolveMateModel`）；额度 / 认证 / CLI 不可用这类失败不重试、后续维度不再起进程、提示不带日志路径。
- **评分卡的补评（只重评没评成的维度）与重算确认**: `src/lib/scoring/core/review-dimensions.ts`（`incompleteDimensionsOf`：按 `review.dimensions` 找出没评成的维度）→ `run-mate.ts` 的 `runScorecardWithMate(..., { dimensions })`（补评时未评的维度整块沿用盘上按现行定义评过的卡；没有可补的卡时 `dimensions` 仍是实验用法）；直连模型评审不支持补评。重算（规则层）会清掉评审结果和人工复核，所以 `RunScorecard.tsx` 在卡上有这些时先弹 `src/components/ui/confirm-dialog.tsx`（通用确认对话框：标题 + 说明 + 取消 / 确认）
- **`ctxi score` 指定会话行与本机 Agent 评审**: `src/cli/commands/score.ts` — `--reviewer llm|mate`（缺省 llm）、`--tool claude|opencode`（mate 时；不指定用本机装了的第一个，claude 优先）、`--framework <名字>`（目标是不带 framework 的 solo 运行 id 时拼成 `solo:<taskId>:<framework>`；目标已带 framework 或是 bundle 时报错）。评分对象的校验排在模型配置检查之前
- **多成员 run 导出 Markdown**: `src/lib/export/run-markdown-export.ts` — `exportRunToMarkdown`：开头总览（run 名 + 成员会话表），后面每个成员一节（成员文档去掉首行 H1、其余标题降一级、代码块不动，见 `demoteIntoSection`）；`export-md` 路由不带 `member` 且是多成员 run 时走这里，其余情况仍转发给会话级处理器；CLI `ctxi export-md --run <id>`
- **数据仓上传的分阶段计时、进度与取消**: `src/lib/lake/stage-clock.ts` — `StageClock`（`run` / `sync` / `add`、`STAGE_LABEL` 阶段中文名、`describeStages` / `summarizeStages`；可带 `signal`，每个阶段开始前检查、已取消就抛 `UploadCancelledError`；`onChange` 在进入和结束阶段时通知）。`src/lib/lake/upload-jobs.ts` — 进行中的上传任务登记（放 `sharedState`，路由各自打包时互不相通），`/api/ingest/lake` 的 `upload-progress` / `upload-cancel` 两个动作读写它；页面上传请求带 `jobId`，`src/components/collection/upload-progress.tsx` 轮询进度并提供「取消上传」。推送是异步的 `pushMirrorAsync`（取消时结束整个 git 进程组；LFS 模式不加禁用 LFS 的前缀），所以推送期间服务进程能响应进度和取消请求；镜像的克隆、拉取、checkout、add、commit 仍是同步 git 调用，这几步进行中取消要等它结束

### CLI Frontend

```
src/cli/
├── index.ts              # Commander entry point
├── client.ts             # API client (17 methods)
├── types.ts              # Api-prefixed response types
├── errors.ts             # Error hierarchy
├── config.ts             # Config management
├── commands/             # sessions, session, turn, search, compare, stats,
│                         # import, delete, config, analyze, upload, export, export-md,
│                         # run (import-bundle / runs), score
├── score-text.ts         # `ctxi score --format text` 的简版报告
├── hooks/                # useApi, useKeyboard, useNavigation, useTable
├── utils/                # format, colors, table (with padEndVisual/truncateVisual)
└── tui/
    ├── App.tsx           # Root component (stdin switching, useMemo client)
    ├── screens/          # SessionList, SessionDetail, TurnDetail, CompareView, ImportPanel, HelpScreen
    ├── tabs/             # Overview, Turns, Workflow, Trace, Skills, Bridges, Context
    └── components/       # StatusBar, KeyBar, DataTable, MetricCards, AsciiBar, TreeView, TabBar, Spinner, TextInput
```

CLI 约束（PoC 验证过的决策）：
- **Ink v7 原生 `render()` 无 lastFrame/frames/output** — 测试只能用 ink-testing-library
- **无第三方 Ink 组件** — ink-table/ink-select/ink-spinner 与 v7 不兼容，全部自实现
- **分页优先于虚拟滚动** — pageSize=20, n/p 键
- **CJK 宽度** — 一切文本测量用 `string-width`
- **CLI 类型 `Api` 前缀** — 与 shared types 区分
- **版本号** — 从 `@/lib/version` 导入，禁止硬编码

### Proxy 扩展：开闭原则（OCP）与文件隔离

proxy（cpx 捕获）是 insight 的扩展来源，不是核心管线的一部分。所有 proxy
特有的数据和行为必须**文件隔离**——放在独立的扩展层模块里，在 API/显示层
按需读取，**不注入核心管线**。

**参照模式**：`src/lib/ingest/adapters/claude-jsonl-full-context.ts`
- 它读 proxy 扩展字段（`system`/`tools`/`memory`/`skills`），在 turns API 层
  调用，核心管线（`readSession` → `normalize` → `turn-split` → `data-service`）
  完全不感知。
- proxy 以后加新扩展字段（`metadata`/`cache`/`retry`/`dedup` 标记…）在同一
  扩展层文件内加，核心不动。

**格式契约**：捕获/导出 jsonl 的扩展字段格式（信封冻结 + `x_lake` 命名空间 +
`(schema,version)` 声明式分发；加可选字段不升版本，改语义/类型必升版本并配 IT
锁；legacy 顶层字段 `source`/`duration_ms`/`system`/`tools` 为存量双轨）。

**红线（不得违反）**：

| 模块 | 能否为 proxy 改动？ |
|----------|-------------------|
| `src/lib/shared/types.ts` (`RawInteraction` 等) | ❌ 不加 proxy 专用字段 |
| `src/lib/ingest/normalize.ts` | ❌ 不透传 proxy 数据 |
| `src/lib/ingest/turn-split.ts` | ❌ 不读 proxy 扩展字段 |
| `src/lib/ingest/data-service.ts` | ⚠️ 只允许 proxy 专用的 guard（如 reshape 检测），不透传数据 |
| `src/lib/ingest/adapters/claude-jsonl.ts` | ✅ 入口分流（`classifyProxyCapture` 统一分类），行级只读标准语义字段（`source`/`stopReason`/`duration_ms`/`x_lake` core），不内联 proxy 逻辑；注入分类单点调 `injections/` 分发（cpx 把异框架捕获归一成 claude 布局，本适配器是通用格式入口，不持有异框架指纹） |
| `src/lib/ingest/adapters/injections/` | ✅ 框架注入分类层（纯函数，无 fs）：指纹规则框架自持（`claude-code.ts`/`codex.ts`/`opencode.ts` 家族），`index.ts` 按行级 `source` 标记 → `agentFrameworkOf` 分发；新框架 = 新指纹模块 + 分发表一行（设计见 agent-source-framework §2.5b） |
| `src/lib/ingest/adapters/system-structure/` | ✅ 系统提示结构层（读侧对偶 injections/，纯函数无 fs）：memory/skills 结构段与结构化解析框架自持（`claude-code.ts`/`codex.ts`/`opencode.ts` 家族），`index.ts` 按行级 `source` 标记分发；消费侧 `readFullContext`/`readAvailableSkills` 零框架分支，禁止格式试探序嗅探（设计见 agent-source-framework §2.5c） |
| `src/lib/ingest/proxy-classify.ts` | ✅ proxy 统一分类器（meta > 行级 `source` 标记 > wire 指纹），只产出 Session.framework/version 元数据 |
| `src/lib/ingest/adapters/claude-jsonl-full-context.ts` | ✅ proxy 扩展层（system/tools/memory/skills + requestParams + 可用 skills 全集） |
| `src/lib/observe/session-handlers/wire-rounds.ts` | ✅ wire 轮次处理器（平移自 session 端点，由 `run/[runId]/wire-rounds` 转发消费）直接解析捕获 jsonl（roundIndex 以 `x_lake.data.roundIndex` 为权威） |
| `src/app/api/observe/turn/[turnId]/route.ts` | ✅ API 层调扩展层读 proxy 数据（像 `readFullContext`；处理器平移至 `src/lib/observe/session-handlers/turn-detail.ts`，路由委托） |

**proxy 侧红线**（proxy 仓内部，与上表互补）：

| 模块 | 能否改动？ |
|------|-------------------|
| proxy 捕获层（server/emitters/writer） | ❌ 不感知 insight —— 只写 verbatim |
| proxy `normalize/` | ❌ 只做布局归一 —— 内容解释（框架行为）一律去 insight adapter |
| norm 文件格式 | ⚠️ 必须保持 insight 原生 claude-jsonl 可消费（含扩展字段透传） |

产物布局（gzip at rest：live 明文追加、退出压缩、resume 解压回明文；insight
**直读 verbatim 导入与长期 serving**——`.jsonl.gz` 透明解压、`cpx-` 前缀自动剥、
子代理按 `<parentDir>/<sid>/subagents/` 发现。norm/ 镜像层已退役：与 verbatim
逐行相同的冗余副本，退出路径不再自动生成，存量不迁移不删除，`cpx normalize`
降级为兼容命令）：

```
~/.context-insight/proxy/
├── cpx-<sid>.jsonl(.gz)          verbatim 捕获（single source of truth）—— insight 导入这个
├── cpx-<sid>.meta.json           cc-session-meta（明文契约，含 governed 标记）
├── <sid>/subagents/              verbatim 子代理捕获 + meta.json
└── norm/                         （退役，仅 cpx normalize 手动生成）
```

**判定标准**（两侧通用）：如果改动让 native（非 proxy）的 `RawInteraction` /
`NormalizedInteraction` / `TurnRow` 的字段值发生变化（哪怕是 `?? null`），
就违反了 OCP。native 路径必须**逐字节不变**——靠架构隔离保证，不靠约定+测试。
一个问题是"框架怎么行为的解释" → insight adapter；是"导入视图怎么摆" → proxy normalize。

## Constraints & Gotchas

- **lake 镜像的 git 命令必须走 `runGit`**（mirror.ts）：其 per-command 配置中和 lfs filter（`filter.lfs.process= / smudge=cat / clean=cat / required=false`）+ `push --no-verify`。数据仓 `.gitattributes` 历史上带 `*.gz filter=lfs`，装 git-lfs 的客户机会在 checkout（孤儿指针 smudge 403）与 add（clean 指针化）两条路上炸；绕过 runGit 直拼 git 命令会重新暴露（IT：`tests/lake-lfs-immunity.test.ts`）
- **framework 值域（方案一：同 sid 双会话）**：proxy 捕获行 = agent 框架 + `-proxy` 后缀（`claude-code-proxy` / `opencode-proxy` / `codex-proxy` / `cannbot-proxy`），与同 sid 原生会话共存两行。**判断一律走谓词，禁止对 framework 裸等值**：格式判断用 `isClaudeFormatSession`（放行 `-proxy` 变体）、agent 归属用 `agentFrameworkOf`（剥后缀）、proxy 与否用 `isProxyVersion(version)`；按 taskId 解析会话的入口必须能指定 `framework`（同 sid 可能两行）：界面上用带 framework 的 solo run id（资产列表每行的链接、compare 的 `sessions` 参数都是这种写法），CLI `ctxi session` / `export` / `export-md` / `analyze` 用 `--framework`；评分、导出等端点的 `?framework=` 只作为旧写法的次级输入（runId 里写明的优先，`effectiveSoloFramework`）
- **lake 仓布局（同 sid 双记录）**：不变量是「sid × 记录类 全仓唯一」——wire 捕获占裸 `<sid>/`，原生 claude 会话占 `<sid>.native/`（目录内文件用真实 sid 命名）。目录名推导/还原一律走 `sessionFolderOf` / `parseSessionFolder`（mirror.ts），不要手拼 `.native` 后缀；按 sid 定位仓内会话的代码必须带记录类维度（`locateSessionLocations` / `materializeSession` / `uploadFolder` 的 recording 参数，缺省 capture 兼容存量）
- **双名发布（cannbot 品牌变体）**：`node scripts/pack-cannbot.mjs` 产出 `cannbot-insight` 同内容变体 tgz（staging 精确字面量替换 + 每规则 minHits 哨兵，源码仓零改动）。新增/改动品牌字面量（显示名 `Context-Insight`、CLI 别名 `ctxi`、bin 文件名、数据目录 `~/.context-insight`、env 前缀 `CONTEXT_*`、导出前缀 `context_session_`、lake 机器提交身份）时必须同步 `scripts/pack-cannbot.mjs` 规则表与 `tests/pipeline/cannbot-pack.test.ts` 泄漏哨兵；格式契约（`BRAND_SOURCE_TYPE` / `x_lake` 信封键 / `LAKE_*` env 名 / framework 值）**不得品牌化**——两品牌数据互通靠它们
- **ESM strict** (`"type": "module"` in package.json) — no `require()`, use `import`
- **Ink v7 has no lastFrame/frames/output** on native `render()` — use `ink-testing-library` for tests only
- **No third-party Ink components** — ink-table/ink-select/ink-spinner incompatible with Ink v7; self-implement all components
- **CJK width**: Chinese chars = 2 columns; use `string-width` for all text measurement in CLI
- **Zero Prisma schema changes** for feature work — computed data built at API/render time, not persisted
- **Turn model has no `cost` field** — set `cost: 0` in API mapping, strip from `TurnRow` before Prisma write
- **`createdAt_ts` is nullable DateTime** — fallback to `createdAt` with `.toISOString()`
- **Hydration error**: inner expand buttons must be `<span role="button">` not `<button>` to avoid nesting
- **`response_format: { type: "json_object" }`** required for AI analysis — no fallback
- **AI input optimization**: Only root assistant/user/system turns, 30K chars budget, summaries 80 chars max
- **Git hosted on gitcode.com** — never use `gh` CLI
- **服务端要在整个进程里共用的状态放 `src/lib/shared-state.ts`**: 生产模式下 Next 给每个路由分别打包一份服务端代码，同一个模块在一个进程里有多份，模块顶部的变量各不相通；按「会话行 updatedAt」缓存的计算结果（`session-error-count.ts` 失败数、`session-activity.ts` 列表活跃时间、`run-asset.ts` 的 run 成员统计、`session-score.ts` 规则分）都经 `sharedState` 存放，启动时 `src/instrumentation.ts` 的预热才算一份、所有路由都能用。`src/lib/db.ts` 的连接同样整个进程只有一个，这些缓存按连接实例分开（测试里每个库各自一个）。给「要读会话全部轮次 / 工具调用」的新计算加缓存时照这个做：有效期看会话行 `updatedAt`（导入、刷新的最后一步都会更新它），测试里替身数据库的用例要在 `beforeEach` 里清缓存（见 `tests/ut/run-routes.test.ts`）
- **构建缓存的新旧判断只有一个出处**: `scripts/build-stale-check.sh`（`start.sh` 与 `tests/e2e/boot/boot-server.sh` 共用）——只比较构建输入（`src`、`public`、`package.json`、`next.config.ts`、`tsconfig.json`、`prisma/schema.prisma`、`prisma/migrations`）；`prisma/` 下的运行数据库不是构建输入，写库不让缓存失效
- **lake 的 git 子进程环境变量只有一个出处**: `src/lib/lake/git-env.ts` 的 `lakeGitEnv`——同步与异步的全部 git 调用都从这里取 env（`GIT_CONFIG_GLOBAL` 缺省指向空文件、`GIT_TERMINAL_PROMPT=0`），不要在调用点直接展开 `process.env`。数据湖备注与提交说明写入前经 `governance.ts` 的 `governFreeText` 清洗密钥（结果带 `redacted` 标记）；上传与 bundle 上传成功后调用 `invalidateObservationCaches()`；提交说明的临时文件无论成败都删除，提交失败时错误里带 git 的报错（`mirror.ts` 的 `describeGitFailure` 脱敏）
- **导入路径的 `~` 展开只有一个出处**: `src/lib/ingest/import-paths.ts` 的 `resolveImportPath`——导入向导的两个路由和目录浏览都走它；相对路径按服务进程工作目录转成绝对路径落库
- **7za 的路径只有一个出处**: `src/lib/seven-zip-bin.ts`（`sevenZipBin()`）——应用（`compression.ts`）与测试一律经它取，禁止直接读 7zip-bin 的路径去 spawn（源码级锁 `tests/ut/seven-zip-bin.test.ts`）。原因：7zip-bin 发布包里的 7za 是 0644（上游打包就没带执行位，与镜像无关），全新 `npm install` 后直接 spawn 必 EACCES——`status = null`、`stderr` 为空，原因只在 `error` 里；本机 node_modules 早已被应用顺手 chmod 成 755，绕过出处的测试在本机绿、在全新安装的 CI 上必红。Release Dry Run 直接 `npm run e2e`（不经 pretest），任何靠环境残留才通过的测试在那里都会现形
- **Release Dry Run 会把版本改写成 beta 长号**: `scripts/release/prepare-beta-version.mjs` 在 CI 里把 `src/lib/version.ts` 改写成 `X.Y.Z-beta.<日期>.<运行号>.<尝试号>` 再 build（今后 npm 上的 beta 都是这个形态）——本机是短版本号，凡与版本号宽度有关的版面（页头品牌区）本机绿不代表 CI 绿；要复现就把 `VERSION` 临时改成长号跑 e2e。`export const VERSION = "..."` 这一行是流水线的正则改写锚点，写法不能动；展示走 `VERSION_DISPLAY` / `VERSION_DISPLAY_COMPACT`，版面受限处不要直接拼 `VERSION`
- **Path alias**: Always `@/lib/...` / `@/components/...`, never relative `../../`

## Testing

- **Test DB isolation**: 测试库按 worker 分片——pretest 重建 `prisma/test.db` 黄金模板，`tests/setup.ts` 为每个测试进程复制出独立 `prisma/test-w<id>.db`（vitest isolate 默认下 ≈ 每测试文件一库；显式 `DATABASE_URL` 可越过）；禁止任何测试直连真实 `prisma/dev.db`（常驻 server 的生产库）；回归锁 `tests/ut/test-db-isolation.test.ts` + `tests/ut/worker-db.test.ts`
- **Integration over unit**: 写测试用例时，不要简单的函数级别用例，需要从页面或 API 层面进行验证
- **Data-driven**: 通过 JSON 或 DB 原始数据驱动测试，数据准备在 `tests/data/` 目录下
- **Pipeline coverage**: 测试应覆盖完整数据流（如 JSONL → adapter → turn-split → SkillEvent → aggregates）
- **功能修复必须写 IT 测试**: 每个 bug 修复或功能改进必须配套集成测试，验证修复后的完整数据流表现

## Commit Workflow

每次提交代码前必须完成以下步骤（顺序执行）：

1. **同步远端**: `git pull` — 远端可能有更新
2. **解决冲突**: 如有冲突，手动解决后继续
3. **运行测试**: `npm run test` — 全部通过才能继续
4. **更新文档**: README.md / README-zh.md（如有功能变更）
5. **版本号（owner 统一管理）**: 版本号由仓库 owner 统一管理——其他协作者（含 AI agent）一律不改动版本号、不在 CHANGELOG 预定版号；提交与 MR 保持当前版本号原样。升版时机与数值由 owner 在合并时自行拍板（改法参考：insight 为 `src/lib/version.ts` 与 `package.json` version 同步改、单轨同值；cpx 为 `src/version.ts` 与 `package.json` 同步改；CHANGELOG 的 Unreleased 段落随升版一并定版号）
6. **提交推送**: `git commit -m "[type] v0.xx: 描述"` → `[feat]` `[fix]` `[test]` `[docs]` `[chore]`

## Code Conventions

- **License header**: Every newly added source file (`*.ts`/`*.tsx`/`*.js`/`*.mjs`/`*.py`/`*.sh`) must start with the CANN copyright header. Use `//` for TS/JS, `#` for Python/shell. Verbatim text (adapt comment prefix):
  ```
  Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
  This program is free software: you can redistribute it and/or modify it under the terms of
  CANN Open Software License Agreement Version 2.0 (the "License").
  Please refer to the License for details. You may not use this file except in compliance with the License.
  THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
  INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
  See LICENSE in the root of the software repository for the full text of the License.
  ```
  See `start.sh` or any `src/app/api/**/route.ts` for the canonical copy. This is the one exception to "no comments".
- **Comments**: Don't write them unless asked
- **Doc files**: Don't create `.md` / README unless explicitly requested
- **README sync**: When features change, update both `README.md` and `README-zh.md` feature lists and tab descriptions
- **Version bumps**: owner-managed — version numbers are set exclusively by the repo owner; collaborators (including AI agents) never bump, downgrade, or reserve version numbers, and never pin a target version in CHANGELOG — commits/MRs keep current versions untouched; the owner decides bump timing and values at merge time (reference: insight = `src/lib/version.ts` + `package.json` in sync, single-track; cpx = `src/version.ts` + `package.json` in sync; CHANGELOG Unreleased section gets its version header from the owner's bump)
- **CHANGELOG 简洁**: 条目一两句说清「什么变了、用户可感知什么」——不写实现细节（函数名/内部机制/IT 清单，那些放 PR 描述）；只有功能性变化才写，小加固/杂项不单开条目
- **Badge variants**: default, secondary, destructive, outline, blue, green, orange, purple, gray, red, yellow, slate
- **UI primitives**: All from `@base-ui/react` (not radix-ui) via shadcn v4 + Tailwind v4
- **Charts**: Pure SVG, no chart libraries — match TraceView DAG style
- **Dialogs**: Use `src/components/ui/dialog.tsx` (built on @base-ui/react), never browser `confirm()`
- **Notices**: `src/components/NoticeHud` — 两种形态按「要不要用户确认」二分：瞬态（success / 缺省 warning）= 顶部横幅，自动退场；需确认（error 恒是；带必须读到的明细的警示标 `ack`）= 居中 Alert，只有「知道了」能关。变长的结果内容（报错原文 / 清单）走确认卡的 `detail`（块内滚动、可复制），不进弹窗、面板——表单面版面固定，不靠自身出滚动条收纳结果明细
- **Search history**: sessionStorage only, never persisted
