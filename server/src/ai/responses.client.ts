import { Injectable } from '@nestjs/common';
import { type AiRuntimeConfig } from './ai.types';

export class AiProviderError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export interface ResponsePrompt {
  instructions: string;
  input: string;
  maxOutputTokens?: number;
  jsonSchema?: { name: string; schema: Record<string, unknown> };
}

function outputText(response: unknown): string | undefined {
  if (!response || typeof response !== 'object') return;
  const result = response as { status?: unknown; output?: unknown };
  if (result.status === 'incomplete') {
    throw new AiProviderError('INCOMPLETE_OUTPUT', '模型输出未完成，可能达到输出上限；请提高输出预算或缩小需求范围。');
  }
  if (result.status === 'failed') throw new AiProviderError('MODEL_FAILED', '模型执行失败，请检查模型权限、账户额度或网关状态后重试。');
  if (!Array.isArray(result.output)) return;
  const parts: string[] = [];
  for (const item of result.output) {
    if (!item || item.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part?.type === 'refusal') throw new AiProviderError('MODEL_REFUSAL', '模型拒绝了本次请求，请调整需求描述。');
      if (part?.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
    }
  }
  return parts.length ? parts.join('') : undefined;
}

async function rejectsStructuredOutput(response: Response) {
  if (![400, 422].includes(response.status)) return false;
  // Inspect compatibility metadata in memory; never log or return upstream bodies.
  const body = await response.json().catch(() => null) as { error?: { param?: unknown; message?: unknown } } | null;
  const param = typeof body?.error?.param === 'string' ? body.error.param : '';
  const message = typeof body?.error?.message === 'string' ? body.error.message : '';
  return (/^text(?:\.format(?:\.|$)|$)/.test(param) || /text\.format|json_schema|structured.output/i.test(message)) &&
    /unsupported|not supported|does not support|not support|unknown|unrecognized|not allowed/i.test(message);
}

function upstreamError(status: number) {
  if (status >= 300 && status < 400) {
    return new AiProviderError('ENDPOINT_REDIRECTED', '模型接口返回了重定向，请填写服务商实际的 API 根地址。');
  }
  if (status === 401 || status === 403) {
    return new AiProviderError('API_KEY_REJECTED', 'API Key 无效或无权访问所选模型，请检查配置。');
  }
  if (status === 404) {
    return new AiProviderError('MODEL_OR_ENDPOINT_NOT_FOUND', '模型或 Responses 接口不存在，请检查模型 ID 和接口地址。');
  }
  if (status === 429) {
    return new AiProviderError('RATE_LIMITED', '模型接口限流或额度不足，请检查账户后重试。');
  }
  return new AiProviderError('PROVIDER_REJECTED', `模型接口请求失败（HTTP ${status}），请检查模型、额度和接口兼容性。`);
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
      case 'UND_ERR_HEADERS_TIMEOUT':
      case 'UND_ERR_BODY_TIMEOUT':
        return new AiProviderError('TIMEOUT', '服务器连接模型接口超时，请检查服务器网络、代理和接口可用性。');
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
        return new AiProviderError('CONNECTION_INTERRUPTED', '服务器与模型接口的连接中断，请检查网络或网关状态后重试。');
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
  private readonly unsupportedSchemas = new Set<string>();

  async generate(
    config: AiRuntimeConfig,
    prompt: ResponsePrompt,
    onDelta: (text: string) => void,
    signal: AbortSignal,
  ) {
    const timeout = AbortSignal.timeout(config.timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    try {
      const schemaKey = JSON.stringify([config.baseUrl, config.model]);
      const useSchema = !!prompt.jsonSchema && !this.unsupportedSchemas.has(schemaKey);
      const request = (structured: boolean) => fetch(`${config.baseUrl}/responses`, {
        method: 'POST', redirect: 'manual', signal: combined,
        headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: config.model, instructions: prompt.instructions, input: prompt.input,
          max_output_tokens: prompt.maxOutputTokens ?? config.maxOutputTokens,
          stream: true, store: false,
          ...(structured ? { text: { format: { type: 'json_schema', ...prompt.jsonSchema, strict: true } } } : {}),
        }),
      });
      let response = await request(useSchema);
      if (useSchema && await rejectsStructuredOutput(response)) {
        if (this.unsupportedSchemas.size >= 64) this.unsupportedSchemas.clear();
        this.unsupportedSchemas.add(schemaKey);
        response = await request(false);
      }
      if (!response.ok) {
        if (!response.bodyUsed) await response.body?.cancel();
        throw upstreamError(response.status);
      }
      if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel();
        throw new AiProviderError('INVALID_STREAM', '接口未返回 Responses SSE 流，请确认网关支持 Responses API。');
      }
      let text = '';
      const doneParts = new Map<string, string>();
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
        } else if (event.type === 'response.completed') {
          finalText = outputText(event.response) ?? (doneParts.size ? [...doneParts.values()].join('') : undefined);
          completed = true;
          break;
        } else if (event.type === 'response.incomplete') {
          throw new AiProviderError('INCOMPLETE_OUTPUT', '模型输出未完成，可能达到输出上限；请提高输出预算或缩小需求范围。');
        } else if (['response.failed', 'error', 'response.error'].includes(String(event.type))) {
          throw new AiProviderError('MODEL_FAILED', '模型执行失败，请检查模型权限、账户额度或网关状态后重试。');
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
      if (timeout.aborted) throw new AiProviderError('TIMEOUT', '模型响应超时，请稍后重试或缩小需求范围。');
      if (error instanceof AiProviderError) throw error;
      throw connectionError(error);
    }
  }
}
