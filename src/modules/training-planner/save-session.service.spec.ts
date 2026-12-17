import { UserRole } from 'src/common/enums/enums';
import { STPSessionInstance } from 'src/entities/stp-session-instance.entity';
import { User } from 'src/entities/user.entity';
import { TrainingPlannerService } from './training-planner.service';

const ATHLETE = '22222222-2222-4222-8222-222222222222';
const WEEK = 'macro-week-target';
const PLAN = 'macro-plan-target';

const COPIED_BLOCKS = [
  {
    id: 'block-copied',
    exercises: [
      {
        id: 'session-exercise-copied',
        exerciseId: 'squat',
        exerciseName: 'Sentadilla',
        prescribedLoad: 80,
      },
    ],
  },
];

function admin(): User {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    role: UserRole.STP_ADMIN,
    name: 'Coach',
    lastName: 'Test',
  } as User;
}

function existingSession(
  overrides: Partial<STPSessionInstance> = {},
): STPSessionInstance {
  return {
    id: 'session-copied',
    athleteId: ATHLETE,
    macroPlanId: PLAN,
    macroWeekId: WEEK,
    weekStartDate: '2099-01-05',
    weekLabel: 'Semana 3',
    sessionOrdinal: 1,
    scheduledDate: '2099-01-06',
    phase: 'str1',
    weekType: 'carga',
    pattern: 'empuje',
    templateId: 'libre',
    templateDayId: 'libre',
    enduranceFormat: null,
    enduranceConfig: null,
    progressionConfig: { roundTo: 2.5 },
    warnings: [],
    blocks: COPIED_BLOCKS,
    feedbackStatus: 'none',
    feedback: null,
    review: null,
    athleteCompletionStatus: 'pending',
    coachStatus: 'draft',
    sourceWorkoutTemplateId: null,
    safetyConflicts: [],
    notes: null,
    coachObservations: null,
    groupProgramId: null,
    groupProgramSlotId: null,
    isCustomized: false,
    ...overrides,
  } as STPSessionInstance;
}

function savePayload(
  existing: STPSessionInstance,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: existing.id,
    athleteId: existing.athleteId,
    macroPlanId: existing.macroPlanId,
    macroWeekId: existing.macroWeekId,
    weekStartDate: existing.weekStartDate,
    weekLabel: existing.weekLabel,
    sessionOrdinal: existing.sessionOrdinal,
    scheduledDate: existing.scheduledDate,
    phase: existing.phase,
    weekType: existing.weekType,
    pattern: existing.pattern,
    templateId: existing.templateId,
    templateDayId: existing.templateDayId,
    progressionConfig: existing.progressionConfig,
    athleteCompletionStatus: existing.athleteCompletionStatus,
    ...overrides,
  };
}

function setup(existing: STPSessionInstance | null) {
  const sessionRepo = {
    find: jest.fn(),
    findOne: jest.fn(async () => existing),
    create: jest.fn((data: Partial<STPSessionInstance>) => ({ ...data })),
    save: jest.fn(async (entity: STPSessionInstance) => ({
      ...entity,
      createdAt: new Date('2026-04-01T12:00:00.000Z'),
      updatedAt: new Date('2026-04-01T12:00:00.000Z'),
    })),
    update: jest.fn(),
    softDelete: jest.fn(),
  };
  const macroPlanRepo = {
    findOne: jest.fn(async () => ({
      id: PLAN,
      athleteId: ATHLETE,
      weeks: [
        {
          id: WEEK,
          startDate: '2099-01-05',
          endDate: '2099-01-11',
          phase: 'str1',
          weekType: 'carga',
          weekIndex: 3,
        },
      ],
    })),
  };
  const exerciseRepo = {
    find: jest.fn(async () => []),
  };
  const injuriesService = {
    getActiveTags: jest.fn(async () => []),
  };
  const userRepo = {
    findOne: jest.fn(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      role: UserRole.ATHLETE,
      name: 'Alumno',
      lastName: 'Test',
    })),
  };
  const never = {} as never;
  const service = new TrainingPlannerService(
    never,
    macroPlanRepo as never,
    never,
    sessionRepo as never,
    never,
    never,
    exerciseRepo as never,
    never,
    never,
    never,
    never,
    never,
    never,
    userRepo as never,
    never,
    never,
    injuriesService as never,
    never,
    never,
  );
  return { service, sessionRepo };
}

describe('TrainingPlannerService.saveSession after copy/publish', () => {
  it('un save con blocks=[] no borra circuitos de una sesión copiada', async () => {
    const existing = existingSession();
    const { service, sessionRepo } = setup(existing);

    await service.saveSession(
      savePayload(existing, {
        blocks: [],
        coachStatus: 'draft',
      }) as never,
      admin(),
    );

    const saved = sessionRepo.save.mock.calls[0][0] as STPSessionInstance;
    expect(saved.blocks).toEqual(COPIED_BLOCKS);
    expect(saved.coachStatus).toBe('draft');
  });

  it('allowEmptyBlocks sí permite vaciar circuitos a propósito', async () => {
    const existing = existingSession();
    const { service, sessionRepo } = setup(existing);

    await service.saveSession(
      savePayload(existing, {
        blocks: [],
        allowEmptyBlocks: true,
        coachStatus: 'draft',
      }) as never,
      admin(),
    );

    const saved = sessionRepo.save.mock.calls[0][0] as STPSessionInstance;
    expect(saved.blocks).toEqual([]);
  });

  it('un save en draft no despublica una sesión ya publicada', async () => {
    const existing = existingSession({ coachStatus: 'published' });
    const { service, sessionRepo } = setup(existing);

    const result = await service.saveSession(
      savePayload(existing, {
        notes: 'ajuste de carga',
        coachStatus: 'draft',
      }) as never,
      admin(),
    );

    const saved = sessionRepo.save.mock.calls[0][0] as STPSessionInstance;
    expect(saved.coachStatus).toBe('published');
    expect(result.coachStatus).toBe('published');
  });

  it('publishSession deja visible al atleta una sesión copiada con circuitos', async () => {
    const existing = existingSession({ coachStatus: 'draft' });
    const { service, sessionRepo } = setup(existing);

    const result = await service.publishSession(existing.id, ATHLETE, admin());

    const saved = sessionRepo.save.mock.calls[0][0] as STPSessionInstance;
    expect(saved.coachStatus).toBe('published');
    expect(result.coachStatus).toBe('published');
  });

  it('publishSession publica una sesión libre copiada aunque no tenga circuitos', async () => {
    const existing = existingSession({
      coachStatus: 'draft',
      pattern: 'libre',
      blocks: [],
      notes: 'Salida de running 30 min',
    });
    const { service, sessionRepo } = setup(existing);

    const result = await service.publishSession(existing.id, ATHLETE, admin());

    const saved = sessionRepo.save.mock.calls[0][0] as STPSessionInstance;
    expect(saved.coachStatus).toBe('published');
    expect(result.coachStatus).toBe('published');
  });

  it('publishSession sigue rechazando una sesión estructurada sin circuitos', async () => {
    const existing = existingSession({
      coachStatus: 'draft',
      pattern: 'empuje',
      blocks: [],
    });
    const { service } = setup(existing);

    await expect(
      service.publishSession(existing.id, ATHLETE, admin()),
    ).rejects.toThrow('No se puede publicar una sesión sin circuitos.');
  });
});

describe('TrainingPlannerService.saveSession staff attribution', () => {
  const coach = admin();

  it('una sesión nueva sella creador y último ajuste con el usuario logueado', async () => {
    const { service, sessionRepo } = setup(null);
    const payload = savePayload(existingSession({ id: 'session-new' }), {
      id: 'session-new',
    });

    await service.saveSession(payload as never, coach);

    const saved = sessionRepo.save.mock.calls[0][0] as STPSessionInstance;
    expect(saved.createdByUserId).toBe(coach.id);
    expect(saved.createdByName).toBe('Coach Test');
    expect(saved.lastSavedByUserId).toBe(coach.id);
    expect(saved.lastSavedByName).toBe('Coach Test');
  });

  it('una sesión legacy sin creador backfillea creador y ajustes al guardar', async () => {
    const existing = existingSession({
      createdByUserId: null,
      createdByName: null,
      lastSavedByUserId: null,
      lastSavedByName: null,
    });
    const { service, sessionRepo } = setup(existing);

    await service.saveSession(
      savePayload(existing, { notes: 'ajuste' }) as never,
      coach,
    );

    const saved = sessionRepo.save.mock.calls[0][0] as STPSessionInstance;
    expect(saved.createdByUserId).toBe(coach.id);
    expect(saved.createdByName).toBe('Coach Test');
    expect(saved.lastSavedByUserId).toBe(coach.id);
    expect(saved.lastSavedByName).toBe('Coach Test');
  });

  it('si ya hay creador, un ajuste solo cambia lastSavedBy', async () => {
    const existing = existingSession({
      createdByUserId: '11111111-1111-4111-8111-111111111111',
      createdByName: 'Ana Perez',
      lastSavedByUserId: '11111111-1111-4111-8111-111111111111',
      lastSavedByName: 'Ana Perez',
    });
    const { service, sessionRepo } = setup(existing);

    await service.saveSession(
      savePayload(existing, { notes: 'otro ajuste' }) as never,
      coach,
    );

    const saved = sessionRepo.save.mock.calls[0][0] as STPSessionInstance;
    expect(saved.createdByUserId).toBe('11111111-1111-4111-8111-111111111111');
    expect(saved.createdByName).toBe('Ana Perez');
    expect(saved.lastSavedByUserId).toBe(coach.id);
    expect(saved.lastSavedByName).toBe('Coach Test');
  });

  it('publishSession backfillea creador si faltaba', async () => {
    const existing = existingSession({
      coachStatus: 'draft',
      createdByUserId: null,
      createdByName: null,
    });
    const { service, sessionRepo } = setup(existing);

    await service.publishSession(existing.id, ATHLETE, coach);

    const saved = sessionRepo.save.mock.calls[0][0] as STPSessionInstance;
    expect(saved.createdByUserId).toBe(coach.id);
    expect(saved.createdByName).toBe('Coach Test');
    expect(saved.lastSavedByUserId).toBe(coach.id);
    expect(saved.lastSavedByName).toBe('Coach Test');
  });
});
