# 通用 skill / 插件触发读取与保护

本插件在精修前读取当前 DSH 环境能发现的 **skill** 与 **model-facing tool**，只保护草稿里实际出现的触发标记，避免精修把 `/skill-name`、工具名或自然语言触发短语改掉，导致原本可触发的技能或插件失效。

## 发现来源

### Skill

按公开的 `skill-filesystem` 规则扫描：

- 项目级：`<cwd>/.dsh/skills`、`<cwd>/.agents/skills`
- 用户级：`<DSH_HOME>/skills`、`<AGENTS_HOME>/skills`
- 用户 home 兜底：`<home>/.dsh/skills`、`<home>/.agents/skills`
- 内置：`<DSH_BUNDLED_SKILL_DIR>`
- 额外目录：`DSH_SKILL_DIRS`

每个目录只读一层：

- `<root>/<skill>/SKILL.md`
- `<root>/*.md`

目录和根级 `.md` 都支持符号链接；读取失败只跳过该来源。

Skill frontmatter 使用 `name`、`description`，可选 `whenToUse`、`user-invocable`、`disable-model-invocation`。只有合法 kebab-case 名称才生成触发词 `/<name>`。

### 插件 / 工具

通过 Host 的公开 `ctx.tools.schemas()` 读取当前模型可见的 `ToolSchema`：

```ts
type ToolSchema = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  deferLoading?: true;
};
```

工具名作为稳定触发词；工具描述中双引号、中文引号或反引号括起的 2–80 字符、含空白或 CJK 的短语，会作为自然语言触发短语候选。

## 选择规则

只选择草稿里实际出现的触发标记：

- skill：`(^|\s)/kebab-name(?=\s|$)`，即行首或空白后的 `/name`，后面必须是空白或文末。
- tool：按标识符边界匹配，避免把普通单词误当工具名。
- 自然语言短语：精确子串匹配；只从显式引号短语中提取，普通词不保护。

不会把整个技能库或工具目录发送给模型；只把当前草稿中命中的少量字面量写入系统提示词的“触发标记保护（最高优先级）”段落。

## 验收与失败行为

精修结果回来后：

1. 普通保护令牌校验（代码、URL、数字、路径等）。
2. `validateTriggerPreservation(original, refined, triggers)`：按原始触发词的匹配边界计数，任一字面量丢失即返回 `lost-triggers`。
3. 与 `lost-tokens` 共用一次纠正重试；仍丢失则放弃改写，保留原文。

## 可移植性

- 不硬编码本机用户名、盘符或安装路径。
- 路径来自 `cwd`、`DSH_HOME`、`AGENTS_HOME`、`DSH_BUNDLED_SKILL_DIR`、`DSH_SKILL_DIRS`。
- Host 不提供 skills/tools service 时，对应来源会安全跳过，不影响精修。

## 状态接口

`GET /prompt-refiner/status` 返回：

```json
{
  "triggerCatalog": {
    "entries": 82,
    "skills": 11,
    "tools": 71,
    "cachedAt": 1795433847292
  }
}
```

缓存约 15 秒；读取失败不会阻塞精修。
