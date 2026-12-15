import { Transform } from 'class-transformer';
import {
  IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf,
} from 'class-validator';
import { GENERATION_SCOPES, type GenerationScope } from './generation.types';
import { MAX_REQUIREMENT_CHARACTERS } from './requirements-document';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class UpdateAiConfigDto {
  @IsString()
  @Transform(trim)
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/)
  model!: string;

  @IsString()
  @Transform(trim)
  @MinLength(1)
  @MaxLength(2048)
  baseUrl!: string;

  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(1)
  @MaxLength(4096)
  apiKey?: string;

  @IsOptional()
  @IsBoolean()
  clearApiKey?: boolean;
}

export class AnalyzeRequirementsDto {
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MaxLength(80)
  name?: string;

  @IsIn(['web', 'admin', 'mobile', 'other'])
  type!: 'web' | 'admin' | 'mobile' | 'other';

  @IsString()
  @Transform(trim)
  @MinLength(20)
  @MaxLength(MAX_REQUIREMENT_CHARACTERS)
  description!: string;
}

export class AnalysisFeedbackDto {
  @IsString()
  @Transform(trim)
  @MinLength(1)
  @MaxLength(3000)
  message!: string;
}

export class ConfirmSolutionDto {
  @IsString()
  @Transform(trim)
  @MinLength(1)
  @MaxLength(3000)
  selection!: string;
}

export class GenerateProjectDto {
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(GENERATION_SCOPES)
  scope?: GenerationScope;
}

export class ProjectVersionDto {
  @IsString()
  @Matches(/^[a-f0-9]{40}$/)
  baseCommit!: string;
}

export class IterateProjectDto extends ProjectVersionDto {
  @IsString()
  @Transform(trim)
  @MinLength(5)
  @MaxLength(6000)
  request!: string;
}
