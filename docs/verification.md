# 验收记录

## 协议与容灾

| 范围 | 结果与证据 |
| --- | --- |
| Rust 和 PostgreSQL | `cargo test --locked -- --include-ignored`，17 项通过。包含真实 PostgreSQL 迁移、加密存储、配置版本、会话 CAS、时效、日志去重和事件重放，以及路由、适配器、SSE 单测 |
| HTTP 两实例 | `python3 tests/gateway_smoke.py`，两个真实网关进程共享 PostgreSQL，连接受控上游。覆盖 Chat 和 Responses JSON/SSE、模型改写、Bearer、跨实例 `previous_response_id`、未知归属、客户端取消、半流中断、500 禁止不确定重试、429 换路、真实 usage 字段、持久事件、Go 发现及原生 Chat 路径、DeepSeek 显式状态参数拒绝 |
| 管理员密码 | 双实例冒烟验证首次改密前禁止管理操作，拒绝旧 Bearer 认证和缺少 CSRF 的改密请求。改密轮换会话，新进程可用新密码登录，旧密码和旧会话失效。跨实例退出生效 |
| Next.js 管理面板 | `npm --prefix web run typecheck` 和 `npm --prefix web run build` 通过。实际浏览器登录、查看 Dashboard、创建 API Key、接收网关的真实失败路由事件并打开历史回放。生产 HTTP 首页及同源 session 代理返回 200 |
| 中文和主题 | 浏览器实测中文首次登录及改密、浅色默认、浅色与深色切换、刷新恢复主题以及改密后进入中文概览 |
| 三家真实推理 | 待测。没有已配置的供应商推理凭证。已读官方资料和 Go 公共目录。按 [P0–P6](phase-0-protocol.md#a7-带凭证验证清单) 执行账号权限、供应商精确用量、模型多模态、真实 SSE 和状态兼容检查 |
| 高可用边界 | 已验证 PG 共享配置和续写归属。当前熔断和热前缀索引为实例级，异步日志在进程强杀窗口可能丢失。尚未执行数据库切主和滚动升级验收。当前部署没有 Redis 依赖 |
| 外部部署 | 本机直接运行 Rust 和 PostgreSQL。Compose 文件涵盖单机及两个网关的配置，但 Docker/Compose 执行和生产 TLS 仍需在容器环境验证 |

外部验收前应确认带状态的供应商账号具有正确的数据保留和续写权限。网关关闭上游连接后，供应商是否继续生成和计费须以供应商证据为准。

## 本机小样本基准

`python3 tests/benchmark.py --requests 48 --workers 6`。Mac17,2，arm64，10 个逻辑处理器，本机 PostgreSQL 17，Rust debug，环回 HTTP/1.1，上游由 Python 提供固定短文本/短 SSE，网关按请求改写公开模型。两路都用相同 Python HTTP 采样客户端，上游直连与网关路径的连接复用模式不同。每行 48 次请求，并发 6，所有行错误数 0。

| 场景 | QPS | P50 ms | P95 ms | P99 ms |
| --- | ---: | ---: | ---: | ---: |
| 直连 JSON | 4298.76 | 1.27 | 1.73 | 1.85 |
| 网关 JSON | 5429.51 | 1.00 | 1.54 | 1.86 |
| 直连短 SSE | 3390.29 | 1.67 | 2.46 | 2.61 |
| 网关短 SSE | 3885.75 | 1.43 | 1.91 | 2.32 |

结束时网关 RSS 为 21,808 KiB，网关子进程累计用户 CPU 0.095 秒、系统 CPU 0.024 秒。差值含线程调度和上游连接池差异，不能视为纯网关开销。长 SSE、多模态压力、HTTP/2/TLS、TTFT 分位及 flamegraph 尚未测量。
