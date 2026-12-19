import {
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  ValidateIf,
  Allow,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CreateGroupProgramDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  shortName?: string | null;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsString()
  phase?: string;

  /** Metadata / compatibilidad; el calendario del atleta usa scheduleAnchorDate de la inscripción. */
  @IsOptional()
  @IsString()
  startDate?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(52)
  weeksCount: number;

  @Type(() => Number)
  @IsInt()
  @Min(2)
  @Max(5)
  sessionsPerWeek: number;

  /** Días sugeridos para inscripción; si omiten se usan presets. */
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  trainingDays?: number[];
}

export class UpdateGroupProgramDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  shortName?: string | null;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsString()
  phase?: string;

  @IsOptional()
  @IsString()
  startDate?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(52)
  weeksCount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2)
  @Max(5)
  sessionsPerWeek?: number;

  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  trainingDays?: number[];

  @IsOptional()
  @IsString()
  status?: string;
}

export class GroupProgramSlotInputDto {
  @IsOptional()
  @IsUUID()
  id?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  weekIndex: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  sessionOrdinal: number;

  /** Legacy opcional; se ignora al materializar. */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(6)
  dayOfWeek?: number | null;

  @IsUUID()
  workoutTemplateId: string;

  @IsOptional()
  @IsString()
  weekType?: string;

  @IsOptional()
  prescriptionOverrides?: Record<string, unknown> | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  notes?: string | null;
}

export class ReplaceGroupProgramSlotsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => GroupProgramSlotInputDto)
  slots: GroupProgramSlotInputDto[];
}

export class AthleteTrainingDaysDto {
  @IsUUID()
  athleteId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @Type(() => Number)
  @IsInt({ each: true })
  trainingDays: number[];
}

export class EnrollGroupProgramDto {
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID(undefined, { each: true })
  athleteIds: string[];

  /** Días del lote (aplican a todos salvo override en perAthlete). */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @Type(() => Number)
  @IsInt({ each: true })
  trainingDays: number[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AthleteTrainingDaysDto)
  perAthlete?: AthleteTrainingDaysDto[];

  /** Fecha de inicio del atleta (YYYY-MM-DD). Ancla = lunes de esa semana. */
  @Allow()
  @IsOptional()
  @IsString()
  startDate?: string;

  /** @deprecated La progresión personal siempre arranca en semana 1 con ancla propia. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  startWeekIndex?: number;
}

export class TransferGroupProgramDto {
  @IsUUID()
  targetProgramId: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @Type(() => Number)
  @IsInt({ each: true })
  trainingDays?: number[];

  /** Fecha de inicio en el programa destino (YYYY-MM-DD). */
  @Allow()
  @IsOptional()
  @IsString()
  startDate?: string;
}

export class PlaceGroupProgramAthleteDto {
  @IsUUID()
  athleteId: string;

  /** Programa de origen si el alumno ya está en otra fase/programa. */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined && v !== '')
  @IsUUID()
  fromProgramId?: string;
}

export class PlaceGroupProgramAthletesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PlaceGroupProgramAthleteDto)
  athletes: PlaceGroupProgramAthleteDto[];

  /** Fecha de inicio para el lote (YYYY-MM-DD). */
  @Allow()
  @IsOptional()
  @IsString()
  startDate?: string;

  /** Días del lote (aplican a todos salvo override en perAthlete). */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @Type(() => Number)
  @IsInt({ each: true })
  trainingDays?: number[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AthleteTrainingDaysDto)
  perAthlete?: AthleteTrainingDaysDto[];
}
