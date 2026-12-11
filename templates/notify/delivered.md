{{#needsHuman}}🙋 MR 需人工审查{{/needsHuman}}{{^needsHuman}}👀 MR 待审核{{/needsHuman}}｜{{repo}} !{{mr.iid}}
**{{work.title}}**
{{#hasAssignee}}
负责人：{{work.assignee}}
{{/hasAssignee}}
工单：[{{work.ident}}]({{work.url}})
MR：[!{{mr.iid}}]({{mr.url}})　{{branch}} → {{trunk}}　提交 {{commit.shortSha}}
{{#needsHuman}}
验收第 {{review.round}} 轮仍未通过，已达轮次上限，请人工审查。
{{/needsHuman}}
{{^needsHuman}}
验收第 {{review.round}} 轮通过。
{{/needsHuman}}
