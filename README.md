# 提示词精修（Prompt Refiner）

DSH Web GUI 的输入区小插件：一键把当前输入草稿交给大模型，**保持原意与事实边界**，把口语化、含混的草稿重构为目标明确、可执行且可验收的提示词；再点一次「撤回」即可恢复原文。

精修只处理**可编辑文字**；文件/文件夹引用 chip 会以匿名占位符发送给模型，再通过 `setDraft({ text, references })` 恢复原引用身份；已附带的独立附件不会被发送、也不会被修改。

## 工作原理（机制）

1. 客户端按钮组件挂在 `conversation.input.right`（会话输入区右侧 Slot），通过公开的 `useInput` 读取 `{ phase, draft, attachmentIds, draftRev, occurrences, claim }`，通过公开的 `inputActions.captureInsertion()` / `inputActions.insertText(text, span)` 读写草稿。
2. 点「精修」时先做**资格判定**（文字非空、无引用芯片、无运行中 claim；附件允许），捕获 `draftRev`，`fetch('/prompt-refiner/refine')` 把草稿发给 Host。
3. Host 用 `ctx.llm.prepareCall(...)` + `call.stream(...)` 调用大模型（默认走 `auto / deepseek-v4.1-flash`，effort 为 `low`），只接受 `finish.reason.kind === 'stop'` 的完整结果；随后做**保护令牌回环校验**（代码块、行内代码、URL、数字必须在改写结果中原样保留），否则拒绝并保留原文。
4. 结果回到前端后，再次校验 `captureInsertion().draftRev` 未变、仍为纯文本，才用 `insertText(refined, {start:0, end:before.length, draftRev})` 整体替换——这是编辑器内部一个可撤销编辑边界。
5. 「撤回」用同一公开接口把原文写回。

**关键设计**：UI→Host 走静默 HTTP 路由而非 `commands.execute`，因为命令会在会话里落持久 `command/run`+`command/done` 流程节点，违背「保持主聊天记录不变」该路由为同源请求（GUI 与本插件同源），不产生任何聊天事件。

**一份操作、两个调用方**：核心业务逻辑集中在导出的 `refineText(services, config, text, signal)` 里。UI 经静默 HTTP 路由调用它；同时注册一个 agent 工具 `prompt_refine(text)`，调用同一个 `refineText`。该工具**仅响应显式调用、只返回精修文本，从不写入或发送客户端草稿**（草稿写入只由 UI 按钮、经公开 `insertText` 完成，且需通过同一个资格校验）。工具通过注入的 `tools.register` 与公开的原始 `ToolDefinition` / JSON Schema 契约注册，无需从工作区解析 Host 包。可通过 `GET /prompt-refiner/status` 查看 `{ tool, toolError }`。

## 调用的大模型

- 默认：`auto / deepseek-v4.1-flash`，`reasoningEffort: low`。精修调用独立于当前聊天的模型与 effort——`low` 会显式传给供应商，绝不省略 effort（省略曾导致网关挂起卡死）。
- 启动时会向当前 provider 拉取模型目录做**自愈**：自愈只会替换为 `VERIFIED_ROUTES` 白名单（`auto/deepseek-v4.1-flash`、`auto/deepseek-v4.1-flash-free`）中经实测可用、且出现在目录里的路由；目录里没有白名单路由时**保持原配置**。绝不会替换成已证实会悬挂的 `group/deepseek-v4.1-flash`。
- 调用仍报「未知模型」时，按**已验证回退候选**再试**一次**；若改写结果丢失了必须保留的内容（保护令牌），会带缺失清单**单次纠正重试**一次。整体模型调用**最多 2 次**（未知模型切换与丢失纠正共享该预算），从不因超时/截断重试。
- 覆盖：在 profile 中为本插件配置 `provider` + `model`（可选 `reasoningEffort`）。
- **配置必须成对**：只配 `provider` 或只配 `model` 会**明确报错**（不会静默回退到默认模型）。

## 超时与故障行为

- Host 侧 `timeoutMs` 默认 45000ms（限制 8000–120000ms）：超过即中止调用并返回稳定错误码 `timeout`，清理进行中的请求，不泄漏资源。超时/截断/不完整结果**不会**触发模型重试。
- 客户端有独立**看门狗**（默认 `timeoutMs + 5000`，即 50000ms）：fetch 超过该上限自动 abort 并把界面复位（`busy=false`、`errorCode='timeout'`，提示「精修超时，原文已保留」）；任何取消、错误、卸载路径都会复位 `busy`，不会停留在「精修中…」。
- 看门狗只处理超时；用户主动取消仍返回 `aborted`（「已取消精修」）。
- **受保护内容丢失的单次纠正**：改写结果丢了代码块/行内代码/URL/数字等保护令牌时，会用「以下内容必须逐字原样保留、不得改写或删除」的缺失清单再请求模型一次（同一路由/同一 maxTokens）；仍失败则原样返回 `lost-tokens`。`too-long` / `reference-chip` / `empty` / `not-string` 一律不重试。

## 原文直送 + 校验（不使用占位符掩码）

- 真实网关证据：对含 URL/路径/哈希/版本的长稿，占位符掩码适得其反——模型常把所有 `⟦KEEP_n⟧` 整段丢弃或改写（直测 `COUNTS=0,0,0,0,0`），最终 `lost-tokens`；同一长稿**不做掩码**、直接在 system 要求「技术名称、路径、参数、URL、代码、数字逐字原样保留」时，连续直测 URL/PATH/VER/哈希/Unix 路径全部保留。故移除掩码路径，改为**原文直送**。
- 发送前不再调用 `protectTokens`、不生成 `⟦KEEP_n⟧`；`<<<DRAFT>>>` 直接内嵌**原始 text**。system 保留既有约束「技术名称、模型标识、路径、参数、URL/链接、全部代码围栏、行内代码、数字原样保留，不扩写缩写、不替换大小写、不重新格式化代码」。
- 模型输出后直接用既有 `validateRefinedOutput(originalText, modelOutput)` 判定（保护令牌=代码块/行内代码/URL/数字的逐字保留）；丢失则走单次纠正重试（见上），仍失败返回 `lost-tokens`。总模型调用 ≤2。
- `protectTokens` / `restoreTokens` / `cleanupPlaceholderMeta` 仍作为纯函数**导出保留（向后兼容）**，但 prompt 与 refineText 路径已不再使用。

## 通用技能 / 插件触发读取与保护

- 精修前会读取当前环境可发现的 skill 与 model-facing tool：
  - **skill**：按公开 `skill-filesystem` 规则扫描项目的 `.dsh/skills`、`.agents/skills`、`DSH_HOME/skills`、`AGENTS_HOME/skills`、`DSH_BUNDLED_SKILL_DIR` 和 `DSH_SKILL_DIRS`；支持目录内 `SKILL.md` 与根级 `.md`，也跟随符号链接目录。若 Host 提供 `ctx.skills.list()`，再合并其 skill 概要。
  - **插件 / 工具**：通过公开 `ctx.tools.schemas()` 读取当前模型可见工具的名称、描述和 schema；工具名作为稳定触发词，描述中明确加引号/反引号的自然语言短语（例如 `"生成 PPT"`）作为可选触发短语。
- 只保护**本次草稿里实际出现**的触发词，不给模型发送整个技能库或工具清单。skill 只识别空白/行首边界后的 `/kebab-name`；工具名按标识符边界识别；自然语言短语按精确子串识别。
- 在系统提示词最前方加入“触发标记保护（最高优先级）”，要求逐字保留，不得翻译、解释、改写、拆分、移动或删除；如果模型丢失触发词，`validateRefinedOutput` 返回 `lost-triggers`，按既有单次纠正重试处理，仍失败则保留原文。
- 读取是**公开可移植**的：不硬编码本机用户名或安装路径；路径来自 `cwd`、`DSH_HOME`、`AGENTS_HOME`、`DSH_BUNDLED_SKILL_DIR`、`DSH_SKILL_DIRS`。读取失败只跳过该来源，不影响精修。
- `GET /prompt-refiner/status` 的 `triggerCatalog` 字段显示当前缓存条目数（entries/skills/tools/cachedAt）；缓存约 15 秒刷新。

## 可选配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `provider` | `magpie` | 覆盖供应商名；须与 `model` 同时配置 |
| `model` | `auto/deepseek-v4.1-flash` | 覆盖模型名；须与 `provider` 同时配置 |
| `reasoningEffort` | `low` | 覆盖推理强度；显式传值，绝不省略（不支持 `default`） |
| `timeoutMs` | 45000 | 单次精修超时（毫秒），限制在 8000–120000；客户端看门狗自动取该值 +5000 |
| `maxTokens` | 8192 | 模型输出上限 |
| `maxOutputChars` | 30000 | 精修结果最大字符数 |

## 安装与部署

- 安装目标为本地目录，bundle 名为 `@local/prompt-refiner`，版本为 `0.1.0`，插件行 id 为 `prompt-refiner`。
- 插件管理器返回 `application: applied`、`warnings: []`；修改后再次启用同一 bundle，即会重新核对状态接口已运行修复后的代码。
- 本地目录采用链接安装，请保留源码目录；源码修改后需通过插件管理器应用并验证运行时。
- 输入框右侧提供「精修 / 撤回」，处理中提供「取消精修」。若界面尚未显示按钮，刷新当前 GUI 后检查。

## 使用限制（明确声明）

- **处理可编辑文字与文件/文件夹引用 chip**：引用 chip 会按匿名占位符往返并恢复原引用身份；`>` 引用块、HTML/对比符等结构化内容仍会被判定不合格而拒绝；独立附件允许但不参与精修。
- 精修不会自动发送聊天消息，不写入会话记录，不修改你的附件。
- 单层撤回：撤回恢复的是本次精修前的原文；若期间你继续编辑，撤回会因 `draftRev` 变化而放弃，避免覆盖你的新输入。

## 精修质量验收

三层验证均通过：

1. 单元/回归测试（`node --test`，全部通过），覆盖资格判定、保护令牌校验（URL/代码/数字丢失判 `lost-tokens`）、原文直送（user 消息含原始 URL/路径/版本字面量、system 含原样保留要求、长稿直送后字面量保留则 ok）、取消/看门狗超时/网络错误/卸载竞态、工具注册与模型目录自愈（自愈只走已验证白名单，绝不回退到会悬挂的 `group/*` 路由）。
2. 真实模型调用：短邮件、故障排查、接口性能等草稿均被重构为可执行提示词，且保留事实与不确定性边界。
3. 部署后 `POST /prompt-refiner/refine` 与 `GET /prompt-refiner/status` 均返回预期结果。

## 卸载

通过插件管理器 `set_bundle`（`enabled: false`）或 `remove_bundle` 停用/移除，再删除源码目录即可。
