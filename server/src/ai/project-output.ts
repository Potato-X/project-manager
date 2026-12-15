import { Logger } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { type AiRuntimeConfig } from './ai.types';
import { AiProviderError, type ResponsePrompt, ResponsesClient } from './responses.client';

export const PLAN_SCHEMA = {
  name: 'project_plan',
  schema: {
    type: 'object', additionalProperties: false, required: ['name', 'architecture', 'summary', 'files'],
    properties: {
      name: { type: 'string' }, architecture: { type: 'string' },
      summary: { type: 'string' },
      files: {
        type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['path', 'purpose'],
          properties: { path: { type: 'string' }, purpose: { type: 'string' } },
        },
      },
    },
  },
};

export const FILE_SCHEMA = {
  name: 'project_file',
  schema: {
    type: 'object', additionalProperties: false, required: ['path', 'content'],
    properties: { path: { type: 'string' }, content: { type: 'string' } },
  },
};

export const ITERATION_SCHEMA = {
  name: 'project_iteration',
  schema: {
    type: 'object', additionalProperties: false, required: ['architecture', 'summary', 'files'],
    properties: {
      architecture: { type: 'string' },
      summary: { type: 'string' },
      files: { type: 'array', items: {
        type: 'object', additionalProperties: false, required: ['path', 'purpose', 'action'],
        properties: { path: { type: 'string' }, purpose: { type: 'string' }, action: { type: 'string', enum: ['write', 'keep', 'delete'] } },
      } },
    },
  },
};

// Retry the current step only, sharing one attempt budget for format failures
// and explicitly temporary provider failures. Auth/quota/validation fail directly.
export async function generateProjectData<T>(client: ResponsesClient, config: AiRuntimeConfig,
  prompt: ResponsePrompt, parse: (text: string) => T, signal: AbortSignal,
  label: string, onRetry: (message: string) => Promise<void>) {
  const maxAttempts = 3;
  let maxOutputTokens = prompt.maxOutputTokens ?? config.maxOutputTokens;
  let guidance = '';
  let stream = prompt.stream;
  let outputMode = prompt.outputMode;
  let formatFailures = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    try {
      const text = await client.generate(config, {
        ...prompt, maxOutputTokens, stream, outputMode, instructions: prompt.instructions + guidance,
      }, () => undefined, signal);
      return parse(text);
    } catch (error) {
      if (signal.aborted) throw error;
      if (!(error instanceof AiProviderError)) throw error;
      const retryOutput = ['INVALID_PROJECT_JSON', 'INCOMPLETE_OUTPUT', 'INCOMPLETE_STREAM'].includes(error.code);
      if (!retryOutput && !error.retryable) throw new AiProviderError(error.code, label + '：' + error.message);
      if (error.retryable) {
        if (attempt === maxAttempts) throw new AiProviderError(error.code, label + '连续 ' + maxAttempts + ' 次调用失败。' + error.message);
        Logger.warn(label + ': ' + error.code + '; retry ' + (attempt + 1) + '/' + maxAttempts, 'ProjectGraph');
        await onRetry(label + '：' + error.message + ' 正在自动重试（' + (attempt + 1) + '/' + maxAttempts + '）…');
        await delay(1000 * 2 ** (attempt - 1), undefined, { signal });
        continue;
      }
      if (attempt === maxAttempts) {
        throw new AiProviderError(error.code, `${label}连续 ${maxAttempts} 次未获得完整数据。${error.code === 'INVALID_PROJECT_JSON'
          ? '模型仍未返回有效的项目 JSON；请确认所选模型和网关的 Responses 输出兼容性后重试。'
          : '模型输出被截断或连接提前结束，请提高输出预算或缩小首版范围。'}`);
      }
      const truncated = error.code !== 'INVALID_PROJECT_JSON';
      let change = '';
      if (!truncated) {
        formatFailures++;
        stream = false;
        if (formatFailures >= 2 && prompt.jsonSchema) {
          outputMode = 'json';
          change = '，切换 JSON 兼容模式';
        } else change = '，切换完整响应';
      }
      // Some gateways report completed even for cut-off JSON. Increase the
      // retry budget for malformed JSON as well, without appending fragments.
      maxOutputTokens = Math.min(32768, maxOutputTokens * 2);
      guidance = '\n上一次输出无法作为完整 JSON 解析。请从头重新返回本步骤的单个完整 JSON 对象，不要接续旧输出，不添加解释、思考过程或代码块。使用标准双引号，不添加注释或尾逗号。精简说明并保证字段、字符串转义和括号完整；文件内容中的换行、双引号和反斜杠必须按 JSON 规则转义。' + (prompt.jsonSchema ? `\n本次 JSON 必须满足以下结构（不是输出 schema 本身）：${JSON.stringify(prompt.jsonSchema.schema)}` : '');
      Logger.warn(`${label}: ${error.code}; retry ${attempt + 1}/${maxAttempts}, stream=${stream ?? true}, output_mode=${outputMode ?? 'schema'}, max_output_tokens=${maxOutputTokens}`, 'ProjectGraph');
      await onRetry(`${label}${truncated ? '输出未完成' : '格式未通过检查'}${change}，正在自动重试（${attempt + 1}/${maxAttempts}）…`);
    }
  }
  throw new Error('Unreachable project generation retry state');
}
