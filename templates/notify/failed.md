❌ 任务失败｜{{work.ident}}
**{{work.title}}**
{{#hasAssignee}}
负责人：{{work.assignee}}
{{/hasAssignee}}
阶段：{{stage}}　状态：{{status}}
原因：{{failReason}}
{{#hasFailDetail}}
现场信息：
{{failDetail}}
{{/hasFailDetail}}
工单：[{{work.ident}}]({{work.url}})
排查：`herdr-ctl log {{binding.id}}`，重跑：`herdr-ctl retry {{binding.id}}`
