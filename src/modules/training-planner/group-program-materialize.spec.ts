import { GroupProgramService } from './group-program.service';

describe('GroupProgramService.materializeSessionsForAthlete', () => {
  function buildService(opts?: {
    slots?: Array<{
      id: string;
      weekIndex: number;
      sessionOrdinal: number;
      workoutTemplateId: string;
      weekType?: string;
    }>;
    templates?: Array<{ id: string; blocks: unknown[]; pattern?: string }>;
    existing?: Array<{
      id: string;
      groupProgramSlotId: string;
      blocks?: unknown[];
      isCustomized?: boolean;
      feedbackStatus?: string;
    }>;
    conflicts?: unknown[];
  }) {
    const slots = opts?.slots ?? [
      {
        id: 'slot-1',
        weekIndex: 1,
        sessionOrdinal: 1,
        workoutTemplateId: 'tpl-1',
        weekType: 'carga',
      },
    ];
    const templates = opts?.templates ?? [
      {
        id: 'tpl-1',
        blocks: [{ id: 'c1', exercises: [{ exerciseId: 'ex-1' }] }],
        pattern: 'empuje',
      },
    ];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service: any = Object.create(GroupProgramService.prototype);
    service.enrollRepo = {
      findOne: jest.fn().mockResolvedValue({
        programId: 'prog-1',
        athleteId: 'ath-1',
        status: 'active',
        startWeekIndex: 1,
        scheduleAnchorDate: '2026-12-14',
        trainingDays: [0, 2, 4],
      }),
    };
    service.slotRepo = { find: jest.fn().mockResolvedValue(slots) };
    service.templateRepo = { find: jest.fn().mockResolvedValue(templates) };
    service.sessionRepo = {
      find: jest.fn().mockResolvedValue(opts?.existing ?? []),
      create: jest.fn((row) => row),
      save: jest.fn(async (rows) => rows),
      softDelete: jest.fn().mockResolvedValue(undefined),
    };
    service.planner = {
      cloneSessionBlocks: jest.fn((blocks) =>
        JSON.parse(JSON.stringify(blocks)),
      ),
      evaluateManySessionBlocksSafety: jest.fn().mockResolvedValue(
        slots.map(() => ({
          conflicts: opts?.conflicts ?? [],
          warnings: opts?.conflicts?.length
            ? ['Conflicto de lesión: x']
            : [],
        })),
      ),
    };
    service.buildLoadMapForAthlete = jest.fn().mockResolvedValue(new Map());
    return { service, slots };
  }

  const program = {
    id: 'prog-1',
    weeksCount: 4,
    sessionsPerWeek: 3,
    phase: 'hipertrofia_2',
    trainingDays: [0, 2, 4],
  };
  const actor = { id: 'coach', name: 'Ana' };

  it('publica las sesiones nuevas para que el atleta las vea al inscribir', async () => {
    const { service } = buildService();
    const result = await service.materializeSessionsForAthlete(
      program,
      'ath-1',
      actor,
    );
    expect(result).toEqual({ created: 1, hadExisting: false });
    expect(service.sessionRepo.save).toHaveBeenCalled();
    const saved = service.sessionRepo.save.mock.calls[0][0];
    expect(saved[0].coachStatus).toBe('published');
    expect(service.planner.evaluateManySessionBlocksSafety).toHaveBeenCalledTimes(
      1,
    );
  });

  it('deja en borrador si hay conflicto de lesión', async () => {
    const { service } = buildService({
      conflicts: [{ exerciseId: 'ex-1', conflictingTagKeys: ['no_impacto'] }],
    });
    await service.materializeSessionsForAthlete(program, 'ath-1', actor);
    const saved = service.sessionRepo.save.mock.calls[0][0];
    expect(saved[0].coachStatus).toBe('draft');
  });

  it('no consulta templates con In([]) si no hay slots', async () => {
    const { service } = buildService({ slots: [], templates: [] });
    const result = await service.materializeSessionsForAthlete(
      program,
      'ath-1',
      actor,
    );
    expect(result).toEqual({ created: 0, hadExisting: false });
    expect(service.templateRepo.find).not.toHaveBeenCalled();
    expect(service.sessionRepo.save).not.toHaveBeenCalled();
  });

  it('omite slots que ya tienen sesión', async () => {
    const { service } = buildService({
      existing: [{ id: 's1', groupProgramSlotId: 'slot-1' }],
    });
    const result = await service.materializeSessionsForAthlete(
      program,
      'ath-1',
      actor,
    );
    expect(result).toEqual({ created: 0, hadExisting: true });
    expect(service.sessionRepo.save).not.toHaveBeenCalled();
  });

  it('reemplaza copias vacías para poder publicar el workout', async () => {
    const { service } = buildService({
      existing: [
        {
          id: 'empty-1',
          groupProgramSlotId: 'slot-1',
          blocks: [],
          isCustomized: false,
          feedbackStatus: 'none',
        },
      ],
    });
    const result = await service.materializeSessionsForAthlete(
      program,
      'ath-1',
      actor,
    );
    expect(service.sessionRepo.softDelete).toHaveBeenCalledWith({ id: 'empty-1' });
    expect(result.created).toBe(1);
    const saved = service.sessionRepo.save.mock.calls[0][0];
    expect(saved[0].coachStatus).toBe('published');
  });
});

describe('GroupProgramService.materializeAthleteCalendar', () => {
  it('no re-sincroniza copias si el atleta acaba de entrar', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service: any = Object.create(GroupProgramService.prototype);
    service.materializeSessionsForAthlete = jest
      .fn()
      .mockResolvedValue({ created: 3, hadExisting: false });
    service.syncLinkedSessionsForAthlete = jest.fn();

    await service.materializeAthleteCalendar({ id: 'prog-1' }, 'ath-1', {
      id: 'coach',
    });
    expect(service.syncLinkedSessionsForAthlete).not.toHaveBeenCalled();
  });

  it('re-sincroniza si el atleta ya tenía sesiones', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service: any = Object.create(GroupProgramService.prototype);
    service.materializeSessionsForAthlete = jest
      .fn()
      .mockResolvedValue({ created: 0, hadExisting: true });
    service.syncLinkedSessionsForAthlete = jest.fn();

    await service.materializeAthleteCalendar({ id: 'prog-1' }, 'ath-1', {
      id: 'coach',
    });
    expect(service.syncLinkedSessionsForAthlete).toHaveBeenCalled();
  });
});

describe('GroupProgramService.promoteSafeDraftGroupSessions', () => {
  it('publica borradores con circuitos y sin conflicto de lesión', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service: any = Object.create(GroupProgramService.prototype);
    const draft = {
      id: 's1',
      coachStatus: 'draft',
      isCustomized: false,
      safetyConflicts: [],
      blocks: [{ id: 'c1' }],
    };
    service.sessionRepo = {
      find: jest.fn().mockResolvedValue([draft]),
      save: jest.fn(async (rows) => rows),
    };

    const n = await service.promoteSafeDraftGroupSessions('prog-1');
    expect(n).toBe(1);
    expect(draft.coachStatus).toBe('published');
    expect(service.sessionRepo.save).toHaveBeenCalled();
  });

  it('no publica si hay lesión activa o la sesión está vacía', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service: any = Object.create(GroupProgramService.prototype);
    service.sessionRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 's1',
          coachStatus: 'draft',
          isCustomized: false,
          safetyConflicts: [{ exerciseId: 'ex-1' }],
          blocks: [{ id: 'c1' }],
        },
        {
          id: 's2',
          coachStatus: 'draft',
          isCustomized: false,
          safetyConflicts: [],
          blocks: [],
        },
      ]),
      save: jest.fn(),
    };

    const n = await service.promoteSafeDraftGroupSessions('prog-1');
    expect(n).toBe(0);
    expect(service.sessionRepo.save).not.toHaveBeenCalled();
  });
});
