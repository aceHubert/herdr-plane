🤖 独立合并审核需人工｜{{work.ident}}
**{{work.title}}**
{{#hasAssignee}}
负责人：{{work.assignee}}
{{/hasAssignee}}
原因：{{autoReview.reason}}
独立审核轮次：R{{autoReview.round}}（{{autoReview.status}}）
{{#hasMr}}
MR：[!{{mr.iid}}]({{mr.url}})
{{/hasMr}}
排查：`herdr-ctl reports {{binding.id}}`
