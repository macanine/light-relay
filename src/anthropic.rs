//! Anthropic Messages ingress (`POST /v1/messages`). Requests are translated to Chat Completions
//! and sent through the regular forwarding path, so routing, failover, affinity, limits and
//! logging behave exactly as for OpenAI clients; responses are translated back, including SSE.

use std::sync::Arc;

use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{Request, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::StreamExt;
use serde_json::{json, Map, Value};

use crate::{
    protocol::{Frame, Frames},
    proxy::{self, Origin},
    types::Api,
    App,
};

/// Anthropic-shaped error body.
fn error(status: StatusCode, message: &str) -> Response {
    let kind = match status.as_u16() {
        400 | 413 | 415 => "invalid_request_error",
        401 => "authentication_error",
        403 => "permission_error",
        404 => "not_found_error",
        429 => "rate_limit_error",
        503 | 529 => "overloaded_error",
        _ => "api_error",
    };
    (status, Json(json!({"type": "error", "error": {"type": kind, "message": message}}))).into_response()
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn image_part(block: &Value) -> Option<Value> {
    let source = &block["source"];
    let url = match source["type"].as_str()? {
        "base64" => format!(
            "data:{};base64,{}",
            source["media_type"].as_str()?,
            source["data"].as_str()?
        ),
        "url" => source["url"].as_str()?.to_owned(),
        _ => return None,
    };
    Some(json!({"type": "image_url", "image_url": {"url": url}}))
}

/// Translates an Anthropic Messages request body into a Chat Completions body.
pub(crate) fn to_chat(body: &Value) -> Result<Value, &'static str> {
    let model = body["model"].as_str().filter(|model| !model.is_empty()).ok_or("model is required")?;
    let mut messages = Vec::new();
    let system = text_of(&body["system"]);
    if !system.is_empty() {
        messages.push(json!({"role": "system", "content": system}));
    }
    for message in body["messages"].as_array().ok_or("messages must be an array")? {
        let role = message["role"].as_str().ok_or("message role is required")?;
        if !matches!(role, "user" | "assistant") {
            return Err("message role must be user or assistant");
        }
        let blocks = match &message["content"] {
            Value::String(text) => vec![json!({"type": "text", "text": text})],
            Value::Array(blocks) => blocks.clone(),
            _ => return Err("message content must be a string or an array"),
        };
        let mut parts = Vec::new();
        let mut tool_calls = Vec::new();
        for block in &blocks {
            match block["type"].as_str() {
                Some("text") => parts.push(json!({"type": "text", "text": block["text"]})),
                Some("image") => parts.extend(image_part(block)),
                Some("tool_use") => tool_calls.push(json!({
                    "id": block["id"],
                    "type": "function",
                    "function": {
                        "name": block["name"],
                        "arguments": serde_json::to_string(&block["input"]).unwrap_or_else(|_| "{}".into()),
                    },
                })),
                // Tool results become their own `tool` messages, ahead of any accompanying text.
                Some("tool_result") => {
                    let mut content = text_of(&block["content"]);
                    if block["is_error"] == true && !content.starts_with("Error") {
                        content = format!("Error: {content}");
                    }
                    messages.push(json!({"role": "tool", "tool_call_id": block["tool_use_id"], "content": content}));
                }
                // Reasoning traces from earlier turns are not replayable across providers.
                Some("thinking" | "redacted_thinking") => {}
                _ => {}
            }
        }
        if role == "assistant" {
            let text: Vec<&str> = parts.iter().filter_map(|part| part["text"].as_str()).collect();
            let mut out = json!({"role": "assistant", "content": if text.is_empty() { Value::Null } else { json!(text.join("")) }});
            if !tool_calls.is_empty() {
                out["tool_calls"] = json!(tool_calls);
            }
            if !text.is_empty() || !tool_calls.is_empty() {
                messages.push(out);
            }
        } else if !parts.is_empty() {
            let only_text = parts.iter().all(|part| part["type"] == "text");
            let content = if only_text {
                json!(parts.iter().filter_map(|part| part["text"].as_str()).collect::<Vec<_>>().join("\n"))
            } else {
                json!(parts)
            };
            messages.push(json!({"role": "user", "content": content}));
        }
    }
    let mut chat = json!({"model": model, "messages": messages});
    if let Some(max) = body["max_tokens"].as_u64() {
        chat["max_tokens"] = json!(max);
    }
    for field in ["temperature", "top_p"] {
        if body[field].is_number() {
            chat[field] = body[field].clone();
        }
    }
    if let Some(stop) = body["stop_sequences"].as_array().filter(|stop| !stop.is_empty()) {
        chat["stop"] = json!(stop);
    }
    if body["stream"] == true {
        chat["stream"] = json!(true);
        chat["stream_options"] = json!({"include_usage": true});
    }
    // Only client-defined tools translate; Anthropic server tools (web search etc.) have no equivalent.
    let tools: Vec<Value> = body["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|tool| tool["input_schema"].is_object())
        .map(|tool| {
            json!({"type": "function", "function": {
                "name": tool["name"],
                "description": tool["description"],
                "parameters": tool["input_schema"],
            }})
        })
        .collect();
    if !tools.is_empty() {
        chat["tools"] = json!(tools);
        let choice = &body["tool_choice"];
        match choice["type"].as_str() {
            Some("any") => chat["tool_choice"] = json!("required"),
            Some("none") => chat["tool_choice"] = json!("none"),
            Some("tool") => chat["tool_choice"] = json!({"type": "function", "function": {"name": choice["name"]}}),
            _ => {}
        }
        if choice["disable_parallel_tool_use"] == true {
            chat["parallel_tool_calls"] = json!(false);
        }
    }
    Ok(chat)
}

fn stop_reason(finish: Option<&str>) -> &'static str {
    match finish {
        Some("length") => "max_tokens",
        Some("tool_calls" | "function_call") => "tool_use",
        _ => "end_turn",
    }
}

fn usage(chat: &Value) -> Value {
    let prompt = chat["prompt_tokens"].as_u64().unwrap_or(0);
    let cached = chat["prompt_tokens_details"]["cached_tokens"]
        .as_u64()
        .or_else(|| chat["prompt_cache_hit_tokens"].as_u64())
        .unwrap_or(0);
    json!({
        "input_tokens": prompt.saturating_sub(cached),
        "cache_read_input_tokens": cached,
        "cache_creation_input_tokens": 0,
        "output_tokens": chat["completion_tokens"].as_u64().unwrap_or(0),
    })
}

/// Translates a non-streaming chat completion into an Anthropic message.
pub(crate) fn from_chat(chat: &Value, model: &str) -> Value {
    let choice = &chat["choices"][0];
    let message = &choice["message"];
    let mut content = Vec::new();
    if let Some(text) = message["content"].as_str().filter(|text| !text.is_empty()) {
        content.push(json!({"type": "text", "text": text}));
    }
    for call in message["tool_calls"].as_array().into_iter().flatten() {
        let arguments = call["function"]["arguments"].as_str().unwrap_or("{}");
        content.push(json!({
            "type": "tool_use",
            "id": call["id"],
            "name": call["function"]["name"],
            "input": serde_json::from_str::<Value>(arguments).unwrap_or_else(|_| json!({})),
        }));
    }
    json!({
        "id": format!("msg_{}", chat["id"].as_str().unwrap_or("relay")),
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": content,
        "stop_reason": stop_reason(choice["finish_reason"].as_str()),
        "stop_sequence": null,
        "usage": usage(&chat["usage"]),
    })
}

/// Incremental translation of chat completion chunks into Anthropic stream events.
#[derive(Default)]
pub(crate) struct StreamState {
    started: bool,
    /// Index and kind of the open content block.
    open: Option<(usize, BlockKind)>,
    next_index: usize,
    /// Chat tool-call index -> Anthropic content block index.
    tools: Vec<(u64, usize)>,
    finish: Option<String>,
    usage: Value,
}

#[derive(Clone, Copy, PartialEq)]
enum BlockKind {
    Text,
    Tool,
}

fn event(name: &str, data: Value) -> Bytes {
    Bytes::from(format!("event: {name}\ndata: {data}\n\n"))
}

impl StreamState {
    fn start(&mut self, out: &mut Vec<Bytes>, id: &str, model: &str) {
        if self.started {
            return;
        }
        self.started = true;
        out.push(event("message_start", json!({"type": "message_start", "message": {
            "id": format!("msg_{id}"), "type": "message", "role": "assistant", "model": model,
            "content": [], "stop_reason": null, "stop_sequence": null,
            "usage": {"input_tokens": 0, "output_tokens": 0},
        }})));
    }

    fn close(&mut self, out: &mut Vec<Bytes>) {
        if let Some((index, _)) = self.open.take() {
            out.push(event("content_block_stop", json!({"type": "content_block_stop", "index": index})));
        }
    }

    fn open(&mut self, out: &mut Vec<Bytes>, kind: BlockKind, block: Value) -> usize {
        self.close(out);
        let index = self.next_index;
        self.next_index += 1;
        self.open = Some((index, kind));
        out.push(event("content_block_start", json!({"type": "content_block_start", "index": index, "content_block": block})));
        index
    }

    pub(crate) fn chunk(&mut self, chunk: &Value, model: &str) -> Vec<Bytes> {
        let mut out = Vec::new();
        self.start(&mut out, chunk["id"].as_str().unwrap_or("relay"), model);
        if chunk["usage"].is_object() {
            self.usage = usage(&chunk["usage"]);
        }
        let Some(choice) = chunk["choices"].get(0) else {
            return out;
        };
        let delta = &choice["delta"];
        if let Some(text) = delta["content"].as_str().filter(|text| !text.is_empty()) {
            let index = match self.open {
                Some((index, BlockKind::Text)) => index,
                _ => self.open(&mut out, BlockKind::Text, json!({"type": "text", "text": ""})),
            };
            out.push(event("content_block_delta", json!({"type": "content_block_delta", "index": index,
                "delta": {"type": "text_delta", "text": text}})));
        }
        for call in delta["tool_calls"].as_array().into_iter().flatten() {
            let tool_index = call["index"].as_u64().unwrap_or(0);
            let index = match self.tools.iter().find(|(chat, _)| *chat == tool_index) {
                Some((_, index)) => *index,
                None => {
                    let index = self.open(&mut out, BlockKind::Tool, json!({"type": "tool_use",
                        "id": call["id"], "name": call["function"]["name"], "input": {}}));
                    self.tools.push((tool_index, index));
                    index
                }
            };
            if let Some(arguments) = call["function"]["arguments"].as_str().filter(|args| !args.is_empty()) {
                out.push(event("content_block_delta", json!({"type": "content_block_delta", "index": index,
                    "delta": {"type": "input_json_delta", "partial_json": arguments}})));
            }
        }
        if let Some(finish) = choice["finish_reason"].as_str() {
            self.finish = Some(finish.to_owned());
        }
        out
    }

    pub(crate) fn finish(&mut self, model: &str) -> Vec<Bytes> {
        let mut out = Vec::new();
        self.start(&mut out, "relay", model);
        self.close(&mut out);
        let usage = if self.usage.is_object() { self.usage.clone() } else { json!({"output_tokens": 0}) };
        out.push(event("message_delta", json!({"type": "message_delta",
            "delta": {"stop_reason": stop_reason(self.finish.as_deref()), "stop_sequence": null},
            "usage": usage})));
        out.push(event("message_stop", json!({"type": "message_stop"})));
        out
    }
}

fn session_header(body: &Value) -> Option<HeaderValue> {
    // Claude Code sends `metadata.user_id` with a per-session suffix; use it for session affinity.
    body["metadata"]["user_id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 512)
        .and_then(|id| HeaderValue::from_str(id).ok())
}

pub(crate) async fn messages(State(app): State<Arc<App>>, request: Request) -> Response {
    let (mut parts, body) = request.into_parts();
    let Ok(raw) = to_bytes(body, app.body_limit()).await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "Request body exceeds the gateway limit");
    };
    let Ok(body) = serde_json::from_slice::<Value>(&raw) else {
        return error(StatusCode::BAD_REQUEST, "Expected a valid JSON object");
    };
    let chat = match to_chat(&body) {
        Ok(chat) => chat,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let model = body["model"].as_str().unwrap_or_default().to_owned();
    let stream = body["stream"] == true;
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.remove(header::CONTENT_ENCODING);
    if let Some(session) = session_header(&body) {
        parts.headers.insert("x-session-id", session);
    }
    let encoded = serde_json::to_vec(&chat).unwrap_or_default();
    let response = proxy::forward(app, Request::from_parts(parts, Body::from(encoded)), Api::Chat, Origin::Anthropic).await;
    let (head, body) = response.into_parts();
    if !head.status.is_success() {
        let bytes = to_bytes(body, 256 * 1024).await.unwrap_or_default();
        let parsed: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        let message = parsed["error"]["message"].as_str().unwrap_or("Upstream request failed");
        let mut translated = error(head.status, message);
        if let Some(retry) = head.headers.get(header::RETRY_AFTER) {
            translated.headers_mut().insert(header::RETRY_AFTER, retry.clone());
        }
        return translated;
    }
    if !stream {
        let Ok(bytes) = to_bytes(body, 64 * 1024 * 1024).await else {
            return error(StatusCode::BAD_GATEWAY, "Upstream response was incomplete");
        };
        let Ok(chat) = serde_json::from_slice::<Value>(&bytes) else {
            return error(StatusCode::BAD_GATEWAY, "Upstream response was not valid JSON");
        };
        return Json(from_chat(&chat, &model)).into_response();
    }
    let mut upstream = body.into_data_stream();
    let events = async_stream::stream! {
        let mut frames = Frames::default();
        let mut state = StreamState::default();
        let mut failed = false;
        'read: while let Some(part) = upstream.next().await {
            let Ok(part) = part else { failed = true; break };
            if frames.push(part).is_err() { failed = true; break }
            while let Some(raw) = frames.next() {
                let frame = Frame::parse(&raw);
                if frame.done { break 'read; }
                if let Some(payload) = frame.payload {
                    for bytes in state.chunk(&payload, &model) {
                        yield Ok::<Bytes, std::io::Error>(bytes);
                    }
                }
            }
        }
        if failed {
            yield Ok(event("error", json!({"type": "error", "error": {"type": "api_error", "message": "Upstream stream was interrupted"}})));
        } else {
            for bytes in state.finish(&model) {
                yield Ok(bytes);
            }
        }
    };
    let mut response = Response::new(Body::from_stream(events));
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache, no-transform"));
    headers.insert("x-accel-buffering", HeaderValue::from_static("no"));
    if let Some(id) = head.headers.get("x-gateway-request-id") {
        headers.insert("x-gateway-request-id", id.clone());
    }
    response
}

/// Rough token estimate (about four characters per token) so clients that budget context with
/// `count_tokens` keep working; upstream OpenAI-compatible APIs have no equivalent endpoint.
pub(crate) async fn count_tokens(State(app): State<Arc<App>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    if !proxy::authenticated(&app, &parts.headers) {
        return error(StatusCode::UNAUTHORIZED, "A valid gateway API key is required");
    }
    let Ok(raw) = to_bytes(body, app.body_limit()).await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "Request body exceeds the gateway limit");
    };
    let Ok(body) = serde_json::from_slice::<Value>(&raw) else {
        return error(StatusCode::BAD_REQUEST, "Expected a valid JSON object");
    };
    let mut counted = Map::new();
    for field in ["system", "messages", "tools"] {
        counted.insert(field.into(), body[field].clone());
    }
    let characters = Value::Object(counted).to_string().chars().count();
    Json(json!({"input_tokens": characters.div_ceil(4)})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_translate_system_tools_images_and_tool_results() {
        let chat = to_chat(&json!({
            "model": "m", "max_tokens": 100, "stream": true, "stop_sequences": ["END"],
            "system": [{"type": "text", "text": "be brief"}],
            "tools": [{"name": "read", "description": "read file", "input_schema": {"type": "object"}},
                      {"type": "web_search_20250305", "name": "web_search"}],
            "tool_choice": {"type": "any"},
            "messages": [
                {"role": "user", "content": [
                    {"type": "text", "text": "look"},
                    {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAA"}}]},
                {"role": "assistant", "content": [
                    {"type": "thinking", "thinking": "hmm"},
                    {"type": "text", "text": "reading"},
                    {"type": "tool_use", "id": "t1", "name": "read", "input": {"path": "a"}}]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "text", "text": "data"}]},
                    {"type": "text", "text": "thanks"}]},
            ],
        }))
        .unwrap();
        let messages = chat["messages"].as_array().unwrap();
        assert_eq!(messages[0], json!({"role": "system", "content": "be brief"}));
        assert_eq!(messages[1]["content"][1]["image_url"]["url"], "data:image/png;base64,AAA");
        assert_eq!(messages[2]["content"], "reading");
        assert_eq!(messages[2]["tool_calls"][0]["function"]["arguments"], r#"{"path":"a"}"#);
        assert_eq!(messages[3], json!({"role": "tool", "tool_call_id": "t1", "content": "data"}));
        assert_eq!(messages[4], json!({"role": "user", "content": "thanks"}));
        assert_eq!(chat["tools"].as_array().unwrap().len(), 1, "server tools are dropped");
        assert_eq!(chat["tool_choice"], "required");
        assert_eq!(chat["stop"], json!(["END"]));
        assert_eq!(chat["stream_options"]["include_usage"], true);
    }

    #[test]
    fn completions_translate_text_tool_calls_and_usage() {
        let message = from_chat(&json!({
            "id": "c1",
            "choices": [{"finish_reason": "tool_calls", "message": {"content": "ok",
                "tool_calls": [{"id": "t", "function": {"name": "f", "arguments": "{\"a\":1}"}}]}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 3, "prompt_tokens_details": {"cached_tokens": 4}},
        }), "claude-x");
        assert_eq!(message["model"], "claude-x");
        assert_eq!(message["stop_reason"], "tool_use");
        assert_eq!(message["content"][1]["input"], json!({"a": 1}));
        assert_eq!(message["usage"], json!({"input_tokens": 6, "cache_read_input_tokens": 4,
            "cache_creation_input_tokens": 0, "output_tokens": 3}));
    }

    #[test]
    fn stream_chunks_become_ordered_anthropic_events() {
        let mut state = StreamState::default();
        let mut events = Vec::new();
        for chunk in [
            json!({"id": "c", "choices": [{"delta": {"content": "Hi"}}]}),
            json!({"id": "c", "choices": [{"delta": {"tool_calls": [{"index": 0, "id": "t", "function": {"name": "f", "arguments": "{\"a\""}}]}}]}),
            json!({"id": "c", "choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": ":1}"}}]}, "finish_reason": "tool_calls"}]}),
            json!({"id": "c", "choices": [], "usage": {"prompt_tokens": 5, "completion_tokens": 2}}),
        ] {
            events.extend(state.chunk(&chunk, "m"));
        }
        events.extend(state.finish("m"));
        let names: Vec<String> = events
            .iter()
            .map(|bytes| String::from_utf8_lossy(bytes).lines().next().unwrap().trim_start_matches("event: ").to_owned())
            .collect();
        assert_eq!(names, ["message_start", "content_block_start", "content_block_delta", "content_block_stop",
            "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
            "message_delta", "message_stop"]);
        let delta = String::from_utf8_lossy(&events[8]).into_owned();
        assert!(delta.contains("\"stop_reason\":\"tool_use\"") && delta.contains("\"output_tokens\":2"));
    }
}
