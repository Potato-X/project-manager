import {
  BadRequestException, Injectable, type OnModuleInit, ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { UpdateAiConfigDto } from './ai.dto';
import { type AiRuntimeConfig, type AiSettings } from './ai.types';
import { writeJsonAtomic } from './storage';

export function normalizeBaseUrl(value: string) {
  let url: URL;
  try { url = new URL(value); } catch {
    throw new BadRequestException('接口地址必须是有效的 URL。');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw new BadRequestException('接口地址需要 HTTPS；本地调试可使用 HTTP，且不能包含凭据、查询参数或片段。');
  }
  return url.toString().replace(/\/+$/, '');
}

function integerSetting(value: unknown, fallback: number, min: number, max: number) {
  const result = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(result) || result < min || result > max) {
    throw new Error('Invalid AI timeout or output-token environment setting.');
  }
  return result;
}

@Injectable()
export class AiConfigService implements OnModuleInit {
  private settings!: AiSettings;
  private writes: Promise<unknown> = Promise.resolve();
  readonly dataDirectory: string;
  private readonly timeoutMs: number;
  private readonly maxOutputTokens: number;

  constructor(private readonly env: ConfigService) {
    this.dataDirectory = resolve(this.env.get<string>('AI_DATA_DIR') || '.data');
    this.timeoutMs = integerSetting(this.env.get('AI_REQUEST_TIMEOUT_MS'), 180000, 1000, 600000);
    this.maxOutputTokens = integerSetting(this.env.get('AI_MAX_OUTPUT_TOKENS'), 8192, 256, 32768);
  }

  private get filename() { return resolve(this.dataDirectory, 'ai-settings.json'); }

  async onModuleInit() {
    let saved: Partial<AiSettings> = {};
    try {
      saved = JSON.parse(await readFile(this.filename, 'utf8')) as Partial<AiSettings>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Cannot load AI configuration. Check .data/ai-settings.json.');
      }
    }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      throw new Error('Invalid saved AI configuration.');
    }
    const settings = {
      model: this.env.get<string>('AI_MODEL') || 'gpt-6.1-sol',
      baseUrl: this.env.get<string>('AI_BASE_URL') || 'https://api.openai.com/v1',
      apiKey: this.env.get<string>('OPENAI_API_KEY') || '',
      ...saved,
    };
    const dto = plainToInstance(UpdateAiConfigDto, {
      model: settings.model, baseUrl: settings.baseUrl,
      ...(settings.apiKey ? { apiKey: settings.apiKey } : {}),
    });
    if (validateSync(dto).length || typeof settings.apiKey !== 'string') {
      throw new Error('Invalid AI configuration. Check the saved settings and environment.');
    }
    this.settings = { model: dto.model, baseUrl: normalizeBaseUrl(dto.baseUrl), apiKey: settings.apiKey.trim() };
  }

  getPublicConfig() {
    return {
      provider: 'openai' as const,
      protocol: 'responses' as const,
      model: this.settings.model,
      baseUrl: this.settings.baseUrl,
      hasApiKey: Boolean(this.settings.apiKey),
      presets: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' }],
    };
  }

  getRuntimeConfig(): AiRuntimeConfig {
    if (!this.settings.apiKey) {
      throw new ServiceUnavailableException('请先在 AI 设置中配置 API Key。');
    }
    return { ...this.settings, timeoutMs: this.timeoutMs, maxOutputTokens: this.maxOutputTokens };
  }

  async update(dto: UpdateAiConfigDto) {
    const baseUrl = normalizeBaseUrl(dto.baseUrl);
    if (dto.apiKey && dto.clearApiKey) {
      throw new BadRequestException('不能同时设置和清除 API Key。');
    }
    const write = this.writes.then(async () => {
      const next: AiSettings = {
        model: dto.model, baseUrl,
        apiKey: dto.clearApiKey ? '' : (dto.apiKey ?? this.settings.apiKey),
      };
      await writeJsonAtomic(this.filename, next);
      this.settings = next;
      return this.getPublicConfig();
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}
