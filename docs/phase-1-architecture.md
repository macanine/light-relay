# Phase 1 · 系统架构、技术验证与实施计划

协议依据见 [Phase 0](phase-0-protocol.md)。管线关键决策与状态机见 [缓存亲和性、调度与故障切换](phase-1-routing.md)。本阶段是设计审查。接口、阈值和容量候选均待 Phase 2 验证。

## B.1 系统边界和模块

```mermaid
flowchart LR
    Client[OpenAI SDK / Agent] --> Ingress[Axum 公共 API]
    Ingress --> Protocol[JSON / SSE 协议层]
    Protocol --> Router[模型解析与调度]
    Registry[版本化配置快照] --> Router
    Affinity[会话 / 前缀 / 资源绑定] --> Router
    Health[健康检查和熔断] --> Router
    Router --> Provider[上游适配器 / 连接池]
    Provider --> Upstream[OpenAI / DeepSeek / OpenCode Go]
    Upstream --> Protocol
    Protocol --> Client
    Router --> Events[请求事件 / 用量 / 日志]
    Protocol --> Events
    Events --> PG[(PostgreSQL)]
    Affinity <--> PG
    Admin[Next.js 管理面板] --> AdminAPI[Axum 管理 API]
    AdminAPI --> PG
    AdminAPI --> Provider
    PG --> Registry
    PG --> AdminAPI
```

| Rust 模块 | 职责与主要数据结构 |
| --- | --- |
| `gateway` | Axum 下游路由、Bearer、请求 ID、入口字节/并发预算、总 deadline。构造 `RequestContext {id, credential_id, api, received_at, routed_at, deadline, snapshot_version}` |
| `protocol` | 分端点提取 `RequestEnvelope {public_model, stream, fields, requirements, references}`，扫描范围、前缀片段、模型字段改写、JSON 和 SSE 转发、错误封装。保存未知字段和 `null`。协议事件分类用于旁路观测 |
| `provider` | `OpenAi`、`DeepSeek`、`OpenCodeGo` 适配器。输入 `(ChannelRuntime, RouteTarget, RequestEnvelope, BodyPlan)` 产生 `UpstreamRequest`（绝对 URL、受控 headers、字节流、超时），校验能力、发现/探测目录、分类错误和提取 `UsageObservation`。复用 dispatcher 与 SSE 数据通道 |
| `registry` | `ArcSwap<ConfigSnapshot>`，一次请求持有一致版本。快照含公开模型索引、规则、渠道资格、策略、Key ID 哈希、适配器端点及运行时句柄。编译时拒绝歧义和无效地址。`RouteTarget` 含 `channel_id, account_scope_id, scope_generation, endpoint, upstream_model, protocol, capability_set` |
| `routing` | 过滤候选、资源归属约束、会话/前缀排序、加权调度与并发许可。`RouteDecision` 保留首选、最终选择、原因、候选排除、基线权重 |
| `affinity` | 硬绑定、写拥有者和软会话 CAS，分片 TTL 前缀索引。`AffinityDecision` 保留绑定版本和所选路由证据，可为空 |
| `health` / `failover` | 带范围的健康、许可、EWMA、探测、错误归因与熔断。`AttemptState` 记录写入和提交证据，决定能否重试 |
| `observability` | `RequestRecord`、`AttemptRecord`、`RouteEvent`，TTFT、真实 Token、费用/额度和连通状态。预聚合、查询、事件订阅与回放。保留 usage 字段来源和覆盖情况 |
| `admin` | 管理员登录、CSRF、配置版本、CRUD、诊断作业、看板事件和历史；直接调用后端服务。前端不接触已保存的密钥 |
| `persistence` | SQLx 池、迁移、配置事务、资源归属及会话 CAS、事件和日志批写、保留清理。PG 负责持久化，Redis 可加速读取或通知 |

Rust 采用 Tokio、Axum、Hyper、Reqwest + Rustls、Bytes、Serde、SQLx、Tracing。每种连接参数组合复用一个受限 Reqwest 客户端池。账号凭证按请求注入，独立凭证和限流域仍可共享 TLS 连接，前提是供应商使用逐请求认证、相同源站和一致的 TLS/代理策略。只给真实需要的设置创建池。先验证连接超时、HTTP/1.1 keepalive、HTTP/2 流取消、连接复用和空闲回收，再固定部署默认值。

## B.2 请求生命周期与数据通道

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway
    participant R as Routing
    participant P as PostgreSQL
    participant U as Upstream
    C->>G: Bearer + 有界 JSON
    G->>R: 身份 / 公开模型 / 能力 / 资源引用
    opt 硬绑定未缓存或软绑定创建或迁移
        R->>P: 查询 / 版本化预留
        P-->>R: 绑定与版本
    end
    R-->>G: 渠道、账号与并发许可
    G->>U: 原始字节切片 + 必要字段改写
    U-->>G: HTTP 响应头与 body
    opt 暴露可续写的 Response ID
        G->>P: 先持久化资源归属
        P-->>G: 提交成功
    end
    loop SSE 按下游拉取
        U-->>G: 上游数据
        G-->>C: SSE 原事件 / 定点模型改写
    end
    G--)P: 异步有界队列与批写
```

1. 下游认证走快照。以未改写的下游 `model` 为统计键，包括别名；对于网关生成的错误，请求已能解析的模型仍按该 ID 统计，无法解析的请求使用固定低基数分类。优先精确映射，其次显式别名，再按管理员声明顺序匹配锚定前缀通配。发布时禁止同优先级歧义和别名环。`GET /v1/models` 返回当前 Key 可用、存在有效映射的已注册公开 ID 和显式别名，通配只能由已发现的有限目录实例化，返回 OpenAI list 形状。
2. Body 在有界缓冲内读完。按请求上限和全局字节许可逐步获取内存，另限制解压后大小、JSON 层数、字段数、输入超时和同时读取的请求数。对已知 `Content-Length` 先做预算检查，分块请求逐段计量。扫描器提取借用切片和所需能力，不建完整 DOM。拒绝影响路由的重复键或冲突状态字段。保留剩余 JSON 字面量。无改写复用原 Bytes，有改写用前缀切片、新字段、后缀切片组成有精确长度的可重放 Body，供应商若要求连续缓冲以实测决定。CPU 工作限额，超出内联预算的大解析/哈希使用有界工作池。重试复用只读原始字节。按模型设置大媒体上限并测上游极值，单次大小与并发池分开。
3. 选路用需求集合区分 `Supported / Unsupported / Partial / Unknown`。部分支持给出匹配谓词，未知高影响能力需要探测。响应格式、模态、资源、工具语义、业务能力决定能否切换。未知扩展走选定的同协议入口，留给上游解释。DeepSeek 等无状态候选满足显式 `store:false`。未给 `store` 时，OpenAI 状态型公开模型按其默认值选路。管理员可声明独立无状态公开模型，公布默认 `store:false` 契约；显式 `store:true` 仍筛掉无状态候选。使用自定义 metadata 当本地路由信号须由调用方与策略约定，传给上游的字段保持原值。
4. 头部按端点白名单。入站 `Authorization` 仅网关消费，出站认证由适配器建立。转发内容类型、可安全暴露的请求 ID 和限流头，过滤 Cookie、逐跳头、上游账号标识及 `Connection` 指定头。改写后去掉失效的 `Content-Length/Encoding/ETag` 或从最终 body 计算。禁自动重定向及客户端隐藏重试，显式管理连接取消。上游状态、错误结构及扩展透传；对可能回显凭证或敏感 Base URL 的内部异常生成脱敏网关错误，HTTP 状态保留。
5. SSE 由下游 Body 拉取上游，处理 TCP/HTTP chunk 与 SSE 帧的任意切分。无须改写的 Bytes 直接转发。旁路仅解析边界、受关注事件的浅层 JSON 和 usage，遇到大型已知 Base64 内容以流式跳过/借用避免复制。模型映射只替换 Chat 根 `model` 或 Responses 已确认响应对象的 `model`，禁止改写用户生成内容。需要改写或在首次可续写 ID 前做持久化屏障时，使用一帧内有界缓冲。超出已公布改写上限、且无法保持协议正确时以明确传输失败结束并记录，旁路用量单独超限时则保留流、用量记未知。旧事件、注释、CRLF、多 `data:` 行、序号和关联 ID 保留。无完整终态时记录截断，禁止伪造成功。非流式允许在公布的限额内等待 JSON 完成以改写模型、校验状态与读取 usage。DeepSeek 空白保活不作为有效输出。
6. 返回 Body 持有上游读流、并发许可和完成记录守卫。下游取消、主动超时、上游断开或正常 EOF 都释放资源并记原因。用连接断开和流 reset 验证取消传播。HTTP 关闭只能证明网关结束了本地/出站流，供应商继续计算和计费的状态需其提供证据。网关不执行模型返回的工具或访问请求里引用的文件 URL。
7. 支持连接/响应头/首个模型数据/读取空闲/总量 deadline。读空闲与首个有效模型数据分别计时，所以保活仅刷新传输计时。HTTP/2 出站连接复用与并发许可独立。反向代理关闭 SSE 缓冲，配置与网关、客户端一致的超时和优雅退出窗口。

### 上游资源归属

`previous_response_id`、`conversation`、诊断的 `comparison_response_id`，以及会引用上游存储资源的字段走硬约束。对具体协议识别已知资源位置，含 `item_reference`、远程模板、文件、历史音频引用、向量库和容器等。可直接回传的本轮 `call_id` 是关联字段，其是否指向外部服务端资源由形状决定。原样转发 ID，多引用取已验证账号域的交集。未知归属要求管理员注册来源或客户端提供自包含历史/内联数据，已知归属互相冲突返回明确参数错误。缺少可用的已绑定账号返回明确状态错误，禁止尝试其他账号猜测归属。

资源映射按下游 Key 授权域保存，使用带域分隔的 HMAC 标识，原始 ID 只从请求及上游输出短时经过进程。对可续写的 Responses 在首次暴露该 ID 前完成 PG 持久化。回读命中是本地热路径，跨实例 miss 做一次有界 PG lookup 并合并同键并发。外部 conversation/file 等可由管理员注册绑定，可使用带指定上游渠道凭证的客户端创建，再经网关引用。同项目换 Key 只有在实测证明共享资源访问并做账号域登记后允许继承；换项目默认创建新 generation。由上游定义对象存续期，网关记录独立到期时间与 provenance。看到 ID 与可续写是两个状态，`store:false` 和流中止不能承诺可恢复。

仅有三个下游入口时，`background:true` 的轮询/取消、Conversation 创建和 Files 上传没有完整的 SDK 工作流。默认用 `background:false`，文件按上游预创建后注册归属或内联，Conversation 使用上游预建资源或 `previous_response_id`。如验收必须覆盖这些工作流，需在审查中将限量的 `GET /v1/responses/{id}`、对应 cancel、必要的资源入口纳入公共范围，并沿用相同资源绑定、认证与审计规则。OpenAI 省略 `model` 时如果不能从已批准的唯一公开模型解析，返回明确错误。 [OpenAI 对话状态](https://developers.openai.com/api/docs/guides/conversation-state) · [OpenAI 文件输入](https://developers.openai.com/api/docs/guides/file-inputs)

## B.3 PostgreSQL 数据设计

统一 UUID 作业务 ID，时间用 `timestamptz`，版本/Token/计数用非负 `bigint`，配置用有限 `jsonb` 存供应商差异与原始能力。路由字段、过滤条件和统计维度用结构化列。配置表外键采用软删除或保留历史引用。长周期日志按 UTC 时间分区，主键和幂等键包含分区时间或通过事务写入会计事件 ID。迁移按可兼容的扩展、回填、收缩顺序提交。

| 表 | 主数据、唯一键和索引 |
| --- | --- |
| `config_versions`, `gateway_settings`, `admin_audit` | 单调版本、变更人、发布时间、安全策略。配置写入与版本递增、控制面变更事件同一事务。影响路由/安全的设置带 `revision` |
| `upstream_accounts`, `channels` | Provider、账号域和 generation、凭证密文/nonce/key version、Base URL、项目/地区、启停、优先级、权重、并发、超时和最近探测。账号域和渠道分离，同账号的多 Key 可共享供应商限流判断 |
| `provider_models` | `(channel_id, upstream_model, api_variant)`，目录状态、端点、输入/输出模态、model limits、原始元数据、目录和探测时间、有效能力版本；索引抓取时间及可用状态 |
| `public_models`, `model_routes`, `affinity_policies` | 公开名、可控别名/通配、每渠道映射、协议、权重与优先级覆写、配置策略；配置下唯一有效规则、目标索引，规则发布时解析成有限索引 |
| `access_keys`, `access_key_models`, `admin_sessions` | Key ID、HMAC 摘要、启停、备注、允许模型、创建/最近使用时间、撤销版本。管理员会话独立存摘要、过期和撤销状态。最近使用批量合并，Key 用量从请求聚合读取 |
| `resource_bindings` | `(credential_scope, resource_kind, id_digest)` 主键，`account_scope_id/generation/channel/variant`、provenance、可续写状态、创建/过期。`expires_at` 索引，资源绑定与候选能力独立保存 |
| `session_bindings`, `session_migrations` | `session_key` 主键，账号 generation、状态、版本、短预留期、过期、最近被采纳的 request ID。迁移日志写 `from/to/reason/evidence/decision_version`，按 session、时间索引 |
| `prefix_entries` | `(normalization_version, scope_digest, prefix_digest, route_identity)` 唯一，深度/权重单位、有效期、Go 谱系 ID、最后成功时间与版本。按过期和热度回填本地索引 |
| `health_state`, `health_probes` | `(scope_kind, scope_id, model, api)` 的熔断代次、状态、冷却与探测结果；探测按时间索引。请求级健康样本本地聚合，状态变化与定期摘要持久化 |
| `requests`, `request_attempts`, `routing_events` | 请求时间/ID、public model、Key ID、状态、TTFT、usage、错误、渠道等；attempt 有 `(request_id, attempt_no)`、上游 ID、原因、发送确定性、成本风险；event 有实例、cursor、序号、时间和过滤维度。请求 ID、模型+时间、渠道+时间、失败+时间建索引，按游标分页 |
| `usage_rollups`, `config_changes` | 按窗口/Provider/API/模型/渠道/计量口径的累计，Key 用量独立汇总，保留延迟直方图、样本覆盖和聚合 watermark；配置/运营语义事件用于跨实例追赶 |

上游 Key 按行做 AEAD 加密，密钥由部署机密或 KMS 注入，轮换采用 key version；数据库备份与解密材料独立保护。下游 Key 用 CSPRNG 生成随机秘密和公开查找 ID，持久化带服务端 pepper 的 HMAC，常数时间比对，创建响应只展示一次。管理独立用 Argon2id 管理员密码与短期 HttpOnly/Secure/SameSite 会话，变更检查 Origin 和 CSRF，登录限速，默认同源，公共 CORS 仅允许配置来源。所有上游地址只可经管理端设置。协议和主机边界验证、HTTPS/TLS、可信 DNS 和出站网络策略共同控制访问，禁请求指定目标和跨域自动跳转。已存 Key、Prompt、文件、原始 Header 与上游敏感错误文本不进入日志、事件或统计。

## B.4 管理 API、可观测性与前端

| API | 行为 |
| --- | --- |
| `POST /admin/v1/login`、`GET /admin/v1/session`、`POST /admin/v1/logout` | 独立会话与 CSRF 初始化，独立权限边界 |
| `/admin/v1/channels`、`/channels/{id}/models/refresh`、`/channels/{id}/usage-limit` | 渠道 CRUD/启停，查状态、目录和 Go 账号限额，按渠道版本发布 |
| `POST /admin/v1/channel-tests`、`GET /admin/v1/channel-tests/{id}` | 测试已保存渠道或表单候选，支持选择模型。返回列表与认证、HTTP 状态、Chat/Responses、SSE、首字节/完整时长、usage/缓存字段和不支持项。预算内执行，有作业 ID，临时 Key 留在进程，测试流量单独标识 |
| `/admin/v1/models`、`/models/{id}/routes`、`/routing/policies` | 公开模型、别名、映射和策略编辑，逐模型能力与测试，配置变更用 `If-Match` 和返回 revision/生效进度 |
| `/admin/v1/sessions`、`/sessions/{id}/migrations`、`/resource-bindings` | 会话 TTL、匿名指纹、账号与迁移历史，注册已知上游资源归属 |
| `/admin/v1/stats`、`/logs`、`/logs/{id}`、`/routing/events` | 时间、模型、渠道、结果、request ID 等筛选，统计、日志、SSE 实况和游标回放 |
| `/admin/v1/settings`、`/admin/v1/keys`、`/keys/{id}/usage` | 运行设置、版本、Key 创建/禁用/删除及备注和范围、创建/最近使用/用量。相对路径统一在 `/admin/v1` 下 |

实时事件记录 `request_id, attempt_no, stage, event_seq, timestamp, from/to, reason`。状态包括请求入口、公开模型映射、会话识别、前缀命中、候选过滤、尝试与切换、响应及终态。管理 SSE 发布有界实时队列中的真实事件，断开后凭 `Last-Event-ID` 或分页游标回放。持久化全局游标按可见提交顺序发布，例如单一协调器为批次分配发布序号。网关各节点通过 PG 拉取已提交事件，通知仅唤醒追赶。实时通道可在事务前提供本地低延迟事件，带实例与事件 ID，只在转为已提交事件后推进持久化游标，重连按事件 ID 去重。慢订阅者被断开后从持久化游标重连，遇到超出保留期或采集丢失时显示缺口。用户可按同一 request ID 回放阶段。Next.js + TypeScript + Tailwind + shadcn/ui，图表用可访问的时间序列与柱图。Dashboard、Channels、Models、Routing、Sessions、Logs、Settings、API Keys 各有对应 API，分流动画绑定真实 stage，色彩稳定，支持减弱动效和列表查看。配置保存显示持久化版本和各实例已应用版本。

### 指标合同

- 一条请求计一次总量，失败/取消/不完整/成功各自标记，另记 HTTP 状态。按原始 public model、实际 provider/channel、API、Key 汇总。正好一个最终归因渠道，额外 attempts 可独立统计流量、延迟、真实用量和疑似费用。拒绝/未路由有独立桶。展示请求份额和 attempt 份额及各自分母。
- 观测 `input/output/total/cached/cache_write/uncached` 与各字段 `source`，缺失用 `NULL`。OpenAI、DeepSeek、Go 各定义可比较口径。同一观测的 `eligible_input` 是该供应商用量契约下可作为缓存分母的实际输入统计字段，例如 DeepSeek Chat 已核对的 `hit+miss`。若提供商只报告总输入且缓存合资格范围不明，显示「报告缓存读 / 报告输入」代理比率并单独标记，不能称为严格的 eligible 命中率。覆盖率为缓存用量有可比较分母的请求数 / 该口径请求数，严格命中率为 `sum(cached)/sum(eligible_input)`。同口径明确且校验通过时才用总量差值，例如未读输入可含写入，展示严格未命中/缓存写入口径。没有可解释分母、流中断、字段矛盾分别统计。实际收费、估计、标价与 Go 额度分别为不同指标。
- 网关会话亲和性命中以可应用的既有软会话绑定为采样分母，并补充全请求占比；记录是否首选、是否最终用同一账号。前缀指标分别记录有资格进行查询的次数、任何候选有匹配的次数及最终路由匹配次数。硬绑定另统计。失败、切换、重试和缓存机会损失用路由侧证据，独立于上游缓存读。
- `t_received` 取请求进入 handler，`t_routed` 取收完并开始路由，`t_connect_begin/end` 只对应实际新建连接，DNS/TCP/TLS、连接复用及时间不可得分列。`t_upstream_headers` 与首次 body 字节分开，记录 first semantic event、首次可用模型 payload 交给下游 Body、首次下游 body 字节和最终完成。`TTFT = t_first_model_payload - t_routed`，角色空 delta、`response.created`、keep-alive 及 usage 不算模型 payload。文本、有效工具增量、音频/图像与拒绝均可提供 payload，按 kind 另计；供应商 reasoning 与首个用户可见文本可同时度量。非流式单独出样本，完成 JSON 后交出的首个有效数据计时。网关只能测交给本地传输的时间，端到端接收由客户端基准测出。Reqwest 无法观测每次连接细节时用 instrumented connector 或标记未知。吞吐按有真实输出 Token 的完成请求和定义过的生成区间计算，样本不足报告未知。
- 以 HDR 直方图或精度固定的等价桶从原始度量合并 P50/P95/P99，不平均各实例百分位。指标标签限于已注册低基数 ID；请求/会话 ID 只出现在日志。DB usage 聚合只消费已提交事件，按 request/attempt 幂等，展示 lag 和样本覆盖。

## B.5 并发、可靠性与部署

- 路由快照用原子指针发布。配置事务、编译与网络探测在控制面，锁只用于交换局部状态。渠道状态、评分、并发和 prefix shards 独立，敏感配置变化更新 generation；旧请求保有旧快照，新的尝试在发送前复核撤销/停用的安全版本。每实例可查看当前版本。安全快照有过期租期，超过可接受的陈旧期限制新接入。GRACEFUL drain 停止新请求处理、等待或取消有界在途流，然后刷盘。
- 日志、尝试和事件进入专用有界 writer，批量写 PG，使用幂等键和 cursor；PG 暂时不可用时向有上限、持久卷上的本地追加 spool 写入脱敏记录。恢复后按序重放并清理，控制面与资源绑定预留池预算。超高水位停止受理新请求或按已配置审计模式宣告拒绝，给终态记录预留容量。通常可以在批次落盘后抗进程崩溃，异步队列在强杀时有未写入窗口。需要零丢失的部署可选入口 durable audit ticket 与终态持久确认，须承担 fsync 延迟和断盘拒绝；即使启用也只保证记录已接收及已知终态，崩溃导致未知的上游结果需记为 `interrupted_unknown`。资源 ID 发布前的硬绑定提交始终是持久屏障。
- 单机 Compose 运行 Axum Gateway、Next 管理面板、PG 与持久卷，通过同源代理分离公共/管理路由。配置应用、Key、目录、硬绑定和软会话从 PG 恢复。前缀索引可后台分页重建，恢复期间可用显式软会话和无前缀调度。`/livez` 进程活性、`/readyz` 快照和存储所需条件，配置/存储退化有细分指标。
- 多实例经支持 SSE 的负载均衡器运行相同 gateway，PG 为共享权威，生产使用具备可验证故障转移/RPO 的 PG 与独立持久卷。配置通过事务版本和 NOTIFY 唤醒，各节点定期拉版本并补读遗漏；更新先提交后发布。硬绑定以 PG 一致性为准，软绑定以 CAS 的版本为准，缓存通知和短 TTL 限制读陈旧。PG 读写都使用主库或已证明满足 read-your-writes 的路由。Redis 可加速软索引或通知，故障只影响命中和传播速度。PG 故障期间，已知且仍在安全有效期的快照/硬绑定可服务允许的无新持久写请求。需要新资源归属、软迁移或资源校验的请求按契约暂拒，轻量无状态请求可在 spool 容量和旧快照期限内继续。仅读可安全降级的配置有独立告警。
- 每个账号的并发上限在单机由 semaphore 实施。多实例以固定份额配额覆盖 gateway 持有的请求上限，所有槽位配额之和不超过全局上限。不用 Redis 作为许可权威。份额按独立稳定实例槽位分配，扩缩容和部署 roll 先 drain 再变更；故障槽位的配额需在原进程隔离后才能回收。服务可用份额下降时继续用健康节点，图表显示分配和可用并发。供应商在本地 socket 关闭后仍可能计入并发，需通过受控事件和账号限流反馈判断。软绑定将 overflow 记录为临时选择保留原绑定。熔断状态跨实例可传播，半开探测用 PG CAS 单 owner、到期短探测租期及 generation 比较；常规采样与并发计数走本地。
- 备份 PG 与 spool 的恢复流程独立演练，包括凭证解密 key version、HMAC 域版本、恢复后的版本/实例槽位一致性。PG 备份恢复目标依部署实测。多实例滚动升级用兼容 schema 和双版本读取窗口，按就绪/排空/替换，测试带流请求、在途迁移与 PG 切主。

## E. 风险与技术验证门槛

| 风险或不可等价项 | 设计处理 | 验证结果要求 |
| --- | --- | --- |
| 两种 SSE 生命周期、未知事件、Keep-alive、模型改写发生在任意边界 | 同协议中继，旁路解析和定点改写，记录早断 | 分片位置变化、CRLF、多行、无最终 usage、半帧中断、HTTP/2 reset、工具与音频增量。官方 Python SDK 和原始 HTTP 客户端均可消费 |
| 切账号丢失 Response/conversation、资源 ID、加密历史 | 硬绑定和作用域屏障。支持的无状态入口由客户端重送完整历史 | Phase 0 P3，跨实例续写、崩溃恢复、排空、Key/项目轮换、过期和不知道归属的路径。证明无未知账号尝试 |
| DeepSeek 静默忽略、Go 远端转译有损、音视频形状不统一 | 能力矩阵驱动候选，逐模型和协议标注。所需能力无路由则明确报错 | Phase 0 P0–P5，带 Key 脱敏 wire fixtures；验证可支持的图像、文件、音频。无支持证据的组合保留待测 |
| 不能做到任意失败后透明迁移且零重复生成、零重复计费 | 默认只重试有未发送或明确未受理证据的请求，SSE 提交后保留截断或上游错误 | 同时注入 DNS/TLS 前失败、body 已写、429/401/500、响应头后断开、中途断流、客户端取消，验证 attempt 数与分类 |
| SSE 上游取消后的实际计费不可证，幂等头只对有官方语义的具体入口有效 | 本地可观测资源释放、未知计费标记，禁盲用通用 request ID 作幂等 | 用受控上游连接日志验证关闭，真实上游有计量证据时核对，未知仍未知 |
| 前缀路由与厂商 tokenizer/渲染/KV 口径不同 | 报告已观测局部匹配及真实 usage，区分读、写和未知 | 追加、分叉、重复大前缀、改工具和配置的基准，影子路由对照真实 cache read 与 TTFT |
| 连接复用与 Reqwest 内部阶段信息有限 | 与 Hyper 连接埋点比较，未观测的写入/连接阶段按未知 | H1/H2 冷连接、复用、流 reset、超时、透明失败重试抑制、代理背压，分别测 connection 和模型首包 |
| 有界内存限制使超大 JSON 或单 SSE 事件超出公布能力 | 协议上限、字节许可、CPU 工作池、模型化阈值和中途显式失败 | 以真实大小分布验证 RSS、解压限制、多模态吞吐、慢连接、下游停读、长流取消 |
| PG/Redis/实例故障造成缓存陈旧、审计积压与配置不一致 | PG 权威、固定份额、配置租期、spool 和幂等重放 | PG 短停与切主、Redis 失联、进程强杀、滚动更新、恢复耗时、配额竞争、日志积压和重复计数 |
| 时序统计与真实推送存在本地边界 | 分开测 transport 和端到端，报告直方图及覆盖率 | 受控上游时钟和读取客户端交叉校验 TTFT，混合短/长流、保活、拒绝、纯工具、无 usage |

Phase 2 的短样本比较移除代理、纯字节透传、模型改写/观测、启用亲和性四种路径。Phase 5 用同一硬件、Rust release 构建、PG/代理版本、大小和模态分布、H1/H2、并发及响应重放速率记录实验。负载有小/大 JSON、长上下文与 SSE、多个渠道/会话、失效和限流。报告 QPS、P50/P95/P99、TTFT 增量、CPU、RSS、错误率、DB 使用和配额/日志滞后。并发专项看路由快照、会话/前缀分片、令牌释放、writer/event broadcast 背压，通过 flamegraph/CPU profile、分配/RSS、锁等待与 Tokio runtime 指标、PG `pg_stat_statements` 及执行计划定位热点。以基线和测量结果定阈值，提交验收数据前不承诺吞吐数字。

## F. 分阶段实施与验收

| 阶段 | 交付物与依赖 | 验收 |
| --- | --- | --- |
| 0 官方研究 | [协议调研](phase-0-protocol.md)，含公开模型目录、能力矩阵、真实请求清单 | 官方说明、公开实测、带凭证待测事实可区分。独立 Chat/Responses、Go 双路径及 DeepSeek 语义差异齐全 |
| 1 设计审查 | 本文、[路由专项](phase-1-routing.md)，依赖 Phase 0 | 确认系统边界、账号域与状态策略、返回前写屏障、预算和重试边界、统计口径、多实例取舍。用户审查是下一阶段的入口 |
| 2 技术验证 | 经审查的最小 Rust 原型：连接池、Chat/Responses 透明 SSE、取消、两渠道 failover、指纹/会话原型。独立本地可控上游，以及每家授权 Key 下的协议采样 | 上下游分片/取消、半流错误、重试边界可重现，保存脱敏 P0–P6 证据；表征延迟及内存基线，选择前缀方案和连接/TLS 参数。真实测试需模型权限与低额度预算 |
| 3 后端 | 依序完成工程/PG 迁移、Keys、3 个适配器、Chat、Responses、注册与发现、调度、会话与前缀、重试熔断、usage、日志、健康、管理 API、热路径优化 | 后端独立运行，公开路径符合协议；映射统计、持久归属、连续健康检查、配置热生效、真实事件与日志可验证。每个切片带消费者可观察的回归测试 |
| 4 管理面板 | 依赖稳定的管理 API。Dashboard、Channels、Models、Routing、Sessions、Logs、Settings、API Keys。保存状态与真实事件回放 | 测试/配置/筛选/查看实际服务状态和 SSE 路由流均经真实浏览器操作，成功、失败、重试、亲和性、切换从同一条请求链核对 |
| 5 测试与优化 | 单元/协议/集成/故障注入、多实例及压力测试，CPU/RSS/锁/DB 分析。兼容、性能、容灾三份报告 | 模型映射、并发、能力筛选、两个协议、工具/实际可用模态、Usage、重启/双实例恢复、限流与半断流验收。真实数据、未知值、环境与版本可追溯 |
| 6 部署与文档 | README、单机 Docker Compose、高可用部署、环境变量、迁移与升级、API/渠道/管理说明、备份恢复、排障、性能报告 | 干净环境部署和迁移，Compose 和多实例独立验收，运行灾备恢复和滚动升级。凭证仅通过受管机密注入 |

最快能检验项目核心的路径是两种 SSE 连通、Go 带 Key 发现、硬绑定续写及安全切换。它们共享 Phase 2 的同一套传输和账号证据，后续再接完整的管理端和运营指标。
