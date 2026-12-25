⛔ 交付受阻｜{{work.ident}}
**{{work.title}}**
{{#hasAssignee}}
负责人：{{work.assignee}}
{{/hasAssignee}}
{{stage}}受阻，本次改动保留在本机，尚未推送。
原因：{{blocked.reason}}
{{#hasReviewIssues}}
主控验收记录：
{{review.issues}}
{{/hasReviewIssues}}
{{#hasCommit}}
本地提交：{{commit.shortSha}}
{{/hasCommit}}
工作区：{{worktree}}
工单：[{{work.ident}}]({{work.url}})
{{#hasMr}}
MR：[!{{mr.iid}}]({{mr.url}})
{{/hasMr}}
查看报告：`herdr-ctl reports {{binding.id}}`
处理后恢复：`herdr-ctl resume {{binding.id}}`
