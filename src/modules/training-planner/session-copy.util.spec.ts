import {
  buildCopiedWeekLabel,
  clampYmd,
  cloneBlocksForCopy,
  countSessionsWithSafetyConflicts,
  daysBetweenYmd,
  findMacroWeekById,
  isWeekOpenForPaste,
  mapCopiedSessionDate,
  nextSessionOrdinal,
  resolveCopiedTemplateAnchor,
  isLibreSessionPattern,
} from './session-copy.util';

describe('cloneBlocksForCopy', () => {
  it('genera IDs nuevos y limpia feedback y asistencia', () => {
    const cloned = cloneBlocksForCopy(
      [
        {
          id: 'block-old',
          name: 'C1',
          athleteCompletionStatus: 'completed',
          exercises: [
            {
              id: 'session-exercise-old',
              exerciseId: 'squat',
              prescribedLoad: 80,
              prescribedReps: '8',
              actualFeedback: { actualReps: 8, rpe: 7 },
              warnings: ['vieja'],
            },
          ],
        },
      ],
      {
        block: () => 'block-new',
        exercise: () => 'session-exercise-new',
      },
    );

    expect(cloned).toEqual([
      {
        id: 'block-new',
        name: 'C1',
        athleteCompletionStatus: 'pending',
        exercises: [
          {
            id: 'session-exercise-new',
            exerciseId: 'squat',
            prescribedLoad: 80,
            prescribedReps: '8',
            actualFeedback: null,
            warnings: ['vieja'],
          },
        ],
      },
    ]);
  });

  it('devuelve [] si blocks no es un array', () => {
    expect(cloneBlocksForCopy(undefined as unknown as unknown[])).toEqual([]);
  });
});

describe('mapCopiedSessionDate', () => {
  it('conserva el offset relativo al inicio de semana', () => {
    expect(
      mapCopiedSessionDate({
        sourceScheduledDate: '2026-03-04',
        sourceWeekStartDate: '2026-03-02',
        targetWeekStartDate: '2026-04-06',
        targetWeekEndDate: '2026-04-12',
      }),
    ).toBe('2026-04-08');
  });

  it('clampa al final si el offset se pasa del rango destino', () => {
    expect(
      mapCopiedSessionDate({
        sourceScheduledDate: '2026-03-08',
        sourceWeekStartDate: '2026-03-02',
        targetWeekStartDate: '2026-04-06',
        targetWeekEndDate: '2026-04-08',
      }),
    ).toBe('2026-04-08');
  });

  it('clampa al inicio si el offset queda antes del rango', () => {
    expect(clampYmd('2026-04-01', '2026-04-06', '2026-04-12')).toBe(
      '2026-04-06',
    );
  });
});

describe('daysBetweenYmd', () => {
  it('cuenta días civiles sin desfase UTC', () => {
    expect(daysBetweenYmd('2026-03-02', '2026-03-05')).toBe(3);
    expect(daysBetweenYmd('2026-03-05', '2026-03-02')).toBe(-3);
  });
});

describe('findMacroWeekById', () => {
  const weeks = [
    {
      id: 'macro-week-1',
      startDate: '2026-04-06',
      endDate: '2026-04-12',
      phase: 'hyp1',
      weekType: 'carga',
      weekIndex: 2,
    },
  ];

  it('devuelve la semana pedida', () => {
    expect(findMacroWeekById(weeks, 'macro-week-1')).toEqual({
      id: 'macro-week-1',
      startDate: '2026-04-06',
      endDate: '2026-04-12',
      phase: 'hyp1',
      weekType: 'carga',
      weekIndex: 2,
    });
  });

  it('devuelve null si no existe o le faltan fechas', () => {
    expect(findMacroWeekById(weeks, 'missing')).toBeNull();
    expect(
      findMacroWeekById([{ id: 'x', startDate: '2026-01-01' }], 'x'),
    ).toBeNull();
  });
});

describe('isWeekOpenForPaste', () => {
  it('permite la semana actual y las futuras', () => {
    expect(
      isWeekOpenForPaste({ endDate: '2026-12-13' }, '2026-12-09'),
    ).toBe(true);
    expect(
      isWeekOpenForPaste({ endDate: '2026-12-20' }, '2026-12-09'),
    ).toBe(true);
  });

  it('bloquea una semana que ya terminó', () => {
    expect(
      isWeekOpenForPaste({ endDate: '2026-12-06' }, '2026-12-09'),
    ).toBe(false);
  });
});

describe('buildCopiedWeekLabel / ordinals / safety count', () => {
  it('arma la etiqueta con el índice', () => {
    expect(
      buildCopiedWeekLabel({
        id: 'w',
        startDate: '2026-01-05',
        endDate: '2026-01-11',
        weekIndex: 4,
      }),
    ).toBe('Semana 4');
  });

  it('calcula el siguiente ordinal', () => {
    expect(nextSessionOrdinal([])).toBe(1);
    expect(nextSessionOrdinal([1, 3])).toBe(4);
  });

  it('cuenta sesiones con conflictos de seguridad', () => {
    expect(
      countSessionsWithSafetyConflicts([
        { safetyConflicts: [] },
        { safetyConflicts: [{ exerciseId: 'a' }] },
        {},
      ]),
    ).toBe(1);
  });
});

describe('isLibreSessionPattern', () => {
  it('distingue sesión libre de extra estructurada', () => {
    expect(isLibreSessionPattern('libre')).toBe(true);
    expect(isLibreSessionPattern(' empuje ')).toBe(false);
    expect(isLibreSessionPattern(null)).toBe(false);
  });
});

describe('resolveCopiedTemplateAnchor', () => {
  it('en otro alumno usa libre, aunque el origen tenga template propio', () => {
    expect(
      resolveCopiedTemplateAnchor({
        sourceTemplateId: 'wt-origin',
        sourceTemplateDayId: 'day-origin',
        sameAthlete: false,
      }),
    ).toEqual({ templateId: 'libre', templateDayId: 'libre' });
  });

  it('en el mismo alumno conserva el template semanal', () => {
    expect(
      resolveCopiedTemplateAnchor({
        sourceTemplateId: 'wt-origin',
        sourceTemplateDayId: 'day-origin',
        sameAthlete: true,
      }),
    ).toEqual({ templateId: 'wt-origin', templateDayId: 'day-origin' });
  });

  it('nunca conserva anclas de programa grupal', () => {
    expect(
      resolveCopiedTemplateAnchor({
        sourceTemplateId: 'group-program',
        sourceTemplateDayId: 'slot-1',
        sameAthlete: true,
      }),
    ).toEqual({ templateId: 'libre', templateDayId: 'libre' });
  });
});
