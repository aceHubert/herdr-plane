⏸️ 任务需人工介入｜{{work.ident}}
**{{work.title}}**
{{#hasAssignee}}
负责人：{{work.assignee}}
{{/hasAssignee}}
状态：{{blocked.reason}}
终端：`{{terminal.id}}`（{{terminal.name}}）
工单：[{{work.ident}}]({{work.url}})
{{#hasMr}}
MR：[!{{mr.iid}}]({{mr.url}})
{{/hasMr}}
接入：`hc attach {{terminal.id}}`，查看：`hc read {{terminal.id}}`
