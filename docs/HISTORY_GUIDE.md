# 变更历史指南

任务完成后，从[历史模板](histories/template.md)创建 `docs/histories/YYYY-MM/YYYYMMDD-HHmm-task-slug.md`。例如 `docs/histories/2026-11/20261130-0930-fix-queue-retry.md`。同一任务跨轮次推进时，更新原记录。适用范围见[贡献指南](../AGENTS.md#execution-plans--histories)。

- 用 `git config user.name` 和 `git config user.email` 读取作者，组合成 `姓名 <邮箱>`。用 `git branch --show-current` 读取分支。
- 概括用户诉求、实际改动和设计理由。文件使用仓库相对路径。引用日志或工单前，移除令牌和私有环境细节。
- 以任务开始前的提交为基准，分别取总计与逐文件统计。将下列命令中的 `BASE` 替换为实际基准提交。

```bash
git diff --shortstat BASE..HEAD
git diff --numstat BASE..HEAD
```

只统计本任务的改动，排除历史记录本身和已有的无关修改。尚未提交时，以任务开始时的文件内容为基准；新文件可用 `git diff --no-index --numstat /dev/null 文件路径` 统计。二进制文件的增删行数填 `bin`。
