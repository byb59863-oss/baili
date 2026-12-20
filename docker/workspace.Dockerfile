# 编程工作区镜像：docker build -t baili-ws:1 -f docker/workspace.Dockerfile docker
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash git ripgrep python3 python3-pytest ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g typescript@5 eslint@9
ENV LANG=C.UTF-8
WORKDIR /workspace
