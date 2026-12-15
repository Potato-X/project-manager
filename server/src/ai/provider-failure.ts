import { AiProviderError } from './ai-provider.error';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// Read recognized codes only. Provider messages, URLs and request IDs may
// contain credentials; none of those values may escape this boundary.
export function providerFailure(value: unknown, status?: number): AiProviderError {
  let detail = record(value);
  for (let depth = 0; depth < 4; depth++) {
    const nested = record(record(detail?.response)?.error) ?? record(detail?.error);
    if (!nested) break;
    detail = nested;
  }
  const codes = [detail?.code, detail?.type].filter((code): code is string => typeof code === 'string' && code.length <= 100)
    .map(code => code.trim().toLowerCase());
  const has = (...known: string[]) => codes.some(code => known.includes(code));
  if (status && status >= 300 && status < 400) {
    return new AiProviderError('ENDPOINT_REDIRECTED', '模型接口返回了重定向，请填写服务商实际的 API 根地址。');
  }
  if (status === 401 || status === 403 || has('invalid_api_key', 'authentication_error', 'permission_denied', 'insufficient_permissions')) {
    return new AiProviderError('API_KEY_REJECTED', 'API Key 无效或无权访问所选模型，请检查配置。');
  }
  if (status === 404 || has('model_not_found')) {
    return new AiProviderError('MODEL_OR_ENDPOINT_NOT_FOUND', '模型或 Responses 接口不存在，请检查模型 ID 和接口地址。');
  }
  if (has('context_length_exceeded', 'context_window_exceeded', 'input_too_long')) {
    return new AiProviderError('CONTEXT_LIMIT_EXCEEDED', '项目上下文超过模型或网关的输入限制，请使用支持更长上下文的网关或拆小本次迭代范围。');
  }
  if (has('insufficient_quota', 'quota_exceeded', 'billing_hard_limit_reached', 'billing_not_active', 'insufficient_balance', 'credit_balance_exhausted')) {
    return new AiProviderError('QUOTA_EXCEEDED', '模型账户额度或余额不足，请补充额度或更换可用的 API Key 后重试。');
  }
  if (has('content_policy_violation', 'content_filter')) {
    return new AiProviderError('MODEL_REFUSAL', '模型拒绝了本次请求，请调整需求描述。');
  }
  if (has('rate_limit_exceeded', 'rate_limit_error')) {
    return new AiProviderError('RATE_LIMITED', '模型接口暂时限流，请稍后重试或调整服务商的调用限制。', true);
  }
  if (has('server_error', 'internal_server_error', 'internal_error', 'service_unavailable', 'overloaded', 'overloaded_error', 'model_overloaded', 'engine_overloaded', 'gateway_timeout', 'upstream_timeout') ||
      (status !== undefined && [408, 500, 502, 503, 504].includes(status))) {
    return new AiProviderError('PROVIDER_UNAVAILABLE', '模型或网关暂时不可用，请稍后重试；持续失败时请检查服务商状态及网关日志。', true);
  }
  if (status === 429) {
    // An unclassified 429 can mean either throttling or exhausted credit.
    return new AiProviderError('RATE_LIMITED', '模型接口限流或额度不足，请检查账户后重试。');
  }
  if (status !== undefined) {
    return new AiProviderError('PROVIDER_REJECTED', '模型接口请求失败（HTTP ' + status + '），请检查模型、额度和接口兼容性。');
  }
  return new AiProviderError('MODEL_FAILED', '模型或网关返回执行失败，未提供可识别的错误原因。请稍后重试；持续失败时请检查网关日志。');
}
