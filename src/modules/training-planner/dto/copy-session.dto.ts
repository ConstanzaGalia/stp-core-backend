import { IsBoolean, IsOptional, IsString, IsUUID, Matches } from 'class-validator';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export class CopySessionDto {
  @IsUUID()
  sourceAthleteId: string;

  @IsUUID()
  targetAthleteId: string;

  @IsString()
  targetMacroPlanId: string;

  @IsString()
  targetMacroWeekId: string;

  @IsString()
  @Matches(DATE_ONLY, { message: 'scheduledDate debe ser YYYY-MM-DD' })
  scheduledDate: string;

  @IsOptional()
  @IsBoolean()
  replaceExisting?: boolean;
}

export class CopyWeekDto {
  @IsUUID()
  sourceAthleteId: string;

  @IsString()
  sourceMacroWeekId: string;

  @IsUUID()
  targetAthleteId: string;

  @IsString()
  targetMacroPlanId: string;

  @IsString()
  targetMacroWeekId: string;

  @IsOptional()
  @IsBoolean()
  replaceExisting?: boolean;
}
