import { ADMIN_PATH, ApiError, getCsrfToken } from '../../api/client';
import type { ChatRequest, Message, StreamEvent } from './state';

/** One OpenAI Chat Completions body for the gateway, from the playground's request. */
function chatBody(request: ChatRequest): Record<string, unknown> {
  const messages: Message[] = request.system_prompt?.trim()
    ? [{ role: 'system', content: [{ type: 'text', text: request.system_prompt }] }, ...request.messages]
    : request.messages;
  return {
    ...(request.custom_body ?? {}),
    model: request.model,
    messages: messages.map((message) => ({
      role: message.role,
      content: message.content.length === 1 && message.content[0].type === 'text' ? message.content[0].text : message.content,
    })),
    stream: true,
    stream_options: { include_usage: true },
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.top_p !== undefined ? { top_p: request.top_p } : {}),
    ...(request.max_tokens !== undefined ? { max_tokens: request.max_tokens } : {}),
    ...(request.reasoning_effort ? { reasoning_effort: request.reasoning_effort } : {}),
  };
}

interface ChatChunk {
  model?: string;
  choices?: { delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null }; finish_reason?: string | null }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  error?: { message?: string; code?: string; type?: string };
}

/**
 * Streams one playground turn through the gateway's own routing, as the console's admin session,
 * and reports it as the playground's events: request, deltas and thoughts, usage, done or error.
 */
export async function streamChat(
  request: ChatRequest,
  signal: AbortSignal,
  onEvent: (event: StreamEvent) => void,
  _run: { id: string; turn?: unknown; replay: () => void; isRecovery?: boolean; language?: string },
): Promise<void> {
  const startedAt = Date.now();
  onEvent({ type: 'meta', started_at_ms: startedAt, model: request.model });
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'text/event-stream' });
  const csrf = getCsrfToken();
  if (csrf) headers.set('X-CSRF-Token', csrf);
  const response = await fetch(`${ADMIN_PATH}/playground/chat`, {
    method: 'POST',
    headers,
    credentials: 'same-origin',
    body: JSON.stringify(chatBody(request)),
    signal,
  });
  const requestID = response.headers.get('x-gateway-request-id') ?? undefined;
  if (requestID) onEvent({ type: 'request', request_id: requestID });
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '');
    let code = response.status === 401 ? 'session_expired' : 'upstream_error';
    let message = text;
    try {
      const data = JSON.parse(text) as { error?: { code?: string; message?: string } | string };
      if (typeof data.error === 'string') message = data.error;
      else if (data.error) {
        code = data.error.code ?? code;
        message = data.error.message ?? message;
      }
    } catch {
      // The body was not JSON; its text is the message.
    }
    if (response.status === 401) throw new ApiError(message || '登录已过期', 401, { code });
    onEvent({ type: 'error', code, upstream_status: response.status, content: message, request_id: requestID, duration_ms: Date.now() - startedAt });
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let firstContentMS: number | undefined;
  let finishReason: string | undefined;
  const handle = (data: string): boolean => {
    if (data === '[DONE]') return true;
    let chunk: ChatChunk;
    try {
      chunk = JSON.parse(data) as ChatChunk;
    } catch {
      return false;
    }
    if (chunk.error) {
      onEvent({ type: 'error', code: chunk.error.code ?? chunk.error.type ?? 'upstream_error', content: chunk.error.message, request_id: requestID, duration_ms: Date.now() - startedAt, first_content_ms: firstContentMS ?? null });
      throw new Error('stream_error_reported');
    }
    for (const choice of chunk.choices ?? []) {
      const thought = choice.delta?.reasoning_content ?? choice.delta?.reasoning;
      if (thought) {
        firstContentMS ??= Date.now() - startedAt;
        onEvent({ type: 'thought', content: thought });
      }
      if (choice.delta?.content) {
        firstContentMS ??= Date.now() - startedAt;
        onEvent({ type: 'delta', content: choice.delta.content, first_content_ms: firstContentMS });
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
    if (chunk.usage) {
      onEvent({
        type: 'usage',
        usage: {
          prompt_tokens: chunk.usage.prompt_tokens,
          completion_tokens: chunk.usage.completion_tokens,
          total_tokens: chunk.usage.total_tokens,
          reasoning_tokens: chunk.usage.completion_tokens_details?.reasoning_tokens,
        },
      });
    }
    return false;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        if (data && handle(data)) {
          onEvent({ type: 'done', duration_ms: Date.now() - startedAt, first_content_ms: firstContentMS ?? null, finish_reason: finishReason });
          return;
        }
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'stream_error_reported') return;
    throw error;
  } finally {
    reader.releaseLock();
  }
  onEvent({ type: 'done', duration_ms: Date.now() - startedAt, first_content_ms: firstContentMS ?? null, finish_reason: finishReason });
}

export function failureCode(error: unknown): string {
  if (error instanceof ApiError) {
    const code = (error.data as { code?: string } | undefined)?.code;
    return code ?? (error.status === 401 ? 'session_expired' : 'gateway_unavailable');
  }
  return error instanceof Error ? error.message : 'gateway_unavailable';
}
