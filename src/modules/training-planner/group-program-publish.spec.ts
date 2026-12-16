import { GroupProgramService } from './group-program.service';

describe('GroupProgramService.publishWeek / replaceSlots', () => {
  function buildPublishService(opts?: {
    weeksCount?: number;
    weekSlots?: number;
    sessions?: Array<{
      id: string;
      athleteId: string;
      blocks: unknown[];
      groupProgramSlotId?: string;
      coachStatus?: string;
    }>;
    templates?: Array<{ id: string; blocks: unknown[] }>;
  }) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service: any = Object.create(GroupProgramService.prototype);
    const program = {
      id: 'prog-1',
      weeksCount: opts?.weeksCount ?? 4,
      status: 'draft',
    };
    service.requireProgram = jest.fn().mockResolvedValue(program);
    service.programRepo = { save: jest.fn().mockResolvedValue(program) };
    service.slotRepo = {
      count: jest.fn().mockResolvedValue(opts?.weekSlots ?? 2),
      find: jest.fn().mockResolvedValue(
        (opts?.templates ?? []).map((t, i) => ({
          id: `slot-${i}`,
          workoutTemplateId: t.id,
        })),
      ),
    };
    service.sessionRepo = {
      find: jest.fn().mockResolvedValue(opts?.sessions ?? []),
      save: jest.fn().mockImplementation(async (row) => row),
    };
    service.templateRepo = {
      find: jest
        .fn()
        .mockResolvedValue(opts?.templates ?? []),
    };
    service.syncAllSessionsForProgram = jest.fn().mockResolvedValue(undefined);
    service.planner = {
      cloneSessionBlocks: jest.fn((blocks) => JSON.parse(JSON.stringify(blocks))),
      evaluateSessionBlocksSafety: jest
        .fn()
        .mockResolvedValue({ conflicts: [], warnings: [] }),
    };
    service.buildLoadMapForAthlete = jest.fn().mockResolvedValue(new Map());
    return { service, program };
  }

  it('no tira 400 si hay workouts pero no hay alumnos inscriptos', async () => {
    const { service } = buildPublishService({ weekSlots: 2, sessions: [] });
    const result = await service.publishWeek('co', 'prog-1', 1, { id: 'coach' });
    expect(result).toMatchObject({
      weekIndex: 1,
      published: 0,
      total: 0,
      needsEnrollment: true,
    });
  });

  it('rehidrata bloques vacíos desde el template y publica', async () => {
    const { service } = buildPublishService({
      weekSlots: 1,
      sessions: [
        {
          id: 'session-1',
          athleteId: 'ath-1',
          blocks: [],
          groupProgramSlotId: 'slot-0',
        },
      ],
      templates: [
        {
          id: 'tpl-1',
          blocks: [{ id: 'c1', title: 'C1', exercises: [{ id: 'ex-1' }] }],
        },
      ],
    });
    const result = await service.publishWeek('co', 'prog-1', 1, {
      id: 'coach',
      name: 'Ana',
    });
    expect(result.published).toBe(1);
    expect(result.failed).toBe(0);
    expect(service.sessionRepo.save).toHaveBeenCalled();
  });

  it('autoPublish resume semanas ya publicadas sin volver a publishWeek', async () => {
    const program = { id: 'prog-1', status: 'draft' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service: any = Object.create(GroupProgramService.prototype);
    service.requireProgram = jest.fn().mockResolvedValue(program);
    service.loadPublishedWeekIndexes = jest
      .fn()
      .mockResolvedValue(new Set([2]));
    service.sessionRepo = { count: jest.fn().mockResolvedValue(1) };
    service.programRepo = { save: jest.fn().mockResolvedValue(program) };
    service.publishWeek = jest.fn();

    const result = await service.autoPublishWeeksWithSlots('co', 'prog-1', {
      id: 'coach',
      name: 'Ana',
    });
    expect(result).toEqual({ publishedWeeks: 1, failedSessions: 1 });
    expect(service.publishWeek).not.toHaveBeenCalled();
    expect(service.programRepo.save).toHaveBeenCalled();
    expect(program.status).toBe('active');
  });

  it('publishWeek no re-sincroniza el programa ni reevalúa sesiones ya publicadas', async () => {
    const { service } = buildPublishService({
      weekSlots: 1,
      sessions: [
        {
          id: 'session-1',
          athleteId: 'ath-1',
          blocks: [{ id: 'c1' }],
          groupProgramSlotId: 'slot-0',
          coachStatus: 'published',
        },
      ],
    });
    const result = await service.publishWeek('co', 'prog-1', 1, { id: 'coach' });
    expect(result.published).toBe(1);
    expect(service.syncAllSessionsForProgram).not.toHaveBeenCalled();
    expect(service.planner.evaluateSessionBlocksSafety).not.toHaveBeenCalled();
    expect(service.sessionRepo.save).not.toHaveBeenCalled();
  });

  it('replaceSlots con lista vacía no consulta In([])', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service: any = Object.create(GroupProgramService.prototype);
    service.requireProgram = jest.fn().mockResolvedValue({
      id: 'prog-1',
      sessionsPerWeek: 3,
      weeksCount: 4,
    });
    service.templateRepo = { find: jest.fn() };
    service.slotRepo = {
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn(),
      delete: jest.fn(),
    };
    service.sessionRepo = { createQueryBuilder: jest.fn() };
    service.programRepo = { save: jest.fn() };
    service.syncAllSessionsForProgram = jest.fn();
    service.getProgramDetail = jest.fn().mockResolvedValue({ id: 'prog-1', slots: [] });

    await service.replaceSlots(
      'co',
      'prog-1',
      { slots: [] },
      { id: 'coach', name: 'Ana' },
    );
    expect(service.templateRepo.find).not.toHaveBeenCalled();
  });
});
