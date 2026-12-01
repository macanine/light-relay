# Phase 0 · 官方协议与兼容性

证据包括三家供应商的官方 HTTP 参考、能力指南、OpenAI 官方 Python SDK 的生成类型，以及一次无需凭证的 OpenCode Go 公共模型目录请求。推理、订阅权限、带凭证目录和故障场景均待实测。下文所称「原生」指供应商文档声明的入口和协议，模型和账号的准入仍以验证结果为准。调研是一次快照，Phase 2 应固定 SDK 版本、保存脱敏样本并记录文档或 Schema 版本。

## A.1 HTTP 接入与发现

| Provider | Chat Completions | Responses | 模型发现 | 认证与路由输入 |
| --- | --- | --- | --- | --- |
| OpenAI | `POST https://api.openai.com/v1/chat/completions` | `POST https://api.openai.com/v1/responses` | `GET /v1/models`，返回 `object:list`、`data[]`，含 `id/object/created/owned_by` 和可选 `shutdown_date` | Bearer API Key。渠道配置可指定 `OpenAI-Organization`、`OpenAI-Project`。`x-request-id` 与可选 `X-Client-Request-Id` 用于追踪 |
| DeepSeek | `POST https://api.deepseek.com/chat/completions` | `POST https://api.deepseek.com/responses` | `GET /models`，可含名称、上下文、输出上限、模态、推理档位与逐协议能力 | Bearer API Key。官方示例以根地址作为 SDK base。Chat 的 `user_id` 是供应商隔离参数。Responses 兼容表列出 `user`，精确隔离语义需实测 |
| OpenCode Go | `POST https://opencode.ai/inference/go/openai/v1/chat/completions` | `POST https://opencode.ai/inference/go/openai/v1/responses` | `GET /inference/go/v1/models`。无 Key 可看公开目录，Bearer 或 `x-api-key` 获取工作区可用目录，受 Models Read 权限约束 | 推理使用 Go 覆盖的个人或服务账号 Bearer Key。发送代表网关的 User-Agent 和稳定的 `x-opencode-session`。账号额度用 `GET /inference/go/v1/usage` |

来源：[OpenAI HTTP 参考](https://developers.openai.com/api/reference/overview) · [OpenAI Models](https://developers.openai.com/api/reference/resources/models/methods/list) · [DeepSeek Models](https://api-docs.deepseek.com/api/list-models/) · [DeepSeek 隔离和限流](https://api-docs.deepseek.com/quick_start/rate_limit/) · [Go 目录](https://opencode.ai/docs/console/api/models/) · [Go 会话要求](https://opencode.ai/docs/console/go/#where-can-i-use-it) · [Go 网关路径](https://opencode.ai/docs/console/harnesses/#base-urls)

## A.2 OpenAI Chat Completions

| 类型 | 字段与语义 |
| --- | --- |
| 输入 | `model`、`messages`。按角色保留 `developer/system/user/assistant/tool` 和旧 `function`，区分字符串、part 数组和允许 `null` 的消息。保留 `name`、`tool_call_id`、assistant 历史 `tool_calls/function_call/audio` |
| 内容与输出模态 | 文本，`image_url:{url,detail}`，`input_audio:{data,format}`（WAV/MP3），`file:{file_data,file_id,filename}`（Chat 文件指南限 PDF）。音频输出用 `modalities` 与 `audio:{voice,format}`。`prediction` 表示预测输出 |
| 工具和格式 | `tools`、`tool_choice`、`parallel_tool_calls`，旧 `functions/function_call`。`response_format` 区分 `text/json_object/json_schema`，结构化输出取决于模型和 Schema 子集 |
| 生成控制 | `reasoning_effort`、`verbosity`、`max_completion_tokens`（含可见输出和推理）、旧 `max_tokens`、`temperature/top_p/stop`、`frequency_penalty/presence_penalty/logit_bias`、`logprobs/top_logprobs`、`n/seed` |
| 请求控制 | `stream`、`stream_options`（含 `include_usage` 及参考中的 `include_obfuscation`）、`metadata/store/service_tier/safety_identifier/user/web_search_options/moderation`，`prompt_cache_key/prompt_cache_retention/prompt_cache_options`，支持的 content part 内含 `prompt_cache_breakpoint` |
| 非流式返回 | `id/object/created/model/choices`，可选 `usage/system_fingerprint/service_tier/metadata/moderation`。choice 有 `index/message/finish_reason/logprobs`。message 可能含 `role/content/refusal/tool_calls/function_call/audio/annotations` |
| SSE | `data:` 承载 `chat.completion.chunk`。保留 `choices[].index`、`delta.role/content/refusal/audio/tool_calls/function_call`、工具索引和分片、`finish_reason`、`logprobs`。`include_usage:true` 时典型最终用量 chunk 的 `choices:[]`，其余可为 `usage:null`。随后 `data: [DONE]`。中断可能缺最终用量和终止标记 |
| 用量 | `prompt_tokens/completion_tokens/total_tokens`，可选 `prompt_tokens_details` 和 `completion_tokens_details`。提取官方报告的 `cached_tokens`、缓存写入明细、`reasoning_tokens`、音频和预测明细，原字段保留 |

官方音频指南给出 `gpt-audio-1.5` 作为音频输入/输出样本。图像、PDF、音频、工具、`stop` 和 `logprobs` 等各自以模型页和真实端点为准。当前通用 Chat Schema 未提供可承诺的标准视频 part。图像 URL 和 Base64 原样发送，网关本身不下载媒体。

来源：[Chat 创建参考](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) · [Chat 流式参考](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events) · [文件输入](https://developers.openai.com/api/docs/guides/file-inputs) · [Chat 音频](https://developers.openai.com/api/docs/guides/audio-chat-completions) · [官方 Python SDK SSE](https://github.com/openai/openai-python/blob/main/src/openai/_streaming.py)

## A.3 OpenAI Responses

| 类型 | 字段与语义 |
| --- | --- |
| 输入与状态 | `model`（官方 Schema 可选，网关要求可确定公开模型）、`input` 字符串或有序 items、`instructions` 字符串或 items、`previous_response_id`、`conversation` 字符串或 `{id}`。后两者互斥，上一轮的顶层 `instructions` 不随 `previous_response_id` 继承。`store` 默认 `true`，OpenAI 文档的默认 Response 保存期为 30 天，conversation 及其 items 有独立生命周期 |
| 输入 item | 保留 `message`、历史输出 item、`item_reference`、`function_call/function_call_output`、`custom_tool_call/custom_tool_call_output`、搜索和托管工具调用及输出、`reasoning`、压缩、配置更新等联合类型。保留角色、`phase`、ID、状态和顺序。message 输入内容联合含 `input_text/input_image/input_file`；当前官方 Python SDK 的消息内容联合不含音频 part。工具输出可能带富内容 |
| 内容与控制 | `tools/tool_choice/parallel_tool_calls/max_tool_calls`，`text.format` 的 `text/json_object/json_schema`、`text.verbosity`，`reasoning`、`max_output_tokens/temperature/top_p/top_logprobs/truncation`、`image`。内置工具按模型可用，Schema 含 function、custom、web/file search、MCP、code interpreter、image generation、computer、shell、apply patch、namespace、tool search 等 |
| 请求控制 | `stream`、`stream_options.include_obfuscation`、`store`、`include`（日志概率、加密推理、搜索来源等）、`metadata`、`prompt`、`context_management`、`background/background_options`、`moderation/access_programs`、`service_tier/safety_identifier/user` |
| 缓存设置 | `prompt_cache_key/prompt_cache_retention/prompt_cache_options`，参考列出 options 的 `mode/ttl/comparison_response_id/prewarm`。`prompt_cache_breakpoint` 位于支持的内容块，保留位置。`comparison_response_id` 引用已有 Response。显式/隐式模式、TTL 和预热均按实际模型及接口认证 |
| 非流式返回 | `id/object/created_at/completed_at/model/status/error/incomplete_details/output`，以及状态关联和有效配置、用量、工具用量、缓存诊断等可选字段。`output` 可能同时有 message、tool call、reasoning、拒绝、图片与其他 item，`output_text` 在参考中可选且官方 SDK 可从 `output` 聚合。代理保留原有字段，避免把所有输出简化成文本 |
| 用量 | `input_tokens/output_tokens/total_tokens`，`input_tokens_details.cached_tokens`、新模型可用的缓存写入明细、`output_tokens_details.reasoning_tokens`。用量可能缺失或为 `null`，并非每个 SSE 状态都携带 |

通用 Responses 支持图像 URL、Base64 和相容 `file_id`，文件可用支持的 Base64、URL、ID。PDF 向视觉模型提供文本和页面图像，其他文档类型另有解析规则。流式事件参考含音频事件类型，但当前消息内容联合与音频指南没有给出通用 Responses 音频问答契约，音频指南的通用语音对话在 Chat。故 Responses 音频及通用视频没有足够证据作为某个默认模型组合上线。Realtime、Live 属于其他接口。`background:true`、服务端模板和文件/容器 ID 有额外 API 或资源域依赖，见架构中的入口策略。

来源：[Responses 创建参考](https://developers.openai.com/api/reference/resources/responses/methods/create) · [对话状态](https://developers.openai.com/api/docs/guides/conversation-state) · [文件输入](https://developers.openai.com/api/docs/guides/file-inputs) · [OpenAI 模型目录](https://developers.openai.com/api/docs/models) · [音频指南](https://developers.openai.com/api/docs/guides/audio-chat-completions)

### OpenAI Responses SSE 事件清单

表中除 `error` 外统一省略 `response.` 前缀，斜杠展开为独立事件名。共 59 个类型，以 HTTP 事件参考与生成的 Python 联合类型交叉核对。传递原始 `event:`（存在时）、JSON `type`、`sequence_number`、`output_index/content_index/item_id/summary_index`、嵌套 `response.id` 与所有扩展字段。状态事件和同一 item 的生命周期有顺序要求，不跨不同 item 重排。

| 类别 | 官方事件后缀 | 数据 |
| --- | --- | --- |
| Response 状态 | `queued`、`created`、`in_progress`、`completed`、`failed`、`incomplete` | `response` 对象。`queued` 等取决于模式，`completed/failed/incomplete` 分别代表完成、失败、明确不完整 |
| Item 和内容 | `output_item.added/done`、`content_part.added/done` | `item` 或 `part`，以及相关索引 |
| 文本和拒绝 | `output_text.delta/done`、`output_text.annotation.added`、`refusal.delta/done` | 增量、完整文本、引用、拒绝、可选概率等 |
| 客户端工具 | `function_call_arguments.delta/done`、`custom_tool_call_input.delta/done` | 函数参数字符串或自定义工具输入。客户端按 item/调用 ID 累积 |
| 推理和压缩 | `reasoning_summary_part.added/done`、`reasoning_summary_text.delta/done`、`reasoning_text.delta/done`、`compaction.compacting` | 摘要、推理文本和压缩进度。完整压缩结果随 item 生命周期返回 |
| 文件和搜索 | `file_search_call.in_progress/searching/completed`、`web_search_call.in_progress/searching/completed` | 工具状态与输出项关联 |
| 图像 | `image_generation_call.in_progress/generating/partial_image/completed` | 部分图像含 Base64、图像下标及可选格式字段 |
| MCP | `mcp_call_arguments.delta/done`、`mcp_call.in_progress/completed/failed`、`mcp_list_tools.in_progress/completed/failed` | 参数、调用和工具枚举状态 |
| 代码解释器 | `code_interpreter_call.in_progress/interpreting/completed`、`code_interpreter_call_code.delta/done` | 工具状态和代码数据 |
| Shell | `shell_call_command.added/delta/done`、`shell_call_output_content.delta/done` | 命令及输出字段由上游和客户端解释，网关仅中继 |
| 音频 | `audio.delta/done`、`audio.transcript.delta/done` | 音频及转录增量，启用范围需测 |
| 错误 | `error`（完整名称） | `code/message/param/sequence_number`，与 HTTP 非 2xx JSON 错误、`response.failed` 分别识别 |

Responses 由语义终态判断结果。EOF 只代表传输结束。`error` 原样传送，若随后无明确终态，按流内错误结束记账。兼容原有上游可能发的哨兵，不向 Responses 注入 Chat `[DONE]`。处理注释、空行、CRLF、分片 UTF-8、重复 `data:` 行和未知事件。

来源：[Responses 流式事件参考](https://developers.openai.com/api/reference/resources/responses/streaming-events) · [流式指南](https://developers.openai.com/api/docs/guides/streaming-responses) · [Python SDK 事件联合](https://github.com/openai/openai-python/blob/main/src/openai/types/responses/response_stream_event.py)

### OpenAI Prompt Cache

- 支持缓存的模型默认可用。完全匹配的是供应商渲染后的前缀，工具排序、Schema、推理设置、图像细节等均可能影响渲染。缓存受组织、地域、模型、机器与负载影响。相同渠道只是提高复用机会。
- 官方当前指南区分 GPT-5.6 及以后与早期模型。新模型的最小可缓存前缀是 1,024 个可见输入 token，支持显式断点和隐式消息边界。Responses 文档给出 `30m`、`12h` 最低存续时间和对应写入档。早期模型采用各自最小长度、自动边界和 `prompt_cache_retention`。GPT-6.2 把顶层 `instructions` 放在输入之后并按未缓存计费。各模型/API 配置仍须用对应模型页查证。
- `prompt_cache_key` 对早期支持模型有路由价值，新模型可用于独立计量，无法固定物理机器。网关可用显式 key 做软亲和性，即使该 key 在上游的路由作用不同。只采用官方 `usage` 作为真实读写依据。

来源：[OpenAI Prompt Caching](https://developers.openai.com/api/docs/guides/prompt-caching)

## A.4 DeepSeek 官方 API

| 项目 | Chat Completions | Responses |
| --- | --- | --- |
| 模型 | `deepseek-flash`、`deepseek-v4-pro`，能力以账号发现及探测为准 | 同左。文档示例使用官方 SDK `responses.create` |
| 请求骨架 | `model/messages`，`system/user/assistant/tool`，扩展 `latest_reminder`。工具结果用 `tool_call_id`。文档的角色集合没有 Chat `developer` | `model`、`input` 或 `instructions` 至少一项。支持字符串和 items。`instructions` 插入首个 system。`developer` 在 Flash 按 system，在 V4 Pro 按 user |
| 参数 | 文档列有 `max_tokens/stop/temperature/top_p/logprobs/top_logprobs/stream/stream_options`、`response_format`、`tools/tool_choice`、推理参数、`user_id`、`safety_check/title` 等扩展。`frequency_penalty/presence_penalty` 已标弃用。旧 OpenAI `functions`、`max_completion_tokens`、`metadata`、缓存控制等不能按名称承诺支持 | 支持 `max_output_tokens/stream/top_logprobs/tools/tool_choice` 等。`temperature` 在 thinking 模式无效。`top_p` 的生效模式和下限随模型而变。`reasoning.summary` 和 `text.verbosity` 接受但无效果 |
| 格式与工具 | `response_format.json_object` 需同时提示模型输出 JSON。函数工具及工具选择。`strict` 工具参数约束属于文档标明的 Beta 能力，渠道按验证过的路径启用。原样保留 `thinking`、`reasoning_effort` 和 `reasoning_content`。启用 tools 的 thinking 历史按指南回传，包括没有发生工具调用的历史轮次 | `text.format` 按兼容表支持。函数 item、函数结果、纯文本 reasoning、特定 `custom_tool_call`（`apply_patch`）、Flash 客户端 tool search、Pro 服务端 web search。支持 DeepSeek 自有 web 工具。`parallel_tool_calls` 被忽略且始终开启，`max_tool_calls` 被忽略。多数其他托管工具和未知 item 可能被忽略 |
| 视觉和文件 | Flash 的 `image_url` 可用 URL 或 Base64，`file` part 的 `file_id/file_data` 按对应资源类型使用。文档型文件需先经 Files API 上传解析。V4 Pro 目录标为文本输入 | Flash 支持 `input_image` 的 URL/Base64 或图像 `file_id`，也可放进工具输出。文档 `input_file.file_id` 指向预解析文件，`file_url` 不支持。音频/视频输入输出均缺支持证据 |
| 返回 | `chat.completion`，含 `id/object/created/model/choices/usage` 和供应商扩展。choice 保留 `message/finish_reason/index/logprobs`，`reasoning_content`、`server_tool_calls` 等原样。`aborted/insufficient_system_resource` 为供应商 finish reason | `response` 形状含 `id/output/status/error/incomplete_details/usage` 等，`store:false`、`previous_response_id:null`、`parallel_tool_calls:true` 为固定语义。无状态多轮由客户端重传完整所需 items，保留已产生的 reasoning/function 关联 |
| SSE | data-only，`[DONE]`。文档当前说明最后一个含非空 `finish_reason` 的 choice chunk 携带 usage，**无单独 usage-only chunk**，即使带 `stream_options.include_usage` 也使用该位置。需实测文档与部署版本一致 | 语义事件，`sequence_number` 单调，终止为 `response.completed/incomplete/failed`，**没有 `[DONE]`**。初始用量 `null`，在终态的 `response.usage` 读取。不改写推理和工具增量 |
| 用量 | `prompt_tokens/completion_tokens/total_tokens`、`prompt_cache_hit_tokens/prompt_cache_miss_tokens`，可含 `prompt_tokens_details.cached_tokens` 和推理明细。重复字段相互核对，禁止重复累加 | `input_tokens/output_tokens/total_tokens`、`input_tokens_details.cached_tokens`、`output_tokens_details.reasoning_tokens`，另有 `usage.server_tool_use` 记录已完成的计费或计数工具操作，按类型单独展示 |

DeepSeek Responses 文档事件全集为 `response.created`、`response.in_progress`、`response.output_item.added/done`、`response.content_part.added/done`、`response.reasoning_text.delta/done`、`response.output_text.delta/done`、`response.function_call_arguments.delta/done`、`response.custom_tool_call_input.delta/done`、`response.web_search_call.in_progress/searching/completed`、`response.completed/incomplete/failed`。若真实线路新增 `error` 或其他事件，保持透传。

DeepSeek Responses 兼容表声明以下请求能力会无声忽略或不生效。`previous_response_id/conversation/store/background/metadata/include/prompt/truncation/service_tier/safety_identifier/prompt_cache_key/prompt_cache_retention/context_management/stream_options`。新 OpenAI `prompt_cache_options/prompt_cache_breakpoint` 也无等价实现证据。网关在路由时排除会丢失所请求语义的渠道。DeepSeek 支持的纯文本 reasoning 与 OpenAI 加密 reasoning 的可重播性分别验证。

DeepSeek 磁盘 KV Cache 默认启用。官方当前模型指南描述独立完整前缀单元，在输入/输出末端、已识别的公共前缀、长序列固定 token 间隔写入。复用需要命中完整且已落盘的单元。写入可有延迟，回收和复用是尽力而为。Chat 优先采用报告的命中/未命中对，Responses 采用其自身用量字段。`user_id`、账号和模型可能划分缓存或限流域。非流式的前导空行和 SSE `: keep-alive` 都是 DeepSeek 支持的保活。400/422 参数错误、401 凭证错误、402 余额、429 并发/限流、500/503 服务异常按真实 HTTP 错误分类，保活不计 TTFT。

来源：[DeepSeek Chat 参考](https://api-docs.deepseek.com/api/create-chat-completion/) · [Responses 兼容表](https://api-docs.deepseek.com/guides/responses_api/) · [Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/) · [Vision](https://api-docs.deepseek.com/guides/vision/) · [文件解析](https://api-docs.deepseek.com/guides/document_parsing/) · [Context Caching](https://api-docs.deepseek.com/guides/kv_cache/) · [限流与保活](https://api-docs.deepseek.com/quick_start/rate_limit/) · [错误码](https://api-docs.deepseek.com/quick_start/error_codes/)

## A.5 OpenCode Go 独立适配器

公共目录实测返回 35 个模型。下表按该次目录的 `api` 分组，`/inference/go` 是统一前缀。保留 native `api`、`recommended_api`、`compatibility`、`capabilities` 等原始元数据。Harness 文档另声明 Go 文本模型可走另一种 OpenAI 接口，由 Console 转译。所选 API 等于下游协议时，网关可以直接发送同协议请求，转译发生在供应商侧。每个转换组合需通过实测后才能启用，特别是状态、tool choice、历史 reasoning 和多模态。

| 目录原生协议 | 完整请求路径的后半段 | 实测模型 ID |
| --- | --- | --- |
| Chat Completions | `/openai/v1/chat/completions` | `deepseek-v4.1-flash`, `deepseek-v4-pro`, `glm-5.3`, `glm-5.3-flash`, `hy3`, `hy4-preview`, `kimi-k3`, `mimo-v2.6-flash`, `mimo-v2.6-pro`, `minimax-m3.1-flash`, `beam-free`, `kimi-k3.1-pro`, `iceman-contributor-free`, `hy4`, `longcat-2.5`, `step-5`, `hy4-flash` |
| Responses | `/openai/v1/responses` | `grok-4.7`, `muse-spark-1.2-contributor`, `muse-spark-1.3-contributor`, `gpt-5.6-luna`, `gpt-6-luna` |
| Messages | `/anthropic/v1/messages` | `claude-haiku-5-5`, `minimax-m3`, `qwen3.8-max`, `qwen3.8-flash`, `qwen3.7-plus`, `qwen4-max` |
| Gemini | `/google/v1beta/models/{model}:generateContent`（另有目录的 Interactions） | `gemini-4-argon` |
| Decision | `/systemone/v1/systemone` | `jev-1.14`, `gemini-decision-1`, `gpt-6-luna-decision` |
| Embedding | `/openai/v1/embeddings` | `text-embedding-3-small`, `qwen3-embedding-8b`, `gemini-embedding-2` |

Messages、Gemini、Decision 和 Embedding 原生路径用于目录记录。前三个下游入口仍为 Chat、Responses 和 Models。Go 文本模型可配置经验证的 OpenAI 入口。`modalities.input/output` 是模型或原生接口信息。例子包括 Kimi 的视频输入、MiMo 的音频与视频输入、Muse Spark 的音频/视频/PDF 输入、Gemini 的多种输入。这只构成能力探测候选。API 变体能否表达同一内容、编码要求及是否保留语义需独立验证。公开存在亦不能证明付费账号的区域/隐私/订阅权限。

| 合约 | Go 实现依据 |
| --- | --- |
| 发现 | `object:list/data[]`。记录 `id/name/type/api/modalities/capabilities/limit/cost/go`、发现来源、时间、变更版本。保留只含最小字段的目录项为待验证。地址取所选协议的 `api.<protocol>.base_url` 并追加该协议后缀。供应商转译使用 Harness 给出的 Go 专用路径。TLS 源站与路径按渠道校验 |
| 请求 | Chat 用对应 `model/messages/...`，Responses 用 `model/input/...` 等官方 OpenAI 形状。供应商透传扩展按模型、协议证据启用。认证置换，稳定 Go session ID。优先使用已登记会话指纹。无明确会话时用已匹配的前缀谱系 ID，无谱系时分配新 ID。凭证和无关会话分别隔离 |
| 非流式 | 保留对应 Chat 或 Responses 结构，包括响应模型字段、工具、推理、模态扩展和 `usage`。目录 `api.*.compatibility` 可声明 `reasoning_content` 等别名。对有损转换、资源作用域与 ID 回放从能力表查证 |
| 流式 | 文档说明 Chat 最终 usage chunk 在 `include_usage` 下携带费用，Responses 在 `response.completed` 携带费用。按各自协议保留 chunk/事件、索引、终态和未知字段。文档未给 Go 独立的完整逐模型 SSE 事件 Schema，最终标记、终态及故障体凭流样本确认 |
| 费用 | `usage.cost`、`usage.opencode.billing_source/list_cost/estimated/allowance/tokens`。Go 限额内 `cost` 可为零，`allowance` 是当次扣减的额度金额，`list_cost` 是标价。`tokens.input` 排除 cache read/write，`output` 已含 reasoning，缓存写入可分 `cache_write_5m/cache_write_1h` 等来源字段。该口径独立校验和汇总 |
| 限额与错误 | `/v1/usage` Bearer 查询 `usage.{rolling,weekly,monthly}.{status,percent,resetsAt}`。5 小时、周、月按套餐共享且可启用超额付费。文档列缺/无效 Key 为 401、订阅等权限问题为 403；`EntitlementError` 可用 `{type:error,error:{type,message}}`。推理实际余额、限流错误、`Retry-After` 与作用域待带 Key 采样 |

刷新优先用渠道 Key 获取工作区视图。成功的目录快照才能驱动下线检测，刷新失败保留最后良好的版本并显示陈旧状态；已确认缺失的条目停止新选路，模型映射仍可审查。路由项保存协议、实际地址、能力来源、探测结果和有效期。管理员手动刷新、后台定时刷新与低成本探测共用一次发布流程。

来源：[Go 官方指南](https://opencode.ai/docs/console/go/) · [公开目录实测](https://opencode.ai/inference/go/v1/models) · [目录 Schema](https://opencode.ai/docs/console/api/models/) · [路径和转译](https://opencode.ai/docs/console/harnesses/#base-urls) · [推理与费用](https://opencode.ai/docs/console/api/inference/)

## A.6 兼容性矩阵与网关决定

**原生**表示该 API 文档有对应表达。**模型**表示取决于模型、模式或账号。**部分**表示已知有子集或语义差异。**转换**表示 Go 供应商转译或一项明确验证的字段适配。**无**表示有明确不支持或相应入口无契约。**待测**表示证据不足，相关功能不作为可用能力发布。

| 功能 | OpenAI Chat | OpenAI Responses | DeepSeek Chat | DeepSeek Responses | OpenCode Go Chat / Responses |
| --- | --- | --- | --- | --- | --- |
| 文本、非流式及 SSE | 原生，Chat chunks | 原生，语义事件 | 原生，终结 chunk 内 usage | 原生，语义事件 | 原生或转换，分别实测 |
| 角色和内容 | 原生，按 role | 原生，有序 items | 部分，Chat `developer` 无契约 | 部分，`developer` 语义依模型 | 模型或转换 |
| 图片 | 模型，`image_url` | 模型，`input_image` | Flash | Flash，支持图像工具结果 | 模型，验证所选入口 |
| 文档与 `file_id` | 模型，PDF | 模型，文件/URL/ID | Flash，解析文件 ID | Flash，解析文件 ID，文件 URL 无 | 模型，ID 和 URL 需测 |
| 音频 | 模型，`gpt-audio-1.5` 可测双向 | 待测实际模型，Schema 有部分形状 | 无已证实能力 | 无已证实能力 | 目录部分有输入，入口待测，音频输出待测 |
| 视频与图像生成 | 视频无通用契约 | 视频待测，图像生成工具模型限定 | 无已证实能力 | 无已证实能力 | 视频依模型、格式及入口，图像生成待测 |
| 函数、多轮、并行控制 | 模型 | 模型 | 模型，thinking 历史有要求 | 部分，始终允许并行 | 模型或转换，参数与 ID 待测 |
| JSON / JSON Schema | 模型，JSON mode 和 strict Schema | 模型，`text.format` | JSON mode，通用 JSON Schema 待测 | 文档支持 `text.format`，严格子集待测 | 目录有 `structured_output` 时仍验证严格语义 |
| Reasoning | 模型，`reasoning_effort` | 模型，reasoning items/summary/encrypted | 扩展 `thinking/reasoning_content` | 部分，无 summary/encrypted 等价能力 | 模型或转换，保留扩展 |
| 生成参数、`logprobs`、`prediction` | 各字段按模型 | 字段及模型限定 | 参数部分支持，thinking 有忽略和取值差异 | 部分，`top_logprobs` 与模型模式限制 | 模型或转换，各特性待验证 |
| `store`、会话与后台状态 | `store` 按 Chat 自身语义 | 原生，按项目和支持条件 | 无 Chat 状态关联契约 | 无，客户端重送历史 | 待测，不能由原生或转换入口推定 |
| Prompt Cache 控制 | 模型限定 | 模型限定 | 自动，控制字段无契约 | 自动，控制字段不支持 | 按模型和翻译路径待测 |
| 用量与缓存 | 原生字段存在时 | 原生字段存在时 | 原生，上游 hit/miss | 原生，上游 cached_tokens | 原始字段及 Go 账单字段各自归集 |

处理原则。已知会被静默忽略的有效请求字段触发能力筛选，无可用候选时返回带 `param` 的 OpenAI 风格 400。明确的 `null`、缺省与在该字段语义下等价的值单独判断，例如 `null` 的续写 ID 不构成状态引用，`store:false` 可由经验证的无状态端点满足。显式使用网关约定的 metadata 会话字段之前需启用相应策略。未知扩展按原样送到已选择的同协议入口，不能承诺上游理解。非 2xx 上游响应保留状态、语义与允许的头，网关自主生成的错误使用 `error:{message,type,param,code}`。OpenAI/DeepSeek/Go 的认证、参数、配额和超时错误均需记录上游请求 ID（若提供）。

## A.7 带凭证验证清单

| 编号 | 真实请求 | 判定依据 |
| --- | --- | --- |
| P0 | 三家列表和账号身份路径。Go 公共与已认证目录对比，验证 `/usage` 权限、区域限制、额度不足体 | 记录账号范围、模型 ID、协议、原始 HTTP 状态、脱敏错误类型。公开目录仅证明可发现 |
| P1 | 三家各自的 Chat/Responses 流式和非流式。Go 原生各取一款，并交叉验证两种转换方向 | 原始 SSE 帧顺序、协议结束条件、模型改写位置、最终用量位置、首个有效数据和 SDK 解码 |
| P2 | 多轮函数、并行控制、strict Schema、reasoning/history、拒绝与 `incomplete` | tool/response/item ID 一致，控制生效。DeepSeek Goldens 验证最后 choice 携带 usage 与 `developer` 差异 |
| P3 | OpenAI 同项目两把 Key、跨项目、`store:false`、有效/过期 Response、conversation、诊断比较 ID。Go 两种入口重复该组；DeepSeek 验证忽略行为 | 可安全使用的资源域、续写能力、相同模型/不同模型行为与切换边界。失败信息可区分 |
| P4 | 图片 URL 与 Base64，支持模型的 PDF/文件 ID/URL、音频输入输出，Go 的音视频样本和原生/转换差异 | 按模型和 API 打标。验证文件无法换账号、事件里 Base64 传递与耗时。使用无敏感内容的小文件 |
| P5 | 每家重复可缓存前缀并更改尾部和账号，分别记录命中/未命中/未知、写入字段和真实 token。Go 核对 `opencode.tokens`、费用、额度 | 缓存字段数值、定义和覆盖率。命中为观测值，门槛只要求忠实统计 |
| P6 | 捕获认证/限额/非法参数、连接失败、流中断和取消。测试样本与受控上游故障注入联合使用 | 探测分类、提前/已承诺输出边界、保活不计 TTFT。上游计算是否因关闭连接停止，若供应商无法证明则保持未知 |

来源：[OpenAI 错误说明](https://developers.openai.com/api/docs/guides/error-codes) · [DeepSeek 错误说明](https://api-docs.deepseek.com/quick_start/error_codes/) · [OpenCode Go 额度与错误](https://opencode.ai/docs/console/go/#usage)
