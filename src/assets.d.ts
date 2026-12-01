/** 以 `with { type: "text" }` 导入的文本资源（bun build 打包进 bundle）。 */
declare module "*.md" {
  const content: string;
  export default content;
}
