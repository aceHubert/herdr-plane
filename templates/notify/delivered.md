{{#needsHuman}}🙋 MR 需人工审查{{/needsHuman}}{{^needsHuman}}👀 MR 待审核{{/needsHuman}}｜{{repo}} !{{mr.iid}}
**{{work.title}}**
{{#hasAssignee}}
负责人：{{work.assignee}}
{{/hasAssignee}}
工单：[{{work.ident}}]({{work.url}})
MR：[!{{mr.iid}}]({{mr.url}})　{{branch}} → {{trunk}}　提交 {{commit.shortSha}}
{{#needsHuman}}
❌ 阶段：{{stage}}第 {{review.round}} 轮未通过（需人工审查，跳过自动合并）
{{#hasReviewIssues}}
问题摘要：
{{review.issues}}
{{/hasReviewIssues}}
详情见 MR 描述，排查：`herdr-ctl reports {{binding.id}}`
{{/needsHuman}}
{{^needsHuman}}
✅ 验收第 {{review.round}} 轮通过。
{{/needsHuman}}
