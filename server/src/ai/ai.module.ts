import { Module } from '@nestjs/common';
import { AiConfigService } from './ai-config.service';
import { AiTasksService } from './ai-tasks.service';
import { AiController } from './ai.controller';
import { RequirementsGraph } from './requirements.graph';
import { ResponsesClient } from './responses.client';
import { GenerationService } from './generation.service';
import { ProjectGraph } from './project.graph';

@Module({
  controllers: [AiController],
  providers: [AiConfigService, AiTasksService, RequirementsGraph, ResponsesClient, GenerationService, ProjectGraph],
})
export class AiModule {}
