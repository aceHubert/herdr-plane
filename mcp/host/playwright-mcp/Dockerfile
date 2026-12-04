# Playwright MCP（ExecuteAutomation playwright-mcp-server）的宿主机本地镜像。
# 宿主机是 CentOS 7（glibc 2.17），Playwright 自带的 Chromium 跑不了，只能放在容器里；
# 基础镜像自带与 @playwright/* 1.57.0 版本一致的浏览器。
# 构建：docker build -t playwright-mcp-exec:1.0.12 -t playwright-mcp-exec:latest /usr/local/src/playwright-mcp-docker
FROM mcr.microsoft.com/playwright:v1.57.0-noble
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    NPM_CONFIG_REGISTRY=https://registry.npmmirror.com
RUN npm install -g @executeautomation/playwright-mcp-server@1.0.12 \
 && npm cache clean --force
# 上游默认以有界面模式启动浏览器，且把启动失败一律当成"浏览器没装"去联网下载。
# 容器里没有显示器，这里把默认值改为无界面（两处默认值 + 工具说明），调用方仍可显式传 headless。
RUN D=/usr/lib/node_modules/@executeautomation/playwright-mcp-server/dist \
 && sed -i 's/headless = false/headless = true/g' $D/toolHandler.js \
 && sed -i 's/Run browser in headless mode (default: false)/Run browser in headless mode (default: true)/' $D/tools.js \
 && grep -c "headless = true" $D/toolHandler.js
# 服务会把日志、录制文件写到工作目录，容器用户需要可写
WORKDIR /home/pwuser
USER pwuser
# 客户端断开后让容器自行退出，见脚本内注释
COPY --chmod=755 playwright-mcp-stdio /usr/local/bin/playwright-mcp-stdio
CMD ["playwright-mcp-stdio"]
