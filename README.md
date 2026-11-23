# Prompt Refiner for DeepSeek Harness

一个 DeepSeek Harness（DSH）Web GUI 插件：在输入框旁边增加「精修 / 撤回」，把当前草稿交给大模型重构为更明确、可执行的提示词，并保留原有事实、代码、URL、数字、文件引用和触发词。

## 功能

- **精修草稿**：保留原意、事实边界、技术标识，改善结构和可执行性；不会自动发送聊天消息。
- **单层撤回**：精修后可以撤回原文；期间如果继续编辑，撤回会因为 `draftRev` 变化而放弃，避免覆盖新输入。
- **文件 / 文件夹引用 chip**：以匿名占位符发送给模型，结果回来后通过 `setDraft({ text, references })` 恢复原引用身份；独立附件不会发送或修改。
- **通用 skill / 插件触发保护**：自动读取本机 DSH 可发现的 skill 和 model-facing tool，保护草稿中实际出现的 `/skill-name`、工具名以及带引号的自然语言触发短语，避免精修后无法触发。
- **插件详情页模型选择**：在 Plugins → `@local/prompt-refiner` 详情页右上角增加「模型：…」按钮，可选择 provider 和 model，并持久化到 profile 配置。
- **可观测状态接口**：`GET /prompt-refiner/status` 返回插件、工具、当前模型和 trigger catalog 状态。

## 目录结构

```text
client.js                浏览器端：输入框按钮、引用 chip 处理、模型选择器
index.js                 DSH Host 端：HTTP 路由、模型调用、工具注册
src/refine-core.mjs      提示词构造、保护令牌、校验、配置、工具函数
src/trigger-catalog.mjs  skill / tool 触发词发现与保护
locale/                  中英文显示文案
test/                    node:test 回归测试
cordis.patch.yml         DSH bundle 插入配置
MODEL-PICKER.md          模型选择按钮的接口与行为说明
TRIGGER-CATALOG.md       skill / 插件触发读取的机制说明
```

## 安装到 DSH

这是一个**本地目录 bundle**，bundle id 为 `@local/prompt-refiner`，插件行 id 为 `prompt-refiner`。

1. 把本目录放到一个稳定路径，例如 `D:\plugins\prompt-refiner`。
2. 在 DSH profile 的 `package.json` 中把它加入依赖和 bundles，例如：

```json
{
  "dependencies": {
    "@local/prompt-refiner": "link:D:/plugins/prompt-refiner"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@local/prompt-refiner"
      ]
    }
  }
}
```

3. 按 DSH 的插件管理流程应用 / 重启对应实例；如果界面没有显示按钮，刷新 GUI。
4. 验证：

```bash
curl http://127.0.0.1:<DSH_PORT>/prompt-refiner/status
```

## 配置

在 profile 的 prompt-refiner 配置项中可设置：

```yaml
- id: prompt-refiner
  name: "@local/prompt-refiner"
  config:
    provider: magpie
    model: auto/deepseek-v4.1-flash
    reasoningEffort: low
```

默认值：`provider=magpie`、`model=auto/deepseek-v4.1-flash`、`reasoningEffort=low`。`provider` 和 `model` 需要成对配置；只配其中一个会明确报错，不会静默回退。

## HTTP 接口

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/prompt-refiner/refine` | 精修草稿，请求 `{ "text": "..." }` |
| `GET` | `/prompt-refiner/status` | 查看插件、工具、当前模型、trigger catalog 状态 |
| `GET` | `/prompt-refiner/models` | 读取当前 provider / model 目录和当前选择 |
| `POST` | `/prompt-refiner/model` | 保存 `{ "provider": "...", "model": "..." }` |

模型目录接口和保存接口只用于插件详情页的模型选择器；精修核心仍然是 `/prompt-refiner/refine`。

## 通用触发保护

精修前会读取当前环境可发现的 skill 与 model-facing tool：

- skill：扫描项目的 `.dsh/skills`、`.agents/skills`、`DSH_HOME/skills`、`AGENTS_HOME/skills`、`DSH_BUNDLED_SKILL_DIR` 和 `DSH_SKILL_DIRS`；支持目录内 `SKILL.md`、根级 `.md`，并跟随符号链接目录；如果 Host 提供 `ctx.skills.list()`，再合并其 skill 概要。
- 插件 / 工具：通过公开 `ctx.tools.schemas()` 读取当前模型可见工具的名称、描述和 schema；工具名作为稳定触发词，描述中的引号 / 反引号自然语言短语作为可选触发短语。
- 只保护本次草稿实际出现的触发词，不给模型发送整个技能库或工具清单。
- 系统提示词最前方设置“触发标记保护（最高优先级）”：逐字保留，不翻译、不解释、不改写、不拆分、不移动、不删除。`validateRefinedOutput` 对丢失触发词返回 `lost-triggers`，走一次纠正重试；仍失败则放弃改写并保留原文。

详见 `TRIGGER-CATALOG.md`。

## 使用限制

- 只处理可编辑文字与文件 / 文件夹引用 chip；`>` 引用块、HTML 对比符等结构化内容会被判定不合格而拒绝。
- 精修不会自动发送聊天消息、不写入会话记录、不修改附件。
- 单层撤回，不提供多级历史。
- 触发读取失败时只跳过该来源，不影响精修本身。

## 开发与测试

```bash
npm test
npm run check
```

测试覆盖：资格判定、引用 chip 精修与撤回、保护令牌、触发词保护、模型调用协议、超时 / 取消 / 监听器竞态、工具注册和 manifest。

## 许可证

MIT，详见 `LICENSE`。
