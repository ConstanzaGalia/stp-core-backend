import {
  buildUnassignedAthletes,
  computeEnrollmentProgress,
  decidePlacement,
} from './group-program-phase-map.util';

describe('computeEnrollmentProgress', () => {
  it('marca awaitingPublish si faltan microciclos con workout publicados', () => {
    expect(
      computeEnrollmentProgress({
        elapsedWeeks: 5,
        weeksCount: 3,
        publishedWeeksCount: 1,
        plannedWeeksCount: 3,
      }),
    ).toEqual({
      currentWeekIndex: 3,
      awaitingPublish: true,
      phaseCompleted: false,
    });
  });

  it('no marca awaitingPublish por semanas de la grilla todavía vacías', () => {
    expect(
      computeEnrollmentProgress({
        elapsedWeeks: 2,
        weeksCount: 4,
        publishedWeeksCount: 2,
        plannedWeeksCount: 2,
      }),
    ).toEqual({
      currentWeekIndex: 2,
      awaitingPublish: false,
      phaseCompleted: false,
    });
  });

  it('marca phaseCompleted solo cuando el tiempo corrió y está todo publicado', () => {
    expect(
      computeEnrollmentProgress({
        elapsedWeeks: 5,
        weeksCount: 3,
        publishedWeeksCount: 3,
      }),
    ).toEqual({
      currentWeekIndex: 3,
      awaitingPublish: false,
      phaseCompleted: true,
    });
  });
});

describe('buildUnassignedAthletes', () => {
  it('devuelve el plantel sin inscripción activa, ordenado por apellido', () => {
    const roster = [
      { athleteId: 'a1', name: 'Ana', lastName: 'Zeta' },
      { athleteId: 'a2', name: 'Bruno', lastName: 'Alvarez' },
      { athleteId: 'a3', name: 'Carla', lastName: 'Mendez' },
    ];
    const enrolled = new Set(['a1']);
    expect(buildUnassignedAthletes(roster, enrolled)).toEqual([
      { athleteId: 'a2', name: 'Bruno', lastName: 'Alvarez' },
      { athleteId: 'a3', name: 'Carla', lastName: 'Mendez' },
    ]);
  });

  it('si nadie está inscripto, devuelve todo el plantel', () => {
    const roster = [
      { athleteId: 'a1', name: 'Ana', lastName: 'Lopez' },
      { athleteId: 'a2', name: 'Bruno', lastName: 'Diaz' },
    ];
    expect(buildUnassignedAthletes(roster, new Set()).map((r) => r.athleteId)).toEqual([
      'a2',
      'a1',
    ]);
  });
});

describe('decidePlacement', () => {
  it('omite si ya está en el programa destino', () => {
    expect(
      decidePlacement({
        targetProgramId: 'p1',
        activeEnrollmentProgramId: 'p1',
      }),
    ).toEqual({ kind: 'skip', reason: 'already_on_target' });
  });

  it('inscribe si no tiene programa activo ni origen', () => {
    expect(
      decidePlacement({
        targetProgramId: 'p1',
      }),
    ).toEqual({ kind: 'enroll' });
  });

  it('transfiere usando fromProgramId cuando viene informado', () => {
    expect(
      decidePlacement({
        targetProgramId: 'p2',
        fromProgramId: 'p1',
        activeEnrollmentProgramId: 'p1',
      }),
    ).toEqual({ kind: 'transfer', fromProgramId: 'p1' });
  });

  it('transfiere desde la inscripción activa si no mandan fromProgramId', () => {
    expect(
      decidePlacement({
        targetProgramId: 'p2',
        activeEnrollmentProgramId: 'p1',
      }),
    ).toEqual({ kind: 'transfer', fromProgramId: 'p1' });
  });

  it('omite si fromProgramId apunta al destino', () => {
    expect(
      decidePlacement({
        targetProgramId: 'p1',
        fromProgramId: 'p1',
      }),
    ).toEqual({ kind: 'skip', reason: 'already_on_target' });
  });
});
