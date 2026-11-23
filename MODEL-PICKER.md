# 模型选择按钮

插件详情页（Plugins → `@local/prompt-refiner`）右侧操作区新增「模型：…」按钮，用于选择精修调用使用的 provider / model。其他页面和其他插件不受影响。

## 位置

- 客户端注册 slot：`plugins.detail.actions`（`packages/client/ui-plugin-manager` 的 `PluginDetailProps` slot）。
- 仅当 `subject.kind === 'bundle' && subject.pkg.name === '@local/prompt-refiner'` 时渲染，因此只在 prompt-refiner 插件详情页显示。
- 点击按钮展开面板：供应商下拉、模型下拉、应用/取消。

## 后端接口

- `GET /prompt-refiner/models`：返回 `{ ok, current, providers: [{ id, name, models: [{ id, name }] }] }`。
- `POST /prompt-refiner/model`：请求 `{ provider, model }`；校验后立即用于后续精修，并尝试通过 `configEditor` 写入 profile 的 prompt-refiner 配置。响应 `{ ok, persisted, current, persistError? }`。

## 读取和使用

精修请求仍走 `POST /prompt-refiner/refine`；Host 的 `refineText` 从插件当前 `config` 读取 `provider`、`model`、`reasoningEffort`。按钮保存后，`GET /prompt-refiner/status` 的 `model` 会反映新的选择；`persisted=true` 表示写入了 profile 配置，重启后仍保留；`persisted=false` 表示仅在当前进程生效。

## 涉及文件

- `index.js`：新增 `MODELS_PATH`、`MODEL_PATH`、模型目录缓存和两个 HTTP 路由。
- `client.js`：新增 `ModelPicker` / `ModelPickerBoundary`，并注册 `plugins.detail.actions`。
- 本文件仅作说明，不参与运行时。
