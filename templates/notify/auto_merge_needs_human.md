🤖 独立合并审核需人工｜{{work.ident}}
**{{work.title}}**
{{#hasAssignee}}
负责人：{{work.assignee}}
{{/hasAssignee}}
阶段：{{stage}}　轮次：R{{autoReview.round}}（{{autoReview.status}}）
⚠️ 原因：{{autoReview.reason}}
{{#hasAutoReviewFeedback}}
审核意见：
{{autoReview.feedback}}
{{/hasAutoReviewFeedback}}
{{#hasMr}}
MR：[!{{mr.iid}}]({{mr.url}})
{{/hasMr}}
排查：`herdr-ctl reports {{binding.id}}`
