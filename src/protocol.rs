use std::ops::Range;

use bytes::{Bytes, BytesMut};
use serde_json::Value;

use crate::types::Api;

pub(crate) const STREAM_FRAME_LIMIT: usize = 32 * 1024 * 1024;

pub(crate) fn parse_request(bytes: &[u8]) -> serde_json::Result<Value> {
    use serde::de::{Deserializer, Error, MapAccess, Visitor};

    struct RequestObject;
    impl<'de> Visitor<'de> for RequestObject {
        type Value = Value;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a JSON object with unique top-level fields")
        }

        fn visit_map<M: MapAccess<'de>>(self, mut entries: M) -> Result<Value, M::Error> {
            let mut values = serde_json::Map::new();
            while let Some((name, value)) = entries.next_entry::<String, Value>()? {
                if values.insert(name, value).is_some() {
                    return Err(M::Error::custom("duplicate top-level field"));
                }
            }
            Ok(Value::Object(values))
        }
    }

    let mut parser = serde_json::Deserializer::from_slice(bytes);
    let body = (&mut parser).deserialize_map(RequestObject)?;
    parser.end()?;
    Ok(body)
}

pub(crate) fn request_parts(
    original: &Bytes,
    model: &str,
    upstream: &str,
) -> (reqwest::Body, usize) {
    if model == upstream {
        return (reqwest::Body::from(original.clone()), original.len());
    }
    let Some(span) = field(original, b"model") else {
        return (reqwest::Body::from(original.clone()), original.len());
    };
    let replacement = Bytes::from(serde_json::to_vec(upstream).expect("string serialization"));
    let len = original.len() - span.len() + replacement.len();
    let parts = [
        original.slice(..span.start),
        replacement,
        original.slice(span.end..),
    ];
    (
        reqwest::Body::wrap_stream(futures_util::stream::iter(
            parts.map(Ok::<_, std::convert::Infallible>),
        )),
        len,
    )
}

fn ws(input: &[u8], mut index: usize) -> usize {
    while input.get(index).is_some_and(u8::is_ascii_whitespace) {
        index += 1;
    }
    index
}

fn quoted(input: &[u8], mut index: usize) -> Option<usize> {
    index += 1;
    while let Some(byte) = input.get(index) {
        match byte {
            b'"' => return Some(index + 1),
            b'\\' => index += 2,
            _ => index += 1,
        }
    }
    None
}

fn end_value(input: &[u8], mut index: usize) -> Option<usize> {
    match input.get(index)? {
        b'"' => quoted(input, index),
        b'{' | b'[' => {
            let mut depth = 0usize;
            while let Some(byte) = input.get(index) {
                match byte {
                    b'{' | b'[' => depth += 1,
                    b'}' | b']' => {
                        depth -= 1;
                        if depth == 0 {
                            return Some(index + 1);
                        }
                    }
                    b'"' => {
                        index = quoted(input, index)?;
                        continue;
                    }
                    _ => {}
                }
                index += 1;
            }
            None
        }
        _ => {
            while input.get(index).is_some_and(|byte| {
                !matches!(byte, b',' | b'}' | b']') && !byte.is_ascii_whitespace()
            }) {
                index += 1;
            }
            Some(index)
        }
    }
}

fn field(input: &[u8], name: &[u8]) -> Option<Range<usize>> {
    let mut index = ws(input, 0);
    if input.get(index) != Some(&b'{') {
        return None;
    }
    index = ws(input, index + 1);
    while input.get(index) == Some(&b'"') {
        let key_end = quoted(input, index)?;
        let key = &input[index + 1..key_end - 1];
        let has_key = key == name
            || key.contains(&b'\\')
                && serde_json::from_slice::<String>(&input[index..key_end])
                    .ok()
                    .is_some_and(|key| key.as_bytes() == name);
        let colon = ws(input, key_end);
        let start = ws(input, colon + 1);
        let end = end_value(input, start)?;
        if has_key {
            return Some(start..end);
        }
        index = ws(input, end);
        if input.get(index) != Some(&b',') {
            break;
        }
        index = ws(input, index + 1);
    }
    None
}

fn model_span(input: &[u8], api: Api, nested: bool) -> Option<Range<usize>> {
    if api == Api::Responses && nested {
        let outer = field(input, b"response")?;
        let inner = field(&input[outer.clone()], b"model")?;
        return Some(outer.start + inner.start..outer.start + inner.end);
    }
    field(input, b"model")
}

pub(crate) fn rewrite_response(bytes: Bytes, api: Api, public_model: &str) -> Bytes {
    model_span(&bytes, api, false)
        .map_or_else(|| bytes.clone(), |span| replace(&bytes, span, public_model))
}

fn replace(input: &[u8], span: Range<usize>, model: &str) -> Bytes {
    let value = serde_json::to_vec(model).expect("string serialization");
    let mut output = BytesMut::with_capacity(input.len() - span.len() + value.len());
    output.extend_from_slice(&input[..span.start]);
    output.extend_from_slice(&value);
    output.extend_from_slice(&input[span.end..]);
    output.freeze()
}

#[derive(Default)]
pub(crate) struct Frames {
    buffer: BytesMut,
    chunk: Bytes,
    scanned: usize,
    line_start: usize,
}

impl Frames {
    pub fn push(&mut self, data: Bytes) -> std::io::Result<()> {
        let pending = self.buffer.len() + self.chunk.len();
        if pending.saturating_add(data.len()) > STREAM_FRAME_LIMIT {
            return Err(std::io::Error::other(
                "upstream SSE frame exceeds gateway limit",
            ));
        }
        if pending == 0 {
            self.chunk = data;
        } else {
            // Only copy when an event spans network chunks.
            if !self.chunk.is_empty() {
                self.buffer.extend_from_slice(&std::mem::take(&mut self.chunk));
            }
            self.buffer.extend_from_slice(&data);
        }
        Ok(())
    }

    pub fn next(&mut self) -> Option<Bytes> {
        let input = if self.chunk.is_empty() { &self.buffer[..] } else { &self.chunk[..] };
        while self.scanned < input.len() {
            let at = self.scanned;
            let byte = input[at];
            if byte == b'\r' && at + 1 == input.len() {
                return None;
            }
            self.scanned += 1;
            if !matches!(byte, b'\r' | b'\n') {
                continue;
            }
            if byte == b'\r' && input.get(at + 1) == Some(&b'\n') {
                self.scanned += 1;
            }
            if at == self.line_start {
                let frame = if self.chunk.is_empty() {
                    self.buffer.split_to(self.scanned).freeze()
                } else {
                    self.chunk.split_to(self.scanned)
                };
                self.scanned = 0;
                self.line_start = 0;
                return Some(frame);
            }
            self.line_start = self.scanned;
        }
        None
    }

    pub fn tail(&mut self) -> Bytes {
        if self.chunk.is_empty() {
            self.buffer.split().freeze()
        } else {
            std::mem::take(&mut self.chunk)
        }
    }
}

pub(crate) struct Frame {
    pub payload: Option<Value>,
    pub done: bool,
    ranges: Vec<Range<usize>>,
}

impl Frame {
    pub fn parse(bytes: &[u8]) -> Self {
        let mut ranges = Vec::new();
        let mut start = 0;
        for line in bytes.split_inclusive(|byte| matches!(byte, b'\r' | b'\n')) {
            let length = line
                .strip_suffix(b"\n")
                .or_else(|| line.strip_suffix(b"\r"))
                .unwrap_or(line)
                .len();
            let line_data = &line[..length];
            if let Some(value) = line_data.strip_prefix(b"data:") {
                let padding = usize::from(value.first() == Some(&b' '));
                ranges.push(start + 5 + padding..start + length);
            }
            start += line.len();
        }
        let mut joined = Vec::new();
        let data = match ranges.as_slice() {
            [] => b"".as_slice(),
            [range] => &bytes[range.clone()],
            _ => {
                for (index, range) in ranges.iter().enumerate() {
                    if index > 0 {
                        joined.push(b'\n');
                    }
                    joined.extend_from_slice(&bytes[range.clone()]);
                }
                &joined
            }
        };
        Self {
            payload: serde_json::from_slice(data).ok(),
            done: data == b"[DONE]",
            ranges,
        }
    }

    pub fn rewrite(&self, source: Bytes, api: Api, public_model: &str) -> Bytes {
        let Some(payload) = &self.payload else {
            return source;
        };
        let parent = if api == Api::Chat {
            Some(payload)
        } else {
            payload.get("response")
        };
        if !parent
            .and_then(|value| value.get("model"))
            .is_some_and(Value::is_string)
        {
            return source;
        }
        let data_start = self.ranges[0].start;
        if self.ranges.len() == 1 {
            let Some(range) =
                model_span(&source[self.ranges[0].clone()], api, api == Api::Responses)
            else {
                return source;
            };
            return replace(
                &source,
                data_start + range.start..data_start + range.end,
                public_model,
            );
        }
        let mut joined = Vec::new();
        for (index, range) in self.ranges.iter().enumerate() {
            if index != 0 {
                joined.push(b'\n');
            }
            joined.extend_from_slice(&source[range.clone()]);
        }
        let Some(model) = model_span(&joined, api, api == Api::Responses) else {
            return source;
        };
        let mut offset = 0;
        for range in &self.ranges {
            if model.start >= offset && model.end <= offset + range.len() {
                return replace(
                    &source,
                    range.start + model.start - offset..range.start + model.end - offset,
                    public_model,
                );
            }
            offset += range.len() + 1;
        }
        source
    }
}

pub(crate) fn effective_data(api: Api, payload: &Value) -> bool {
    fn text(value: &Value) -> bool {
        value.as_str().is_some_and(|value| !value.is_empty())
    }
    if api == Api::Chat {
        return payload["choices"].as_array().is_some_and(|choices| {
            choices.iter().any(|choice| {
                let delta = &choice["delta"];
                ["content", "refusal", "reasoning_content", "reasoning"]
                    .iter()
                    .any(|key| text(&delta[*key]))
                    || delta["tool_calls"]
                        .as_array()
                        .is_some_and(|calls| !calls.is_empty())
                    || delta["function_call"].is_object()
                    || text(&delta["audio"]["data"])
                    || text(&delta["audio"]["transcript"])
            })
        });
    }
    let kind = payload["type"].as_str().unwrap_or_default();
    (kind.ends_with(".delta") && (text(&payload["delta"]) || payload["delta"].is_object()))
        || kind == "response.image_generation_call.partial_image"
            && text(&payload["partial_image_b64"])
        || kind == "response.output_item.added"
            && matches!(
                payload["item"]["type"].as_str(),
                Some("function_call" | "custom_tool_call")
            )
}

pub(crate) fn visible_text(api: Api, payload: &Value) -> bool {
    let nonempty = |value: &Value| value.as_str().is_some_and(|text| !text.is_empty());
    match api {
        Api::Chat => payload["choices"].as_array().is_some_and(|choices| {
            choices.iter().any(|choice| nonempty(&choice["delta"]["content"]))
        }),
        Api::Responses => payload["type"] == "response.output_text.delta" && nonempty(&payload["delta"]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragmented_events_preserve_fields_and_rewrite_nested_model() {
        let bytes = b": ping\r\n\r\nevent: response.created\r\ndata: {\"type\":\"response.created\",\r\ndata: \"response\":{\"model\":\"up\",\"text\":\"up\"}}\r\n\r\n";
        let mut frames = Frames::default();
        let mut seen = Vec::new();
        for byte in bytes {
            frames.push(Bytes::copy_from_slice(&[*byte])).unwrap();
            while let Some(raw) = frames.next() {
                seen.push(Frame::parse(&raw).rewrite(raw, Api::Responses, "down"));
            }
        }
        assert_eq!(seen[0], Bytes::from_static(b": ping\r\n\r\n"));
        assert_eq!(seen[1], Bytes::from_static(b"event: response.created\r\ndata: {\"type\":\"response.created\",\r\ndata: \"response\":{\"model\":\"down\",\"text\":\"up\"}}\r\n\r\n"));
    }

    #[test]
    fn complete_sse_frames_and_partial_tail_keep_their_boundaries() {
        let mut frames = Frames::default();
        frames.push(Bytes::from_static(b": ready\n\ndata: one\n\ndata: tw")).unwrap();
        assert_eq!(frames.next().unwrap(), b": ready\n\n".as_slice());
        assert_eq!(frames.next().unwrap(), b"data: one\n\n".as_slice());
        assert!(frames.next().is_none());
        frames.push(Bytes::from_static(b"o\n\ndata: partial")).unwrap();
        assert_eq!(frames.next().unwrap(), b"data: two\n\n".as_slice());
        assert_eq!(frames.tail(), b"data: partial".as_slice());
    }

    #[test]
    fn role_only_chunks_and_usage_do_not_count_as_first_model_data() {
        assert!(!effective_data(
            Api::Chat,
            &serde_json::json!({"choices":[{"delta":{"role":"assistant"}}]})
        ));
        assert!(effective_data(
            Api::Responses,
            &serde_json::json!({"type":"response.function_call_arguments.delta","delta":"{}"})
        ));
        let reasoning = serde_json::json!({"choices":[{"delta":{"reasoning_content":"internal"}}]});
        assert!(effective_data(Api::Chat, &reasoning));
        assert!(!visible_text(Api::Chat, &reasoning));
        assert!(visible_text(Api::Chat, &serde_json::json!({"choices":[{"delta":{"content":"OK"}}]})));
    }
}
