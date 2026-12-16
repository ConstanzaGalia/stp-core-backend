import { BadRequestException, ConflictException } from '@nestjs/common';
import { UserRole } from 'src/common/enums/enums';
import { STPSessionInstance } from 'src/entities/stp-session-instance.entity';
import { User } from 'src/entities/user.entity';
import { TrainingPlannerService } from './training-planner.service';

const SOURCE_ATHLETE = '11111111-1111-4111-8111-111111111111';
const TARGET_ATHLETE = '22222222-2222-4222-8222-222222222222';
const SOURCE_WEEK = 'macro-week-source';
const TARGET_WEEK = 'macro-week-target';
const TARGET_PLAN = 'macro-plan-target';

function athlete(id: string): User {
  return { id, role: UserRole.ATHLETE, name: 'Alumno', lastName: id.slice(0, 4) } as User;
}

function admin(): User {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    role: UserRole.STP_ADMIN,
    name: 'Coach',
    lastName: 'Test',
  } as User;
}

function sourceSession(overrides: Partial<STPSessionInstance> = {}): STPSessionInstance {
  return {
    id: 'session-source',
    athleteId: SOURCE_ATHLETE,
    macroPlanId: 'macro-plan-source',
    macroWeekId: SOURCE_WEEK,
    weekStartDate: '2026-03-02',
    weekLabel: 'Semana 1',
    sessionOrdinal: 1,
    scheduledDate: '2026-03-04',
    phase: 'hyp1',
    weekType: 'carga',
    pattern: 'empuje',
    templateId: 'libre',
    templateDayId: 'libre',
    enduranceFormat: null,
    enduranceConfig: null,
    progressionConfig: { roundTo: 2.5 },
    warnings: [],
    blocks: [
      {
        id: 'block-old',
        athleteCompletionStatus: 'completed',
        exercises: [
          {
            id: 'session-exercise-old',
            exerciseId: 'squat',
            exerciseName: 'Sentadilla',
            prescribedLoad: 80,
            actualFeedback: { rpe: 8 },
          },
        ],
      },
    ],
    feedbackStatus: 'reviewed',
    feedback: { comments: 'no copiar' },
    review: { decision: 'approved' },
    athleteCompletionStatus: 'completed',
    coachStatus: 'published',
    sourceWorkoutTemplateId: null,
    safetyConflicts: [],
    notes: 'Notas visibles',
    coachObservations: 'Privado',
    groupProgramId: 'gp-1',
    groupProgramSlotId: 'slot-1',
    isCustomized: true,
    ...overrides,
  } as STPSessionInstance;
}

function setup() {
  const saved: STPSessionInstance[] = [];
  const sessionRepo = {
    find: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn((data: Partial<STPSessionInstance>) => ({ ...data }) as STPSessionInstance),
    save: jest.fn(async (entity: STPSessionInstance) => {
      const row = {
        ...entity,
        createdAt: new Date('2026-04-01T12:00:00.000Z'),
        updatedAt: new Date('2026-04-01T12:00:00.000Z'),
      } as STPSessionInstance;
      saved.push(row);
      return row;
    }),
    update: jest.fn(async () => ({ affected: 1 })),
    softDelete: jest.fn(async () => ({ affected: 1 })),
  };
  const macroPlanRepo = {
    findOne: jest.fn(),
  };
  const userRepo = {
    findOne: jest.fn(async ({ where }: { where: { id: string } }) => athlete(where.id)),
  };
  const exerciseRepo = {
    find: jest.fn(async () => []),
  };
  const injuriesService = {
    getActiveTags: jest.fn(async () => []),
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

  const targetPlan = {
    id: TARGET_PLAN,
    athleteId: TARGET_ATHLETE,
    weeks: [
      {
        id: TARGET_WEEK,
        startDate: '2099-01-05',
        endDate: '2099-01-11',
        phase: 'str1',
        weekType: 'carga',
        weekIndex: 3,
      },
    ],
  };
  macroPlanRepo.findOne.mockResolvedValue(targetPlan);

  return {
    service,
    sessionRepo,
    macroPlanRepo,
    injuriesService,
    exerciseRepo,
    saved,
  };
}

describe('TrainingPlannerService.copyWeek / copySession', () => {
  it('clona la semana sin feedback, en draft, y remapea la fecha', async () => {
    const { service, sessionRepo, saved } = setup();
    sessionRepo.find
      .mockResolvedValueOnce([sourceSession()])
      .mockResolvedValueOnce([]);

    const result = await service.copyWeek(
      {
        sourceAthleteId: SOURCE_ATHLETE,
        sourceMacroWeekId: SOURCE_WEEK,
        targetAthleteId: TARGET_ATHLETE,
        targetMacroPlanId: TARGET_PLAN,
        targetMacroWeekId: TARGET_WEEK,
      },
      admin(),
    );

    expect(result.sessions).toHaveLength(1);
    expect(result.replacedSessionIds).toEqual([]);
    expect(result.safetyConflictCount).toBe(0);
    const copied = result.sessions[0];
    expect(copied.athleteId).toBe(TARGET_ATHLETE);
    expect(copied.macroWeekId).toBe(TARGET_WEEK);
    expect(copied.scheduledDate).toBe('2099-01-07');
    expect(copied.phase).toBe('str1');
    expect(copied.coachStatus).toBe('draft');
    expect(copied.feedback).toBeNull();
    expect(copied.review).toBeNull();
    expect(copied.groupProgramId).toBeNull();
    expect(copied.notes).toBe('Notas visibles');
    expect(copied.coachObservations).toBeNull();
    const block = copied.blocks[0] as {
      id: string;
      athleteCompletionStatus?: string;
      exercises: Array<{ actualFeedback: unknown; prescribedLoad: number }>;
    };
    expect(block.id).not.toBe('block-old');
    expect(block.athleteCompletionStatus).toBe('pending');
    expect(block.exercises[0].actualFeedback).toBeNull();
    expect(block.exercises[0].prescribedLoad).toBe(80);
    expect(saved).toHaveLength(1);
    expect(sessionRepo.softDelete).not.toHaveBeenCalled();
  });

  it('si hay sesiones en destino y no se confirma, lanza 409', async () => {
    const { service, sessionRepo } = setup();
    sessionRepo.find
      .mockResolvedValueOnce([sourceSession()])
      .mockResolvedValueOnce([{ id: 'session-existing' }]);

    await expect(
      service.copyWeek(
        {
          sourceAthleteId: SOURCE_ATHLETE,
          sourceMacroWeekId: SOURCE_WEEK,
          targetAthleteId: TARGET_ATHLETE,
          targetMacroPlanId: TARGET_PLAN,
          targetMacroWeekId: TARGET_WEEK,
        },
        admin(),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(sessionRepo.softDelete).not.toHaveBeenCalled();
  });

  it('con replaceExisting borra las sesiones destino y pega las copiadas', async () => {
    const { service, sessionRepo } = setup();
    sessionRepo.find
      .mockResolvedValueOnce([sourceSession()])
      .mockResolvedValueOnce([
        { id: 'session-old-1' },
        { id: 'session-old-2' },
      ]);

    const result = await service.copyWeek(
      {
        sourceAthleteId: SOURCE_ATHLETE,
        sourceMacroWeekId: SOURCE_WEEK,
        targetAthleteId: TARGET_ATHLETE,
        targetMacroPlanId: TARGET_PLAN,
        targetMacroWeekId: TARGET_WEEK,
        replaceExisting: true,
      },
      admin(),
    );

    expect(sessionRepo.softDelete).toHaveBeenCalled();
    expect(result.replacedSessionIds).toEqual(['session-old-1', 'session-old-2']);
    expect(result.sessions).toHaveLength(1);
  });

  it('recalcula conflictos de seguridad del alumno destino', async () => {
    const { service, sessionRepo, injuriesService, exerciseRepo } = setup();
    sessionRepo.find
      .mockResolvedValueOnce([sourceSession()])
      .mockResolvedValueOnce([]);
    injuriesService.getActiveTags.mockResolvedValue([{ key: 'no_carga_axial' }]);
    exerciseRepo.find.mockResolvedValue([
      { id: 'squat', name: 'Sentadilla', safetyTags: [{ key: 'no_carga_axial' }] },
    ]);

    const result = await service.copyWeek(
      {
        sourceAthleteId: SOURCE_ATHLETE,
        sourceMacroWeekId: SOURCE_WEEK,
        targetAthleteId: TARGET_ATHLETE,
        targetMacroPlanId: TARGET_PLAN,
        targetMacroWeekId: TARGET_WEEK,
      },
      admin(),
    );

    expect(result.safetyConflictCount).toBe(1);
    expect(result.sessions[0].coachStatus).toBe('draft');
    expect(result.sessions[0].safetyConflicts).toHaveLength(1);
  });

  it('no copia a un atleta sin esa semana de macro', async () => {
    const { service, sessionRepo, macroPlanRepo } = setup();
    macroPlanRepo.findOne.mockResolvedValue({
      id: TARGET_PLAN,
      athleteId: TARGET_ATHLETE,
      weeks: [],
    });
    sessionRepo.find.mockResolvedValue([sourceSession()]);

    await expect(
      service.copyWeek(
        {
          sourceAthleteId: SOURCE_ATHLETE,
          sourceMacroWeekId: SOURCE_WEEK,
          targetAthleteId: TARGET_ATHLETE,
          targetMacroPlanId: TARGET_PLAN,
          targetMacroWeekId: TARGET_WEEK,
        },
        admin(),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('copia una sola sesión al día pedido', async () => {
    const { service, sessionRepo } = setup();
    sessionRepo.findOne.mockResolvedValue(sourceSession());
    sessionRepo.find.mockResolvedValue([]);

    const result = await service.copySession(
      'session-source',
      {
        sourceAthleteId: SOURCE_ATHLETE,
        targetAthleteId: TARGET_ATHLETE,
        targetMacroPlanId: TARGET_PLAN,
        targetMacroWeekId: TARGET_WEEK,
        scheduledDate: '2099-01-06',
      },
      admin(),
    );

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0].scheduledDate).toBe('2099-01-06');
    expect(result.sessions[0].sessionOrdinal).toBe(1);
    expect(result.sessions[0].id).not.toBe('session-source');
    expect(result.sessions[0].templateId).toBe('libre');
    expect(result.sessions[0].templateDayId).toBe('libre');
  });

  it('en otro alumno descarta templateId del origen y de programa grupal', async () => {
    const { service, sessionRepo } = setup();
    sessionRepo.findOne.mockResolvedValue(
      sourceSession({
        templateId: 'wt-origin',
        templateDayId: 'day-origin',
        groupProgramId: 'gp-1',
      }),
    );
    sessionRepo.find.mockResolvedValue([]);

    const result = await service.copySession(
      'session-source',
      {
        sourceAthleteId: SOURCE_ATHLETE,
        targetAthleteId: TARGET_ATHLETE,
        targetMacroPlanId: TARGET_PLAN,
        targetMacroWeekId: TARGET_WEEK,
        scheduledDate: '2099-01-06',
      },
      admin(),
    );

    expect(result.sessions[0].templateId).toBe('libre');
    expect(result.sessions[0].templateDayId).toBe('libre');
    expect(result.sessions[0].groupProgramId).toBeNull();
  });

  it('no copia a una semana que ya terminó', async () => {
    const { service, macroPlanRepo } = setup();
    macroPlanRepo.findOne.mockResolvedValue({
      id: TARGET_PLAN,
      athleteId: TARGET_ATHLETE,
      weeks: [
        {
          id: TARGET_WEEK,
          startDate: '2026-03-30',
          endDate: '2026-04-05',
          phase: 'str1',
          weekType: 'carga',
          weekIndex: 2,
        },
      ],
    });

    await expect(
      service.copyWeek(
        {
          sourceAthleteId: SOURCE_ATHLETE,
          sourceMacroWeekId: SOURCE_WEEK,
          targetAthleteId: TARGET_ATHLETE,
          targetMacroPlanId: TARGET_PLAN,
          targetMacroWeekId: TARGET_WEEK,
        },
        admin(),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
