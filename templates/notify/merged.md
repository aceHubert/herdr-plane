MR 已合并｜{{repo}} !{{mr.iid}}
**{{work.title}}**
MR：[!{{mr.iid}}]({{mr.url}})
{{#planeClosed}}
工单 [{{work.ident}}]({{work.url}}) 已自动关闭。
{{/planeClosed}}
{{^planeClosed}}
工单 [{{work.ident}}]({{work.url}}) 未自动关闭（仍有进行中或需人工的绑定）。
{{/planeClosed}}
