{{#needsHuman}}🙋 MR 需人工审查{{/needsHuman}}{{^needsHuman}}👀 MR 待审核{{/needsHuman}}｜{{repo}} !{{mr.iid}}
**{{work.title}}**
{{#hasAssignee}}
负责人：{{work.assignee}}
{{/hasAssignee}}
工单：[{{work.ident}}]({{work.url}})
MR：[!{{mr.iid}}]({{mr.url}})　{{branch}} → {{trunk}}{{#hasCommit}}　提交 {{commit.shortSha}}{{/hasCommit}}
{{#hasDelivery}}
✅ 主控验收第 {{review.round}} 轮通过。
{{/hasDelivery}}
{{#needsHuman}}
需人工审查，跳过自动合并。查看报告：`herdr-ctl reports {{binding.id}}`
{{/needsHuman}}
