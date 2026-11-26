import { Logger } from '@nestjs/common';
import { type AiRuntimeConfig } from './ai.types';
import { AiProviderError, type ResponsePrompt, ResponsesClient } from './responses.client';

export const PLAN_SCHEMA = {
  name: 'project_plan',
  schema: {
    type: 'object', additionalProperties: false, required: ['name', 'architecture', 'files'],
    properties: {
      name: { type: 'string' }, architecture: { type: 'string' },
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

// Retry only unusable JSON or incomplete output, at the current planning/file
// step. Network, permissions, refusal and path validation errors fail directly.
export async function generateProjectData<T>(client: ResponsesClient, config: AiRuntimeConfig,
  prompt: ResponsePrompt, parse: (text: string) => T, signal: AbortSignal,
  label: string, onRetry: (message: string) => Promise<void>) {
  const maxAttempts = 3;
  let maxOutputTokens = prompt.maxOutputTokens ?? config.maxOutputTokens;
  let guidance = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    try {
      const text = await client.generate(config, {
        ...prompt, maxOutputTokens, instructions: prompt.instructions + guidance,
      }, () => undefined, signal);
      return parse(text);
    } catch (error) {
      if (signal.aborted) throw error;
      if (!(error instanceof AiProviderError) ||
          !['INVALID_PROJECT_JSON', 'INCOMPLETE_OUTPUT', 'INCOMPLETE_STREAM'].includes(error.code)) throw error;
      if (attempt === maxAttempts) {
        throw new AiProviderError(error.code, `${label}连续 ${maxAttempts} 次未获得完整数据。${error.code === 'INVALID_PROJECT_JSON'
          ? '模型返回的 JSON 格式无效，请检查所选模型和网关的结构化输出兼容性。'
          : '模型输出被截断或连接提前结束，请提高输出预算或缩小首版范围。'}`);
      }
      const truncated = error.code !== 'INVALID_PROJECT_JSON';
      // Some gateways report completed even for cut-off JSON. Increase the
      // retry budget for malformed JSON as well, without appending fragments.
      maxOutputTokens = Math.min(32768, maxOutputTokens * 2);
      guidance = '\n上一次输出无法作为完整 JSON 解析。请从头重新返回本步骤的单个完整 JSON 对象，不要接续旧输出，不添加解释或代码块。精简说明并保证所有字段、字符串转义和括号完整；文件内容中的换行、双引号和反斜杠必须按 JSON 规则转义。';
      Logger.warn(`${label}: ${error.code}; retry ${attempt + 1}/${maxAttempts}, max_output_tokens=${maxOutputTokens}`, 'ProjectGraph');
      await onRetry(`${label}${truncated ? '输出未完成' : '格式未通过检查'}，正在自动重试（${attempt + 1}/${maxAttempts}）…`);
    }
  }
  throw new Error('Unreachable project generation retry state');
}
