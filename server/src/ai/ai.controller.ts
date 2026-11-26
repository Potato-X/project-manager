import {
  BadGatewayException, Body, Controller, Get, HttpCode, Param, ParseUUIDPipe,
  Post, Put, Query, Sse,
} from '@nestjs/common';
import { AiConfigService } from './ai-config.service';
import { AiTasksService } from './ai-tasks.service';
import { AnalysisFeedbackDto, AnalyzeRequirementsDto, ConfirmSolutionDto, GenerateProjectDto, UpdateAiConfigDto } from './ai.dto';
import { AiProviderError, ResponsesClient } from './responses.client';
import { GenerationService } from './generation.service';

@Controller('ai')
export class AiController {
  constructor(
    private readonly settings: AiConfigService,
    private readonly tasks: AiTasksService,
    private readonly client: ResponsesClient,
    private readonly generations: GenerationService,
  ) {}

  @Get('config')
  getConfig() { return this.settings.getPublicConfig(); }

  @Put('config')
  updateConfig(@Body() dto: UpdateAiConfigDto) { return this.settings.update(dto); }

  @Post('config/test')
  @HttpCode(200)
  async testConfig() {
    const config = this.settings.getRuntimeConfig();
    const start = Date.now();
    try {
      await this.client.generate(config, {
        instructions: 'This is an API connection test. Reply only with OK.',
        input: 'Reply OK.', maxOutputTokens: 1024,
      }, () => undefined, new AbortController().signal);
    } catch (error) {
      if (error instanceof AiProviderError) {
        throw new BadGatewayException({ code: error.code, message: error.message });
      }
      throw error;
    }
    return { ok: true, model: config.model, latencyMs: Date.now() - start };
  }

  @Post('requirements')
  @HttpCode(202)
  analyze(@Body() dto: AnalyzeRequirementsDto) { return this.tasks.create(dto); }

  @Get('tasks/:id')
  getTask(@Param('id', new ParseUUIDPipe()) id: string) { return this.tasks.snapshot(id); }

  @Post('tasks/:id/feedback')
  @HttpCode(202)
  feedback(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: AnalysisFeedbackDto) {
    return this.tasks.refine(id, dto.message);
  }

  @Post('tasks/:id/retry')
  @HttpCode(202)
  retry(@Param('id', new ParseUUIDPipe()) id: string) { return this.tasks.retry(id); }

  @Post('tasks/:id/decision')
  @HttpCode(200)
  decision(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: ConfirmSolutionDto) {
    return this.tasks.confirm(id, dto.selection);
  }

  @Sse('tasks/:id/events')
  taskEvents(@Param('id', new ParseUUIDPipe()) id: string) { return this.tasks.events(id); }

  @Post('tasks/:id/cancel')
  @HttpCode(200)
  cancel(@Param('id', new ParseUUIDPipe()) id: string) { return this.tasks.cancel(id); }

  @Post('tasks/:id/generate')
  @HttpCode(202)
  generate(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: GenerateProjectDto) {
    return this.generations.create(id, dto.scope);
  }

  @Get('tasks/:id/generation')
  latestGeneration(@Param('id', new ParseUUIDPipe()) id: string, @Query() query: GenerateProjectDto) {
    return this.generations.latest(id, query.scope);
  }

  @Get('generations/:id')
  generation(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.snapshot(id); }

  @Sse('generations/:id/events')
  generationEvents(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.events(id); }

  @Post('generations/:id/cancel')
  @HttpCode(200)
  cancelGeneration(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.cancel(id); }

  @Post('generations/:id/retry')
  @HttpCode(202)
  retryGeneration(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.retry(id); }

  @Get('generations/:id/download')
  download(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.download(id); }
}
