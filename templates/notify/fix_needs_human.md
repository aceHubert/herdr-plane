🆘 MR 返修需人工｜{{repo}} !{{mr.iid}}
**{{work.title}}**
{{#hasAssignee}}
负责人：{{work.assignee}}
{{/hasAssignee}}
阶段：{{stage}}
❌ 返修未完成：{{failReason}}
{{#hasFailDetail}}
现场信息：
{{failDetail}}
{{/hasFailDetail}}
{{#hasReviewIssues}}
问题摘要：
{{review.issues}}
{{/hasReviewIssues}}
MR：[!{{mr.iid}}]({{mr.url}})
现场已保留，排查：`herdr-ctl reports {{binding.id}}`
