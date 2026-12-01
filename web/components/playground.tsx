"use client";

import { Eraser, History, ScrollText, Send, Square } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { adminPath, errorMessage, useCsrf, useResource } from "../lib/api";
import { formatMs, formatNumber, query } from "../lib/types";
import type { ModelRoute } from "../lib/types";
import { Badge, Button, Card, Empty, ErrorBox, Field, Input, Panel, PanelLink, Switch, Textarea, cn } from "./ui";

type Message = { role: "user" | "assistant"; content: string; reasoning?: string };
type Run = {
  requestId?: string;
  ttftMs?: number;
  elapsedMs?: number;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  status?: number;
};

/** Reads an OpenAI chat SSE stream, calling `onChunk` for each parsed `data:` payload. */
async function readChatStream(body: ReadableStream<Uint8Array>, onChunk: (chunk: Record<string, unknown>) => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary;
    while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, "");
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data || data === "[DONE]") continue;
      try {
        onChunk(JSON.parse(data));
      } catch {
        // Ignore keep-alive comments and partial frames.
      }
    }
  }
}

export function Playground() {
  const csrf = useCsrf();
  const routes = useResource<ModelRoute[]>("/models");
  const modelOptions = useMemo(
    () => [...new Set((routes.data ?? []).filter((route) => route.enabled && !route.model.includes("*")).map((route) => route.model))].sort(),
    [routes.data],
  );
  const [model, setModel] = useState("");
  const [system, setSystem] = useState("");
  const [input, setInput] = useState("");
  const [temperature, setTemperature] = useState("");
  const [maxTokens, setMaxTokens] = useState("");
  const [stream, setStream] = useState(true);
  const [messages, setMessages] = useState<Message[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [run, setRun] = useState<Run>();
  const controller = useRef<AbortController | undefined>(undefined);
  const chosenModel = model || modelOptions[0] || "";

  function updateLast(change: (message: Message) => Message) {
    setMessages((previous) => [...previous.slice(0, -1), change(previous[previous.length - 1])]);
  }

  async function send() {
    const text = input.trim();
    if (!text || !chosenModel || busy) return;
    const history: Message[] = [...messages, { role: "user", content: text }];
    setMessages([...history, { role: "assistant", content: "" }]);
    setInput("");
    setError("");
    setBusy(true);
    const abort = new AbortController();
    controller.current = abort;
    const started = performance.now();
    const current: Run = {};
    setRun(current);
    const body: Record<string, unknown> = {
      model: chosenModel,
      stream,
      messages: [
        ...(system.trim() ? [{ role: "system", content: system.trim() }] : []),
        ...history.map(({ role, content }) => ({ role, content })),
      ],
    };
    if (stream) body.stream_options = { include_usage: true };
    if (temperature.trim()) body.temperature = Number(temperature);
    if (maxTokens.trim()) body.max_tokens = Number(maxTokens);
    try {
      const headers = new Headers({ "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json" });
      if (csrf) headers.set("X-CSRF-Token", csrf);
      const response = await fetch(`${adminPath}/playground/chat`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers,
        body: JSON.stringify(body),
        signal: abort.signal,
      });
      current.requestId = response.headers.get("x-gateway-request-id") ?? undefined;
      current.status = response.status;
      if (!response.ok) {
        const payload = await response.json().catch(() => undefined);
        throw new Error(payload?.error?.message ?? payload?.error ?? `请求失败（HTTP ${response.status}）`);
      }
      if (stream && response.body) {
        await readChatStream(response.body, (chunk) => {
          const choice = (chunk.choices as { delta?: { content?: string; reasoning_content?: string } }[] | undefined)?.[0];
          const delta = choice?.delta;
          if ((delta?.content || delta?.reasoning_content) && current.ttftMs === undefined) {
            current.ttftMs = performance.now() - started;
          }
          if (delta?.content || delta?.reasoning_content) {
            updateLast((message) => ({
              ...message,
              content: message.content + (delta.content ?? ""),
              reasoning: (message.reasoning ?? "") + (delta.reasoning_content ?? "") || undefined,
            }));
          }
          if (chunk.usage) current.usage = chunk.usage as Run["usage"];
          setRun({ ...current });
        });
      } else {
        const payload = await response.json();
        const message = payload?.choices?.[0]?.message ?? {};
        current.ttftMs = performance.now() - started;
        current.usage = payload?.usage;
        updateLast(() => ({ role: "assistant", content: message.content ?? "", reasoning: message.reasoning_content || undefined }));
      }
    } catch (failure) {
      if (!abort.signal.aborted) setError(errorMessage(failure));
      setMessages((previous) => (previous[previous.length - 1]?.content ? previous : previous.slice(0, -1)));
    } finally {
      current.elapsedMs = performance.now() - started;
      setRun({ ...current });
      setBusy(false);
      controller.current = undefined;
    }
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
      <Card className="h-fit space-y-4 p-4">
        <Field label="公开模型" hint="请求按正常路由规则分发，日志中的密钥记为 Playground。">
          <Input list="playground-models" value={model} placeholder={modelOptions[0] ?? "输入模型名"} onChange={(e) => setModel(e.target.value)} />
          <datalist id="playground-models">
            {modelOptions.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </Field>
        <Field label="系统提示词">
          <Textarea rows={4} value={system} onChange={(e) => setSystem(e.target.value)} placeholder="可选" />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Temperature">
            <Input inputMode="decimal" value={temperature} placeholder="默认" onChange={(e) => setTemperature(e.target.value)} />
          </Field>
          <Field label="最大输出 Token">
            <Input inputMode="numeric" value={maxTokens} placeholder="默认" onChange={(e) => setMaxTokens(e.target.value)} />
          </Field>
        </div>
        <label className="flex items-center justify-between gap-3 text-xs text-[var(--text-secondary)]">
          <span>流式输出</span>
          <Switch checked={stream} onChange={setStream} aria-label="流式输出" />
        </label>
        {run && (
          <div className="space-y-1.5 border-t border-[var(--border)] pt-3 text-xs">
            <div className="flex justify-between"><span className="text-[var(--text-muted)]">首 Token</span><span className="tabular-nums">{formatMs(run.ttftMs)}</span></div>
            <div className="flex justify-between"><span className="text-[var(--text-muted)]">总耗时</span><span className="tabular-nums">{formatMs(run.elapsedMs)}</span></div>
            <div className="flex justify-between">
              <span className="text-[var(--text-muted)]">Token（输入 / 输出）</span>
              <span className="tabular-nums">{formatNumber(run.usage?.prompt_tokens)} / {formatNumber(run.usage?.completion_tokens)}</span>
            </div>
            {run.requestId && (
              <div className="flex flex-wrap gap-3 pt-1">
                <PanelLink href={query("/logs", { request_id: run.requestId })}>
                  <ScrollText className="h-3 w-3" /> 请求日志
                </PanelLink>
                <PanelLink href={query("/routing", { request_id: run.requestId })}>
                  <History className="h-3 w-3" /> 路由回放
                </PanelLink>
              </div>
            )}
          </div>
        )}
      </Card>

      <Panel
        title="对话"
        detail={chosenModel ? `模型 ${chosenModel}` : "请先选择模型"}
        action={
          <Button variant="ghost" size="xs" icon={<Eraser className="h-3.5 w-3.5" />} disabled={busy || !messages.length} onClick={() => { setMessages([]); setRun(undefined); setError(""); }}>
            清空
          </Button>
        }
      >
        <div className="flex min-h-[420px] flex-col">
          <div className="flex-1 space-y-3 p-4" aria-live="polite">
            {!messages.length && <Empty title="发送一条消息试试" description="Playground 通过网关真实转发，会产生上游费用。" />}
            {messages.map((message, index) => (
              <div key={index} className={cn("flex", message.role === "user" ? "justify-end" : "justify-start")}>
                <div
                  className={cn(
                    "max-w-[85%] whitespace-pre-wrap break-words rounded-xl px-3.5 py-2.5 text-sm",
                    message.role === "user" ? "bg-[var(--primary)] text-white" : "border border-[var(--border)] bg-[var(--surface-muted)]/50 text-[var(--text)]",
                  )}
                >
                  {message.reasoning && (
                    <details className="mb-2 text-xs text-[var(--text-muted)]">
                      <summary className="cursor-pointer select-none">推理过程</summary>
                      <div className="mt-1 whitespace-pre-wrap">{message.reasoning}</div>
                    </details>
                  )}
                  {message.content || (busy && index === messages.length - 1 ? <span className="text-[var(--text-muted)]">生成中…</span> : "")}
                </div>
              </div>
            ))}
            <ErrorBox>{error}</ErrorBox>
          </div>
          <form
            className="flex items-end gap-2 border-t border-[var(--border)] p-3"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <Textarea
              rows={2}
              value={input}
              placeholder="输入消息，Enter 发送，Shift+Enter 换行"
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
              className="flex-1"
            />
            {busy ? (
              <Button variant="outline" icon={<Square className="h-3.5 w-3.5" />} onClick={() => controller.current?.abort()}>
                停止
              </Button>
            ) : (
              <Button type="submit" variant="primary" icon={<Send className="h-3.5 w-3.5" />} disabled={!input.trim() || !chosenModel}>
                发送
              </Button>
            )}
          </form>
          {run?.status && run.status >= 400 && <div className="px-4 pb-3"><Badge tone="bad">HTTP {run.status}</Badge></div>}
        </div>
      </Panel>
    </div>
  );
}
