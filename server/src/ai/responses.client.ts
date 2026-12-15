import { Injectable } from '@nestjs/common';
import { type AiRuntimeConfig } from './ai.types';

import { AiProviderError } from './ai-provider.error';
import { providerFailure } from './provider-failure';
export { AiProviderError } from './ai-provider.error';

export interface ResponsePrompt {
  instructions: string;
  input: string;
  maxOutputTokens?: number;
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  stream?: boolean;
  outputMode?: 'schema' | 'json' | 'text';
}

function outputText(response: unknown): string | undefined {
  if (!response || typeof response !== 'object') return;
  const result = response as { status?: unknown; output?: unknown; output_text?: unknown };
  if (result.status === 'incomplete') {
    throw new AiProviderError('INCOMPLETE_OUTPUT', '模型输出未完成，可能达到输出上限；请提高输出预算或缩小需求范围。');
  }
  if (result.status === 'failed') throw providerFailure(response);
  if (!Array.isArray(result.output)) return typeof result.output_text === 'string' && result.output_text.trim() ? result.output_text : undefined;
  const parts: string[] = [];
  const messages = result.output.filter(item => item?.type === 'message' && Array.isArray(item.content));
  const finals = messages.filter(item => item.phase === 'final_answer');
  for (const item of finals.length ? finals : messages) {
    for (const part of item.content) {
      if (part?.type === 'refusal') throw new AiProviderError('MODEL_REFUSAL', '模型拒绝了本次请求，请调整需求描述。');
      if (part?.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
    }
  }
  return parts.length ? parts.join('') : typeof result.output_text === 'string' && result.output_text.trim() ? result.output_text : undefined;
}

function rejectsStructuredOutput(status: number, value: unknown) {
  if (![400, 422].includes(status)) return false;
  // Inspect compatibility metadata in memory; never log or return upstream bodies.
  const body = value as { error?: { param?: unknown; message?: unknown } } | null;
  const param = typeof body?.error?.param === 'string' ? body.error.param : '';
  const message = typeof body?.error?.message === 'string' ? body.error.message : '';
  return (/^text(?:\.format(?:\.|$)|$)/.test(param) || /text\.format|json_schema|json_object|structured.output/i.test(message)) &&
    /unsupported|not supported|does not support|not support|unknown|unrecognized|not allowed/i.test(message);
}

async function responseJson(body: ReadableStream<Uint8Array>, limit = 1_000_000) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      bytes += chunk.value?.byteLength ?? 0;
      if (bytes > limit) throw new AiProviderError('OUTPUT_TOO_LARGE', '模型接口返回的完整响应过大，请缩小需求范围。');
      text += decoder.decode(chunk.value, { stream: !chunk.done });
      if (chunk.done) break;
    }
    try { return JSON.parse(text) as unknown; }
    catch { throw new AiProviderError('INVALID_RESPONSE', '模型接口返回了无效的完整响应，请确认网关支持 Responses API。'); }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function connectionError(error: unknown): AiProviderError {
  // Inspect only known system codes. Raw fetch errors can contain credentials or URLs.
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length && seen.size < 20) {
    const current = pending.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const detail = current as { code?: unknown; cause?: unknown; errors?: unknown };
    switch (detail.code) {
      case 'EACCES':
      case 'EPERM':
        return new AiProviderError('NETWORK_ACCESS_DENIED', '服务器连接模型接口被运行环境或防火墙拒绝（EACCES/EPERM），请检查后端进程的出站网络权限。');
      case 'ENOTFOUND':
      case 'EAI_AGAIN':
        return new AiProviderError('DNS_LOOKUP_FAILED', '服务器无法解析模型接口域名，请检查 API 地址和服务器 DNS 配置。');
      case 'ECONNREFUSED':
        return new AiProviderError('CONNECTION_REFUSED', '模型接口拒绝连接，请检查 API 地址、端口及服务是否可用。');
      case 'ETIMEDOUT':
      case 'UND_ERR_CONNECT_TIMEOUT':
        return new AiProviderError('TIMEOUT', '连接模型接口超时（尚未建立连接），请检查服务器网络、代理和接口可用性。', true);
      case 'UND_ERR_HEADERS_TIMEOUT':
        return new AiProviderError('TIMEOUT', '等待模型接口响应头超时，网关可能排队或未及时响应。', true);
      case 'UND_ERR_BODY_TIMEOUT':
        return new AiProviderError('TIMEOUT', '读取模型响应超时，网关长时间未发送数据。', true);
      case 'CERT_HAS_EXPIRED':
      case 'CERT_NOT_YET_VALID':
      case 'DEPTH_ZERO_SELF_SIGNED_CERT':
      case 'SELF_SIGNED_CERT_IN_CHAIN':
      case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
      case 'ERR_TLS_CERT_ALTNAME_INVALID':
        return new AiProviderError('TLS_CERTIFICATE_ERROR', '模型接口 TLS 证书校验失败，请检查接口域名、证书和服务器信任配置。');
      case 'ECONNRESET':
      case 'UND_ERR_SOCKET':
        return new AiProviderError('CONNECTION_INTERRUPTED', '服务器与模型接口的连接中断，请检查网络或网关状态后重试。', true);
    }
    if (detail.cause) pending.push(detail.cause);
    if (Array.isArray(detail.errors)) pending.push(...detail.errors.slice(0, 20));
  }
  return new AiProviderError('CONNECTION_FAILED', '服务器无法连接模型接口，请检查后端网络、代理和 API 根地址。');
}

async function* readEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lines: string[] = [];
  try {
    while (true) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      if (buffer.length > 1_000_000) {
        throw new AiProviderError('INVALID_STREAM', '模型接口返回了过大的事件。');
      }
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (!line) {
          if (lines.length) { yield lines.join('\n'); lines = []; }
        } else if (line.startsWith('data:')) {
          lines.push(line.slice(5).replace(/^ /, ''));
        }
      }
      if (chunk.done) {
        if (buffer.startsWith('data:')) lines.push(buffer.slice(5).trimStart());
        if (lines.length) yield lines.join('\n');
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

@Injectable()
export class ResponsesClient {
  private readonly unsupportedFormats = new Set<string>();

  async generate(
    config: AiRuntimeConfig,
    prompt: ResponsePrompt,
    onDelta: (text: string) => void,
    signal: AbortSignal,
  ) {
    const timeout = AbortSignal.timeout(config.timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    try {
      const formatKey = (format: string) => JSON.stringify([config.baseUrl, config.model, format]);
      const requested = prompt.outputMode ?? (prompt.jsonSchema ? 'schema' : 'text');
      let format = requested === 'schema' && !prompt.jsonSchema ? 'text' : requested;
      const fallback = (value: string) => value === 'schema' ? 'json' as const : 'text' as const;
      while (format !== 'text' && this.unsupportedFormats.has(formatKey(format))) format = fallback(format);
      const request = () => fetch(`${config.baseUrl}/responses`, {
        method: 'POST', redirect: 'manual', signal: combined,
        headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: config.model, instructions: prompt.instructions,
          input: prompt.input,
          max_output_tokens: prompt.maxOutputTokens ?? config.maxOutputTokens,
          stream: prompt.stream ?? true, store: false,
          ...(format === 'schema' ? { text: { format: { type: 'json_schema', ...prompt.jsonSchema, strict: true } } }
            : format === 'json' ? { text: { format: { type: 'json_object' } } } : {}),
        }),
      });
      let response = await request();
      while (!response.ok) {
        const errorBody = response.body ? await responseJson(response.body, 65536).catch(() => undefined) : undefined;
        const failure = providerFailure(errorBody, response.status);
        if (format === 'text' || failure.code !== 'PROVIDER_REJECTED' || !rejectsStructuredOutput(response.status, errorBody)) throw failure;
        if (this.unsupportedFormats.size >= 128) this.unsupportedFormats.clear();
        this.unsupportedFormats.add(formatKey(format));
        format = fallback(format);
        while (format !== 'text' && this.unsupportedFormats.has(formatKey(format))) format = fallback(format);
        response = await request();
      }
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (response.body && /^application\/(?:json|[^;]+\+json)(?:\s*;|$)/.test(contentType)) {
        const result = outputText(await responseJson(response.body));
        if (!result?.trim()) throw new AiProviderError('INVALID_RESPONSE', '完整响应中没有 Responses 文本内容，请检查网关的 Responses API 兼容性。');
        if (result.length > 200000) throw new AiProviderError('OUTPUT_TOO_LARGE', '模型输出过长，请精简需求后重试。');
        onDelta(result);
        return result;
      }
      if (!response.body || !contentType.includes('text/event-stream')) {
        await response.body?.cancel();
        throw new AiProviderError('INVALID_STREAM', '接口未返回 Responses SSE 流，请确认网关支持 Responses API。');
      }
      let text = '';
      const doneParts = new Map<string, string>();
      const doneItems = new Map<number, unknown>();
      let finalText: string | undefined;
      let completed = false;
      for await (const data of readEvents(response.body)) {
        if (data === '[DONE]') continue;
        let parsed: unknown;
        try { parsed = JSON.parse(data); } catch {
          throw new AiProviderError('INVALID_STREAM', '模型接口返回了无法解析的 SSE 数据，请确认网关支持 Responses API。');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new AiProviderError('INVALID_STREAM', '模型接口返回了无效的 SSE 事件，请确认网关支持 Responses API。');
        }
        const event = parsed as Record<string, unknown>;
        if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
          text += event.delta;
          if (text.length > 200000) throw new AiProviderError('OUTPUT_TOO_LARGE', '模型输出过长，请精简需求后重试。');
          onDelta(event.delta);
        } else if (event.type === 'response.output_text.done' && typeof event.text === 'string') {
          doneParts.set(`${event.output_index ?? 0}:${event.content_index ?? 0}`, event.text);
        } else if (event.type === 'response.output_item.done' && event.item && typeof event.item === 'object') {
          doneItems.set(typeof event.output_index === 'number' ? event.output_index : doneItems.size, event.item);
        } else if (event.type === 'response.completed') {
          const order = (key: string) => key.split(':').map(Number);
          const parts = [...doneParts.entries()].sort(([a], [b]) => { const aa = order(a); const bb = order(b); return aa[0]! - bb[0]! || aa[1]! - bb[1]!; });
          finalText = outputText(event.response) ?? outputText({ output: [...doneItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item) }) ?? (parts.length ? parts.map(([, value]) => value).join('') : undefined);
          completed = true;
          break;
        } else if (event.type === 'response.incomplete') {
          throw new AiProviderError('INCOMPLETE_OUTPUT', '模型输出未完成，可能达到输出上限；请提高输出预算或缩小需求范围。');
        } else if (['response.failed', 'error', 'response.error'].includes(String(event.type))) {
          throw providerFailure(event);
        } else if (event.type === 'response.refusal.delta') {
          throw new AiProviderError('MODEL_REFUSAL', '模型拒绝了本次请求，请调整需求描述。');
        }
      }
      const result = finalText ?? text;
      if (!completed || !result.trim()) {
        throw new AiProviderError('INCOMPLETE_STREAM', '模型连接提前中断或没有返回文本，请重试。');
      }
      if (result.length > 200000) throw new AiProviderError('OUTPUT_TOO_LARGE', '模型输出过长，请精简需求后重试。');
      if (result.startsWith(text) && result.length > text.length) onDelta(result.slice(text.length));
      return result;
    } catch (error) {
      if (signal.aborted) throw error;
      if (timeout.aborted) throw new AiProviderError('TIMEOUT', `单次模型请求超过 ${config.timeoutMs / 1000} 秒（AI_REQUEST_TIMEOUT_MS）。如持续超时，请检查网关响应速度，或适当提高请求时限。`, true);
      if (error instanceof AiProviderError) throw error;
      throw connectionError(error);
    }
  }
}
