import { Transform } from 'class-transformer';
import {
  IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf,
} from 'class-validator';
import { GENERATION_SCOPES, type GenerationScope } from './generation.types';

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
  @MaxLength(10000)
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
