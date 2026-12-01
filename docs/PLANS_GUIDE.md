# 执行计划指南

任务跨会话、多人接力，或涉及队列结构、Webhook 协议等需要分阶段验证的改动时，先写执行计划。

1. 从[模板](exec-plans/templates/execution-plan.md)复制一份到 `docs/exec-plans/active/`，首次使用时创建目录。用任务名命名，例如 `webhook-signature-migration.md`。
2. 把目标写成可检查的结果，为每个里程碑列出验证方法。例如，修改 Webhook 验签时，分别检查有效签名和错误签名的响应。
3. 每完成一个阶段，更新进度、验证结果和下一步。改变方案时，在决策记录中写明日期、理由和影响。
4. 完成验收后，将计划原名移至 `docs/exec-plans/completed/`。将决定延后的问题写入[技术债清单](exec-plans/tech-debt-tracker.md)，注明原因与后续动作。
