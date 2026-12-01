# ⚡ Light Relay

**为 Agent 会话设计的 Rust LLM 网关。** 一个 OpenAI 兼容入口，接入 OpenAI、DeepSeek 和 OpenCode Go。管理面板随二进制发布，配置和路由状态由 PostgreSQL 持久化。

[![Release](https://img.shields.io/github/v/release/macanine/light-relay?label=Release)](https://github.com/macanine/light-relay/releases/latest) [![Build](https://github.com/macanine/light-relay/actions/workflows/release.yml/badge.svg)](https://github.com/macanine/light-relay/actions/workflows/release.yml)

- **协议透传** · Chat Completions、Responses、Models，支持 SSE、工具调用和模型别名。
- **会话亲和** · 续写回到所属账号，长会话用前缀匹配复用渠道。缓存 Token 直接读取上游 usage。
- **安全切换** · 按优先级、权重和健康状态选路。已开始输出的 SSE 保持原上游。
- **中文管理台** · 实时路由、渠道测试、访问密钥、缓存和延迟统计。

## Docker 快速启动

安装 Docker Desktop 或 Docker Engine 与 Compose 后运行。Windows 可在 Git Bash 中执行。

```sh
git clone https://github.com/macanine/light-relay.git
cd light-relay
sh scripts/generate-env.sh && docker compose up -d
```

打开 `http://localhost:3000`，用初始密码 `123456` 登录并改密。添加渠道 → 刷新模型 → 配置模型映射 → 创建访问密钥。将客户端的 OpenAI Base URL 设为 `http://localhost:8080/v1`，使用刚创建的网关密钥和映射后的公开模型名。

```sh
curl http://localhost:8080/v1/models -H "Authorization: Bearer $RELAY_KEY"
```

## 单文件运行与升级

从 [Releases](https://github.com/macanine/light-relay/releases/latest) 下载对应平台的压缩包和校验文件。解压后设置 `DATABASE_URL` 和 `RELAY_SECRET`，运行二进制即可在 `http://localhost:8080` 打开内嵌面板。`RELAY_SECRET` 使用 `openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'` 生成并妥善保存。首次启动自动应用数据库迁移。

| 方式 | 升级 |
| --- | --- |
| Docker | `docker compose pull && docker compose up -d` |
| 二进制 | 运行 `light-relay --check-update`，下载新版本后停止进程并替换二进制 |

升级前备份 PostgreSQL，保留原 `RELAY_SECRET`。需要从源码构建容器时运行 `docker compose up --build -d`。`vX.Y.Z` 标签触发原生压缩包、SHA-256 校验和和容器发布。

服务器自动部署可在目标机注册带 `light-relay` 标签的 GitHub Actions Runner，并把仓库变量 `LIGHT_RELAY_DEPLOY_DIR` 设为部署目录。目录应已有 `compose.yaml` 和 `.env`。新版本会拉取对应镜像并检查 `/readyz`。

[协议兼容性](docs/phase-0-protocol.md) · [架构与部署](docs/phase-1-architecture.md) · [路由设计](docs/phase-1-routing.md) · [验证报告](docs/verification.md)
