import {
  BadGatewayException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe,
  Post, Put, Query, Res, Sse, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { type Response } from 'express';
import { AiConfigService } from './ai-config.service';
import { AiTasksService } from './ai-tasks.service';
import { AnalysisFeedbackDto, AnalyzeRequirementsDto, ConfirmSolutionDto, GenerateProjectDto, IterateProjectDto, ProjectVersionDto, UpdateAiConfigDto } from './ai.dto';
import { AiProviderError, ResponsesClient } from './responses.client';
import { GenerationService } from './generation.service';
import { RequirementsDocumentsService } from './requirements-documents.service';
import { decodeMultipartFilename, MAX_REQUIREMENT_DOCUMENT_BYTES, type RequirementDocumentFile } from './requirements-document';

@Controller('ai')
export class AiController {
  constructor(
    private readonly settings: AiConfigService,
    private readonly tasks: AiTasksService,
    private readonly client: ResponsesClient,
    private readonly generations: GenerationService,
    private readonly documents: RequirementsDocumentsService,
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

  @Post('requirements/import')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_REQUIREMENT_DOCUMENT_BYTES, files: 1, fields: 0, parts: 1 } }))
  async importRequirements(@Res({ passthrough: true }) response: Response, @UploadedFile() file?: RequirementDocumentFile) {
    if (file) file.originalname = decodeMultipartFilename(file.originalname);
    const controller = new AbortController();
    const cancel = () => { if (!response.writableEnded) controller.abort(); };
    response.once('close', cancel);
    try { return await this.documents.parse(file, controller.signal); }
    finally { response.removeListener('close', cancel); }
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

  @Post('generations/:id/resume')
  @HttpCode(202)
  resumeGeneration(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.resume(id); }

  @Get('generations/:id/download')
  download(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.download(id); }

  @Get('projects')
  projects() { return this.generations.projects(); }

  @Get('projects/:id')
  project(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.project(id); }

  @Delete('projects/:id')
  @HttpCode(204)
  deleteProject(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.deleteProject(id); }

  @Post('projects/:id/iterate')
  @HttpCode(202)
  iterate(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: IterateProjectDto) {
    return this.generations.iterate(id, dto.request, dto.baseCommit);
  }

  @Post('projects/:id/test')
  @HttpCode(202)
  testProject(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: ProjectVersionDto) {
    return this.generations.iterate(id, '复测现有功能与构建', dto.baseCommit, true);
  }

  @Post('generations/:id/manage')
  @HttpCode(200)
  manage(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.manage(id); }

  @Get('generations/:id/test-report')
  report(@Param('id', new ParseUUIDPipe()) id: string) { return this.generations.report(id); }
}
