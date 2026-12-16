import { randomUUID } from 'crypto';
import { addDaysYmd, parseDateOnlyUtc } from './group-program-date.util';

export type CopyIdFactory = {
  session: () => string;
  block: () => string;
  exercise: () => string;
};

export const defaultCopyIds: CopyIdFactory = {
  session: () => `session-${randomUUID()}`,
  block: () => `block-${randomUUID()}`,
  exercise: () => `session-exercise-${randomUUID()}`,
};

export type MacroWeekLike = {
  id: string;
  startDate: string;
  endDate: string;
  phase?: string | null;
  weekType?: string | null;
  weekIndex?: number | null;
};

/** Sesión libre (notas, sin circuitos). No confundir con extra estructurada (`templateId: libre`). */
export function isLibreSessionPattern(pattern?: string | null): boolean {
  return (pattern ?? '').trim() === 'libre';
}

/** IDs de template del origen no sirven en otro alumno ni en programas grupales. */
export function resolveCopiedTemplateAnchor(params: {
  sourceTemplateId?: string | null;
  sourceTemplateDayId?: string | null;
  sameAthlete: boolean;
}): { templateId: string; templateDayId: string } {
  const templateId = (params.sourceTemplateId ?? '').trim() || 'libre';
  const templateDayId = (params.sourceTemplateDayId ?? '').trim() || 'libre';
  const foreignTemplate =
    templateId === 'group-program' || templateDayId === 'group-program';
  if (!params.sameAthlete || foreignTemplate) {
    return { templateId: 'libre', templateDayId: 'libre' };
  }
  return { templateId, templateDayId };
}

/**
 * Clona circuitos para copiar/instanciar: IDs nuevos, sin feedback ni asistencia.
 */
export function cloneBlocksForCopy(
  blocks: unknown[],
  ids: Pick<CopyIdFactory, 'block' | 'exercise'> = defaultCopyIds,
): unknown[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.map((block) => {
    if (!block || typeof block !== 'object') return block;
    const b = block as Record<string, unknown>;
    const exercises = Array.isArray(b.exercises) ? b.exercises : [];
    return {
      ...b,
      id: ids.block(),
      athleteCompletionStatus: 'pending',
      exercises: exercises.map((ex) => {
        if (!ex || typeof ex !== 'object') return ex;
        const e = ex as Record<string, unknown>;
        return {
          ...e,
          id: ids.exercise(),
          actualFeedback: null,
          warnings: Array.isArray(e.warnings) ? e.warnings : [],
        };
      }),
    };
  });
}

export function daysBetweenYmd(from: string, to: string): number {
  const a = parseDateOnlyUtc(from.slice(0, 10));
  const b = parseDateOnlyUtc(to.slice(0, 10));
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

export function clampYmd(value: string, start: string, end: string): string {
  const ymd = value.slice(0, 10);
  const lo = start.slice(0, 10);
  const hi = end.slice(0, 10);
  if (ymd < lo) return lo;
  if (ymd > hi) return hi;
  return ymd;
}

/** Mapea la fecha de una sesión origen al rango de la semana destino. */
export function mapCopiedSessionDate(params: {
  sourceScheduledDate: string;
  sourceWeekStartDate: string;
  targetWeekStartDate: string;
  targetWeekEndDate: string;
}): string {
  const offset = daysBetweenYmd(
    params.sourceWeekStartDate,
    params.sourceScheduledDate,
  );
  const mapped = addDaysYmd(params.targetWeekStartDate.slice(0, 10), offset);
  return clampYmd(
    mapped,
    params.targetWeekStartDate,
    params.targetWeekEndDate,
  );
}

/** Se puede pegar en la semana actual (aún no terminó) y en las futuras. */
export function isWeekOpenForPaste(
  week: { endDate: string },
  todayYmd: string,
): boolean {
  return week.endDate.slice(0, 10) >= todayYmd.slice(0, 10);
}

export function findMacroWeekById(
  weeks: unknown[],
  weekId: string,
): MacroWeekLike | null {
  if (!Array.isArray(weeks) || !weekId) return null;
  for (const raw of weeks) {
    if (!raw || typeof raw !== 'object') continue;
    const week = raw as Record<string, unknown>;
    if (week.id !== weekId) continue;
    const startDate =
      typeof week.startDate === 'string' ? week.startDate.slice(0, 10) : '';
    const endDate =
      typeof week.endDate === 'string' ? week.endDate.slice(0, 10) : '';
    if (!startDate || !endDate) return null;
    return {
      id: String(week.id),
      startDate,
      endDate,
      phase: typeof week.phase === 'string' ? week.phase : null,
      weekType: typeof week.weekType === 'string' ? week.weekType : null,
      weekIndex:
        typeof week.weekIndex === 'number' && Number.isFinite(week.weekIndex)
          ? week.weekIndex
          : null,
    };
  }
  return null;
}

export function buildCopiedWeekLabel(week: MacroWeekLike): string {
  if (week.weekIndex != null) return `Semana ${week.weekIndex}`;
  return 'Semana';
}

export function nextSessionOrdinal(existingOrdinals: number[]): number {
  if (existingOrdinals.length === 0) return 1;
  return Math.max(...existingOrdinals) + 1;
}

export function countSessionsWithSafetyConflicts(
  sessions: Array<{ safetyConflicts?: unknown }>,
): number {
  return sessions.filter((session) => {
    const conflicts = session.safetyConflicts;
    return Array.isArray(conflicts) && conflicts.length > 0;
  }).length;
}
