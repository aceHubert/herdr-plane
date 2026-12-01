## 2026-11-30 15:35 · 补充 Flutter 开发与验收规则

### 执行信息

- 执行工具为 Codex，模型为 GPT-6，运行环境为 macOS 和 Bun。
- Git 作者为 `hubert <hubert@lejian.com>`，分支为 `main`。

### 用户诉求

> 补上 App 开发 Agent 中缺失的 Flutter 验证规则。

### 变更摘要

- 在 `templates/app-worker.md` 补充 Flutter 模块确认、仓库指定 SDK 与依赖、Dart 静态检查、单元及 Widget 测试、设备集成测试和回收要求。
- Flutter 仓库即使由派发器标为 iOS 或 Android，也能按受影响模块的 `pubspec.yaml` 识别 Flutter 层并验证。涉及平台代码时继续使用对应平台的规则。
- `bun run check` 和 `git diff --check` 已通过。Flutter 命令已核对官方文档，未在实际 Flutter 项目执行测试或安装模板。[Flutter CLI](https://docs.flutter.dev/reference/flutter-cli) · [集成测试](https://docs.flutter.dev/testing/integration-tests)

### 设计考虑

将 Flutter 作为 App 模板中独立的一节，使同一任务能按改动范围组合 Flutter 层和原生平台验证。具体构建环境继续以仓库约定为准。

### 变更统计

本次修改 1 个文件，新增 10 行，删除 2 行。以任务开始前的工作区为基准，排除已有改动和本记录。

| 文件 | 新增 | 删除 |
| --- | --- | --- |
| `templates/app-worker.md` | 10 | 2 |
