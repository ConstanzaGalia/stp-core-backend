export type PhaseMapRosterAthlete = {
  athleteId: string;
  name: string;
  lastName: string;
};

/**
 * “Fase cumplida” cuando ya corrió el tiempo del mesociclo y las semanas
 * que tienen workout en la grilla están publicadas. Las semanas vacías
 * no cuentan como “falta publicar”.
 */
export function computeEnrollmentProgress(input: {
  elapsedWeeks: number;
  weeksCount: number;
  publishedWeeksCount: number;
  plannedWeeksCount?: number;
}): {
  currentWeekIndex: number;
  phaseCompleted: boolean;
  awaitingPublish: boolean;
} {
  const total = Math.max(1, input.weeksCount || 1);
  const planned = Math.max(
    0,
    input.plannedWeeksCount ?? input.weeksCount ?? 0,
  );
  const awaitingPublish = planned > 0 && input.publishedWeeksCount < planned;
  const timeDone = input.elapsedWeeks > total;
  return {
    currentWeekIndex: Math.min(Math.max(1, input.elapsedWeeks), total),
    awaitingPublish,
    phaseCompleted: timeDone && !awaitingPublish,
  };
}

export type PlacementAthleteInput = {
  athleteId: string;
  fromProgramId?: string | null;
};

export type PlacementDecision =
  | { kind: 'skip'; reason: 'already_on_target' }
  | { kind: 'enroll' }
  | { kind: 'transfer'; fromProgramId: string };

/**
 * Alumnos del plantel sin inscripción activa en ningún programa grupal.
 */
export function buildUnassignedAthletes(
  roster: PhaseMapRosterAthlete[],
  enrolledAthleteIds: Set<string>,
): PhaseMapRosterAthlete[] {
  return roster
    .filter((row) => !enrolledAthleteIds.has(row.athleteId))
    .sort((a, b) => {
      const aKey = `${a.lastName} ${a.name}`.trim().toLowerCase();
      const bKey = `${b.lastName} ${b.name}`.trim().toLowerCase();
      return aKey.localeCompare(bKey, 'es');
    });
}

/**
 * Decide si un alumno se inscribe, se transfiere o se omite al colocarlo en un programa destino.
 */
export function decidePlacement(input: {
  targetProgramId: string;
  fromProgramId?: string | null;
  activeEnrollmentProgramId?: string | null;
}): PlacementDecision {
  const active = input.activeEnrollmentProgramId ?? null;
  const from = input.fromProgramId ?? null;

  if (active && active === input.targetProgramId) {
    return { kind: 'skip', reason: 'already_on_target' };
  }
  if (from && from === input.targetProgramId) {
    return { kind: 'skip', reason: 'already_on_target' };
  }
  if (from) {
    return { kind: 'transfer', fromProgramId: from };
  }
  if (active) {
    return { kind: 'transfer', fromProgramId: active };
  }
  return { kind: 'enroll' };
}
