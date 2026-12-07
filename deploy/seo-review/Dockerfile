FROM node:22-alpine
ENV NPM_CONFIG_PREFIX=/home/node/.local \
    PATH=/home/node/.local/bin:$PATH \
    DISABLE_UPDATES=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    CLAUDE_CODE_SKIP_CLAUDE_AI_MCP_SERVERS=1
USER node
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.337
WORKDIR /tmp
ENTRYPOINT ["claude"]
