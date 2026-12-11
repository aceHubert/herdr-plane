❌ 任务失败｜{{work.ident}}
**{{work.title}}**
{{#hasAssignee}}
负责人：{{work.assignee}}
{{/hasAssignee}}
状态：{{status}}　原因：{{failReason}}
工单：[{{work.ident}}]({{work.url}})
排查：`herdr-ctl log {{binding.id}}`，重跑：`herdr-ctl retry {{binding.id}}`
