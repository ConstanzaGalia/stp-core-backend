import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { STPGroupProgram } from 'src/entities/stp-group-program.entity';
import { STPGroupProgramSlot } from 'src/entities/stp-group-program-slot.entity';
import { STPGroupProgramEnrollment } from 'src/entities/stp-group-program-enrollment.entity';
import { STPSessionInstance } from 'src/entities/stp-session-instance.entity';
import { STPWorkoutTemplate } from 'src/entities/stp-workout-template.entity';
import {
  AthleteInvitation,
  InvitationStatus,
} from 'src/entities/athlete-invitation.entity';
import { User } from 'src/entities/user.entity';
import { calendarDateInArgentina } from 'src/common/utils/date-only.util';
import { TrainingPlannerService } from './training-planner.service';
import { mergeSessionWarnings } from './session-safety.util';
import {
  addDaysYmd,
  defaultTrainingDaysForFrequency,
  mondayOfWeekContaining,
  resolveEnrollmentScheduleAnchor,
  scheduledDateForAthleteSlot,
  weekStartDateForProgram,
} from './group-program-date.util';
import {
  buildUnassignedAthletes,
  computeEnrollmentProgress,
  decidePlacement,
} from './group-program-phase-map.util';
import {
  CreateGroupProgramDto,
  EnrollGroupProgramDto,
  PlaceGroupProgramAthletesDto,
  ReplaceGroupProgramSlotsDto,
  TransferGroupProgramDto,
  UpdateGroupProgramDto,
} from './dto/group-program.dto';

type MacroWeekLike = {
  id: string;
  weekIndex: number;
  startDate: string;
  endDate: string;
  phase: string | null;
  weekType: string;
  notes?: string;
  eventGoal?: string;
  excludedTemplateDayIds?: string[];
};

function staffName(user: User): string {
  const parts = [user.name, user.lastName].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : user.email ?? 'Staff';
}

function macroWeekIdFor(programId: string, weekIndex: number): string {
  return `group-program-${programId}-w-${weekIndex}`;
}

function applySuggestedLoads(
  blocks: unknown[],
  loadByExerciseId: Map<string, number>,
): unknown[] {
  if (!Array.isArray(blocks) || loadByExerciseId.size === 0) return blocks;
  return blocks.map((block) => {
    if (!block || typeof block !== 'object') return block;
    const b = block as Record<string, unknown>;
    const exercises = Array.isArray(b.exercises) ? b.exercises : [];
    return {
      ...b,
      exercises: exercises.map((ex) => {
        if (!ex || typeof ex !== 'object') return ex;
        const e = ex as Record<string, unknown>;
        const exerciseId =
          typeof e.exerciseId === 'string' ? e.exerciseId.trim() : '';
        const currentLoad =
          typeof e.prescribedLoad === 'number' ? e.prescribedLoad : 0;
        const suggested = exerciseId ? loadByExerciseId.get(exerciseId) : undefined;
        if (suggested != null && suggested > 0 && currentLoad <= 0) {
          return { ...e, prescribedLoad: suggested };
        }
        return e;
      }),
    };
  });
}

function templateBlocksAreUsable(blocks: unknown): blocks is unknown[] {
  return Array.isArray(blocks) && blocks.length > 0;
}

function daysBetweenYmd(fromYmd: string, toYmd: string): number {
  const from = Date.parse(`${fromYmd.slice(0, 10)}T12:00:00.000Z`);
  const to = Date.parse(`${toYmd.slice(0, 10)}T12:00:00.000Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return Math.floor((to - from) / 86_400_000);
}

@Injectable()
export class GroupProgramService {
  constructor(
    @InjectRepository(STPGroupProgram)
    private readonly programRepo: Repository<STPGroupProgram>,
    @InjectRepository(STPGroupProgramSlot)
    private readonly slotRepo: Repository<STPGroupProgramSlot>,
    @InjectRepository(STPGroupProgramEnrollment)
    private readonly enrollRepo: Repository<STPGroupProgramEnrollment>,
    @InjectRepository(STPSessionInstance)
    private readonly sessionRepo: Repository<STPSessionInstance>,
    @InjectRepository(STPWorkoutTemplate)
    private readonly templateRepo: Repository<STPWorkoutTemplate>,
    @InjectRepository(AthleteInvitation)
    private readonly invitationRepo: Repository<AthleteInvitation>,
    @Inject(forwardRef(() => TrainingPlannerService))
    private readonly planner: TrainingPlannerService,
  ) {}

  async listPrograms(companyId: string) {
    const rows = await this.programRepo.find({
      where: { companyId },
      order: { updatedAt: 'DESC' },
    });
    const counts = await this.enrollRepo
      .createQueryBuilder('e')
      .select('e.program_id', 'programId')
      .addSelect('COUNT(*)', 'count')
      .where('e.status = :status', { status: 'active' })
      .groupBy('e.program_id')
      .getRawMany<{ programId: string; count: string }>();
    const countMap = new Map(counts.map((c) => [c.programId, Number(c.count)]));
    return rows.map((p) => this.serializeProgram(p, countMap.get(p.id) ?? 0));
  }

  async getProgramDetail(
    companyId: string,
    programId: string,
    actor?: User,
  ) {
    const program = await this.requireProgram(companyId, programId);
    if (actor) {
      await this.ensurePublishedCopies(program, actor);
    }
    const [slots, enrollments] = await Promise.all([
      this.slotRepo.find({
        where: { programId },
        order: { weekIndex: 'ASC', sessionOrdinal: 'ASC' },
      }),
      this.enrollRepo.find({ where: { programId, status: 'active' } }),
    ]);
    return {
      ...this.serializeProgram(program, enrollments.length),
      slots: slots.map((s) => this.serializeSlot(s)),
      enrollments: enrollments.map((e) => this.serializeEnrollment(e)),
    };
  }

  async createProgram(companyId: string, dto: CreateGroupProgramDto, actor: User) {
    const sessionsPerWeek = dto.sessionsPerWeek;
    this.validateSessionsPerWeek(sessionsPerWeek);
    const trainingDays =
      dto.trainingDays && dto.trainingDays.length > 0
        ? this.normalizeAthleteTrainingDays(dto.trainingDays, sessionsPerWeek)
        : defaultTrainingDaysForFrequency(sessionsPerWeek);
    const today = calendarDateInArgentina();
    const entity = this.programRepo.create({
      companyId,
      name: dto.name.trim(),
      shortName: dto.shortName?.trim() || dto.name.trim().slice(0, 24),
      description: dto.description?.trim() || null,
      phase: dto.phase?.trim() || 'adaptacion',
      // Metadata de creación; no condiciona el calendario de cada atleta.
      startDate: (dto.startDate?.slice(0, 10) || today).slice(0, 10),
      weeksCount: dto.weeksCount,
      sessionsPerWeek,
      trainingDays,
      status: 'draft',
      createdByUserId: actor.id,
      createdByName: staffName(actor),
      lastEditedByUserId: actor.id,
      lastEditedByName: staffName(actor),
    });
    const saved = await this.programRepo.save(entity);
    return this.serializeProgram(saved, 0);
  }

  async updateProgram(
    companyId: string,
    programId: string,
    dto: UpdateGroupProgramDto,
    actor: User,
  ) {
    const entity = await this.requireProgram(companyId, programId);
    const previousWeeks = entity.weeksCount;
    const previousSessionsPerWeek = entity.sessionsPerWeek ?? 3;

    if (dto.sessionsPerWeek !== undefined) {
      this.validateSessionsPerWeek(dto.sessionsPerWeek);
      entity.sessionsPerWeek = dto.sessionsPerWeek;
    }
    if (dto.trainingDays) {
      entity.trainingDays = this.normalizeAthleteTrainingDays(
        dto.trainingDays,
        entity.sessionsPerWeek,
      );
    }
    if (dto.name !== undefined) entity.name = dto.name.trim();
    if (dto.shortName !== undefined) {
      entity.shortName = dto.shortName?.trim() || entity.name.slice(0, 24);
    }
    if (dto.description !== undefined) {
      entity.description = dto.description?.trim() || null;
    }
    if (dto.phase !== undefined) entity.phase = dto.phase.trim();
    if (dto.startDate !== undefined) entity.startDate = dto.startDate.slice(0, 10);
    if (dto.weeksCount !== undefined) {
      if (!Number.isInteger(dto.weeksCount) || dto.weeksCount < 1 || dto.weeksCount > 52) {
        throw new BadRequestException('weeksCount debe ser 1–52.');
      }
      entity.weeksCount = dto.weeksCount;
    }
    if (dto.status !== undefined) entity.status = dto.status;
    entity.lastEditedByUserId = actor.id;
    entity.lastEditedByName = staffName(actor);
    const saved = await this.programRepo.save(entity);
    if (saved.weeksCount < previousWeeks) {
      await this.pruneWeeksBeyond(saved.id, saved.weeksCount);
    }
    if (saved.sessionsPerWeek < previousSessionsPerWeek) {
      await this.pruneSessionsBeyond(saved.id, saved.sessionsPerWeek);
    }
    await this.syncAllSessionsForProgram(saved.id, actor);
    return this.serializeProgram(saved, await this.countActiveEnrollments(saved.id));
  }

  private async deleteSlotsAndLinkedSessions(removeIds: string[]) {
    if (removeIds.length === 0) return;
    await this.sessionRepo
      .createQueryBuilder()
      .softDelete()
      .where('group_program_slot_id IN (:...removeIds)', { removeIds })
      .andWhere('is_customized = false')
      .andWhere('feedback_status = :none', { none: 'none' })
      .execute();
    await this.slotRepo.delete({ id: In(removeIds) });
  }

  /** Elimina slots (y sesiones no customizadas sin feedback) de semanas fuera de rango. */
  private async pruneWeeksBeyond(programId: string, weeksCount: number) {
    const excess = await this.slotRepo
      .createQueryBuilder('s')
      .where('s.program_id = :programId', { programId })
      .andWhere('s.week_index > :weeksCount', { weeksCount })
      .getMany();
    await this.deleteSlotsAndLinkedSessions(excess.map((s) => s.id));
  }

  /** Elimina slots (y sesiones no customizadas sin feedback) de ordinales fuera de frecuencia. */
  private async pruneSessionsBeyond(programId: string, sessionsPerWeek: number) {
    const excess = await this.slotRepo
      .createQueryBuilder('s')
      .where('s.program_id = :programId', { programId })
      .andWhere('s.session_ordinal > :sessionsPerWeek', { sessionsPerWeek })
      .getMany();
    await this.deleteSlotsAndLinkedSessions(excess.map((s) => s.id));
  }

  async replaceSlots(
    companyId: string,
    programId: string,
    dto: ReplaceGroupProgramSlotsDto,
    actor: User,
  ) {
    const program = await this.requireProgram(companyId, programId);
    const maxOrdinal = program.sessionsPerWeek ?? 3;
    for (const slot of dto.slots) {
      if (slot.sessionOrdinal < 1 || slot.sessionOrdinal > maxOrdinal) {
        throw new BadRequestException(
          `sessionOrdinal debe estar entre 1 y ${maxOrdinal}.`,
        );
      }
      if (slot.weekIndex < 1 || slot.weekIndex > program.weeksCount) {
        throw new BadRequestException('weekIndex fuera del rango del mesociclo.');
      }
    }

    const templateIds = [
      ...new Set(dto.slots.map((s) => s.workoutTemplateId).filter(Boolean)),
    ];
    if (templateIds.length > 0) {
      const templates = await this.templateRepo.find({
        where: { id: In(templateIds), companyId, isActive: true },
      });
      if (templates.length !== templateIds.length) {
        throw new BadRequestException(
          'Uno o más workouts no existen en este centro.',
        );
      }
    }

    const existing = await this.slotRepo.find({ where: { programId } });
    const key = (w: number, o: number) => `${w}:${o}`;
    const existingByKey = new Map(
      existing.map((s) => [key(s.weekIndex, s.sessionOrdinal), s]),
    );
    const seenKeys = new Set<string>();

    for (const input of dto.slots) {
      const k = key(input.weekIndex, input.sessionOrdinal);
      seenKeys.add(k);
      const prev = existingByKey.get(k);
      if (prev) {
        prev.workoutTemplateId = input.workoutTemplateId;
        prev.weekType = input.weekType ?? 'carga';
        prev.sessionOrdinal = input.sessionOrdinal;
        prev.dayOfWeek = input.dayOfWeek ?? null;
        prev.prescriptionOverrides = input.prescriptionOverrides ?? null;
        prev.notes = input.notes ?? null;
        await this.slotRepo.save(prev);
      } else {
        await this.slotRepo.save(
          this.slotRepo.create({
            programId,
            weekIndex: input.weekIndex,
            dayOfWeek: input.dayOfWeek ?? null,
            sessionOrdinal: input.sessionOrdinal,
            workoutTemplateId: input.workoutTemplateId,
            weekType: input.weekType ?? 'carga',
            prescriptionOverrides: input.prescriptionOverrides ?? null,
            notes: input.notes ?? null,
          }),
        );
      }
    }

    const toRemove = existing.filter(
      (s) => !seenKeys.has(key(s.weekIndex, s.sessionOrdinal)),
    );
    if (toRemove.length > 0) {
      const removeIds = toRemove.map((s) => s.id);
      await this.sessionRepo
        .createQueryBuilder()
        .softDelete()
        .where('group_program_slot_id IN (:...removeIds)', { removeIds })
        .andWhere('is_customized = false')
        .andWhere('feedback_status = :none', { none: 'none' })
        .execute();
      await this.slotRepo.delete({ id: In(removeIds) });
    }

    program.lastEditedByUserId = actor.id;
    program.lastEditedByName = staffName(actor);
    await this.programRepo.save(program);
    await this.syncAllSessionsForProgram(programId, actor);
    return this.getProgramDetail(companyId, programId);
  }

  async enrollAthletes(
    companyId: string,
    programId: string,
    dto: EnrollGroupProgramDto,
    actor: User,
    opts?: { skipAutoPublish?: boolean },
  ) {
    const program = await this.requireProgram(companyId, programId);
    const maxSessions = program.sessionsPerWeek ?? 3;
    const batchDays = this.normalizeAthleteTrainingDays(
      dto.trainingDays,
      maxSessions,
    );
    const perAthleteMap = new Map(
      (dto.perAthlete ?? []).map((row) => [
        row.athleteId,
        this.normalizeAthleteTrainingDays(row.trainingDays, maxSessions),
      ]),
    );
    const uniqueIds = [...new Set(dto.athleteIds)];
    const today = calendarDateInArgentina();
    const enrollmentYmd = (dto.startDate?.slice(0, 10) || today).slice(0, 10);
    for (const athleteId of uniqueIds) {
      await this.planner.assertCanAccessTrainingAthlete(actor, athleteId, true);
      const trainingDays = perAthleteMap.get(athleteId) ?? batchDays;
      let row = await this.enrollRepo.findOne({
        where: { programId, athleteId },
      });
      const scheduleAnchorDate =
        resolveEnrollmentScheduleAnchor(enrollmentYmd);
      if (!row) {
        row = this.enrollRepo.create({
          programId,
          athleteId,
          startWeekIndex: 1,
          scheduleAnchorDate,
          trainingDays,
          status: 'active',
        });
      } else if (row.status !== 'active') {
        row.status = 'active';
        row.startWeekIndex = 1;
        row.scheduleAnchorDate = scheduleAnchorDate;
        row.trainingDays = trainingDays;
      } else {
        row.trainingDays = trainingDays;
        // Reasignación activa: actualizar ancla si mandaron fecha de inicio.
        if (dto.startDate) {
          row.scheduleAnchorDate = scheduleAnchorDate;
        } else if (!row.scheduleAnchorDate) {
          row.scheduleAnchorDate = scheduleAnchorDate;
        }
        row.startWeekIndex = 1;
      }
      await this.enrollRepo.save(row);
      await this.materializeAthleteCalendar(program, athleteId, actor);
      await this.syncAthleteMacroFromGroupProgram(program, athleteId, row);
    }
    // Las sesiones ya quedan publicadas al materializar; acá solo resumimos.
    const autoPublish = opts?.skipAutoPublish
      ? { publishedWeeks: 0, failedSessions: 0 }
      : await this.autoPublishWeeksWithSlots(companyId, programId, actor);
    const programDetail = await this.getProgramDetail(companyId, programId);
    return { ...programDetail, autoPublish };
  }

  async removeEnrollment(
    companyId: string,
    programId: string,
    athleteId: string,
    actor: User,
  ) {
    await this.requireProgram(companyId, programId);
    const row = await this.enrollRepo.findOne({
      where: { programId, athleteId, status: 'active' },
    });
    if (!row) throw new NotFoundException('Inscripción no encontrada');
    await this.closeEnrollmentKeepingDoneSessions(row);
    return { ok: true };
  }

  /**
   * Cierra el programa origen (conservando sesiones hechas) e inscribe en el destino
   * desde la sesión 1 con ancla = esta semana.
   */
  async transferAthlete(
    companyId: string,
    fromProgramId: string,
    athleteId: string,
    dto: TransferGroupProgramDto,
    actor: User,
    opts?: { skipAutoPublish?: boolean },
  ) {
    if (fromProgramId === dto.targetProgramId) {
      throw new BadRequestException('El programa destino debe ser distinto.');
    }
    await this.planner.assertCanAccessTrainingAthlete(actor, athleteId, true);
    const fromProgram = await this.requireProgram(companyId, fromProgramId);
    const targetProgram = await this.requireProgram(
      companyId,
      dto.targetProgramId,
    );

    const source = await this.enrollRepo.findOne({
      where: { programId: fromProgramId, athleteId, status: 'active' },
    });
    if (!source) {
      throw new NotFoundException('Inscripción de origen no encontrada');
    }

    const otherActive = await this.enrollRepo.find({
      where: { athleteId, status: 'active' },
    });
    for (const row of otherActive) {
      if (row.programId === fromProgramId) continue;
      if (row.programId === dto.targetProgramId) continue;
      await this.closeEnrollmentKeepingDoneSessions(row);
    }

    await this.closeEnrollmentKeepingDoneSessions(source);

    const maxSessions = targetProgram.sessionsPerWeek ?? 3;
    const trainingDays = this.normalizeAthleteTrainingDays(
      dto.trainingDays && dto.trainingDays.length > 0
        ? dto.trainingDays
        : source.trainingDays?.length
          ? source.trainingDays
          : targetProgram.trainingDays,
      maxSessions,
    );
    const today = calendarDateInArgentina();
    const enrollmentYmd = (dto.startDate?.slice(0, 10) || today).slice(0, 10);
    const scheduleAnchorDate = resolveEnrollmentScheduleAnchor(enrollmentYmd);

    let target = await this.enrollRepo.findOne({
      where: { programId: targetProgram.id, athleteId },
    });
    if (!target) {
      target = this.enrollRepo.create({
        programId: targetProgram.id,
        athleteId,
        startWeekIndex: 1,
        scheduleAnchorDate,
        trainingDays,
        status: 'active',
      });
    } else {
      target.status = 'active';
      target.startWeekIndex = 1;
      target.scheduleAnchorDate = scheduleAnchorDate;
      target.trainingDays = trainingDays;
    }
    await this.enrollRepo.save(target);
    await this.materializeAthleteCalendar(targetProgram, athleteId, actor);
    await this.syncAthleteMacroFromGroupProgram(targetProgram, athleteId, target);
    const autoPublish = opts?.skipAutoPublish
      ? { publishedWeeks: 0, failedSessions: 0 }
      : await this.autoPublishWeeksWithSlots(companyId, targetProgram.id, actor);

    return {
      fromProgramId: fromProgram.id,
      targetProgram: await this.getProgramDetail(companyId, targetProgram.id),
      autoPublish,
    };
  }

  async publishWeek(
    companyId: string,
    programId: string,
    weekIndex: number,
    actor: User,
  ) {
    const program = await this.requireProgram(companyId, programId);
    if (weekIndex < 1 || weekIndex > program.weeksCount) {
      throw new BadRequestException('weekIndex fuera del rango del mesociclo.');
    }

    const weekSlots = await this.slotRepo.count({
      where: { programId, weekIndex },
    });
    if (weekSlots === 0) {
      throw new BadRequestException(
        `La semana ${weekIndex} no tiene workouts asignados. Guardá la planificación antes de publicar.`,
      );
    }

    const macroWeekId = macroWeekIdFor(programId, weekIndex);
    const sessions = await this.sessionRepo.find({
      where: { groupProgramId: programId, macroWeekId },
    });

    if (sessions.length === 0) {
      return {
        weekIndex,
        results: [],
        published: 0,
        failed: 0,
        total: 0,
        needsEnrollment: true,
      };
    }

    const results: {
      sessionId: string;
      athleteId: string;
      ok: boolean;
      error?: string;
    }[] = [];

    const slots = await this.slotRepo.find({ where: { programId } });
    const slotMap = new Map(slots.map((s) => [s.id, s]));
    const templateIds = [
      ...new Set(slots.map((s) => s.workoutTemplateId).filter(Boolean)),
    ];
    const templates =
      templateIds.length > 0
        ? await this.templateRepo.find({ where: { id: In(templateIds) } })
        : [];
    const templateMap = new Map(templates.map((t) => [t.id, t]));

    for (const session of sessions) {
      try {
        let blocks = Array.isArray(session.blocks) ? session.blocks : [];

        if (
          (session.coachStatus ?? 'draft') === 'published' &&
          blocks.length > 0
        ) {
          results.push({
            sessionId: session.id,
            athleteId: session.athleteId,
            ok: true,
          });
          continue;
        }

        // Si quedó vacía (p.ej. se inscribió antes de guardar workouts), rehidratar desde el slot.
        if (blocks.length === 0 && session.groupProgramSlotId) {
          const slot = slotMap.get(session.groupProgramSlotId);
          const template = slot
            ? templateMap.get(slot.workoutTemplateId)
            : undefined;
          if (template && templateBlocksAreUsable(template.blocks)) {
            const loadMap = await this.buildLoadMapForAthlete(session.athleteId);
            blocks = applySuggestedLoads(
              this.planner.cloneSessionBlocks(template.blocks),
              loadMap,
            );
            session.blocks = blocks;
            session.sourceWorkoutTemplateId = template.id;
            session.pattern = template.pattern ?? session.pattern ?? 'libre';
            session.enduranceFormat = template.enduranceFormat;
            session.enduranceConfig = template.enduranceConfig;
          }
        }

        if (blocks.length === 0) {
          results.push({
            sessionId: session.id,
            athleteId: session.athleteId,
            ok: false,
            error: 'Sesión sin circuitos (workout vacío). Guardá la planificación y volvé a publicar.',
          });
          continue;
        }

        const safety = await this.planner.evaluateSessionBlocksSafety(
          session.athleteId,
          blocks,
        );
        session.safetyConflicts = safety.conflicts;
        session.warnings = mergeSessionWarnings(
          session.warnings ?? [],
          safety.warnings,
        );

        if (safety.conflicts.length > 0) {
          session.coachStatus = 'draft';
          await this.sessionRepo.save(session);
          results.push({
            sessionId: session.id,
            athleteId: session.athleteId,
            ok: false,
            error:
              'No se puede publicar: ejercicios incompatibles con lesiones activas.',
          });
          continue;
        }

        session.coachStatus = 'published';
        session.lastSavedByUserId = actor.id;
        session.lastSavedByName = staffName(actor);
        await this.sessionRepo.save(session);
        results.push({
          sessionId: session.id,
          athleteId: session.athleteId,
          ok: true,
        });
      } catch (e: unknown) {
        results.push({
          sessionId: session.id,
          athleteId: session.athleteId,
          ok: false,
          error: e instanceof Error ? e.message : 'Error al publicar',
        });
      }
    }

    const published = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    if (published === 0) {
      throw new BadRequestException(
        failed[0]?.error ??
          'No se pudo publicar ninguna sesión de la semana (revisá lesiones o circuitos vacíos).',
      );
    }

    if (program.status === 'draft') {
      program.status = 'active';
      program.lastEditedByUserId = actor.id;
      program.lastEditedByName = staffName(actor);
      await this.programRepo.save(program);
    }

    return {
      weekIndex,
      results,
      published,
      failed: failed.length,
      total: sessions.length,
    };
  }

  /**
   * Resumen barato tras inscribir: las sesiones ya se publican al materializar.
   * No vuelve a publicar semana a semana (eso re-sincronizaba a todos y timeout).
   */
  private async autoPublishWeeksWithSlots(
    companyId: string,
    programId: string,
    actor: User,
  ): Promise<{ publishedWeeks: number; failedSessions: number }> {
    const program = await this.requireProgram(companyId, programId);
    const publishedWeeks = await this.loadPublishedWeekIndexes(programId);
    const failedSessions = await this.sessionRepo.count({
      where: { groupProgramId: programId, coachStatus: 'draft' },
    });
    if (publishedWeeks.size > 0 && program.status === 'draft') {
      program.status = 'active';
      program.lastEditedByUserId = actor.id;
      program.lastEditedByName = staffName(actor);
      await this.programRepo.save(program);
    }
    return {
      publishedWeeks: publishedWeeks.size,
      failedSessions,
    };
  }

  /** Programas grupales activos de un atleta en el centro (ficha / portal). */
  async listAthleteGroupPrograms(companyId: string, athleteId: string) {
    const enrollments = await this.enrollRepo.find({
      where: { athleteId, status: 'active' },
    });
    if (enrollments.length === 0) return [];

    const programIds = enrollments.map((e) => e.programId);
    const programs = await this.programRepo.find({
      where: { id: In(programIds), companyId },
    });
    const programMap = new Map(programs.map((p) => [p.id, p]));

    const today = calendarDateInArgentina();
    const out: Array<{
      enrollmentId: string;
      programId: string;
      name: string;
      shortName: string;
      phase: string;
      startDate: string;
      scheduleAnchorDate: string;
      weeksCount: number;
      sessionsPerWeek: number;
      trainingDays: number[];
      publishedSessions: number;
      draftSessions: number;
      currentWeekIndex: number;
      phaseCompleted: boolean;
      awaitingPublish: boolean;
      publishedWeeksCount: number;
    }> = [];

    for (const enrollment of enrollments) {
      const program = programMap.get(enrollment.programId);
      if (!program) continue;
      const sessions = await this.sessionRepo.find({
        where: { groupProgramId: program.id, athleteId },
        select: ['id', 'coachStatus'],
      });
      const publishedWeeks = await this.loadPublishedWeekIndexes(program.id);
      const plannedWeeksCount = await this.countPlannedWeeks(program.id);
      const anchor = this.enrollmentAnchorDate(enrollment, program);
      const weeksCount = Math.max(1, program.weeksCount || 1);
      const elapsedWeeks = Math.floor(daysBetweenYmd(anchor, today) / 7) + 1;
      const progress = computeEnrollmentProgress({
        elapsedWeeks,
        weeksCount,
        publishedWeeksCount: publishedWeeks.size,
        plannedWeeksCount,
      });
      out.push({
        enrollmentId: enrollment.id,
        programId: program.id,
        name: program.name,
        shortName: program.shortName ?? program.name.slice(0, 24),
        phase: program.phase,
        startDate: this.programStartDate(program),
        scheduleAnchorDate: anchor,
        weeksCount,
        sessionsPerWeek: program.sessionsPerWeek ?? 3,
        trainingDays: enrollment.trainingDays ?? [],
        currentWeekIndex: progress.currentWeekIndex,
        phaseCompleted: progress.phaseCompleted,
        awaitingPublish: progress.awaitingPublish,
        publishedWeeksCount: publishedWeeks.size,
        publishedSessions: sessions.filter(
          (s) => (s.coachStatus ?? 'draft') === 'published',
        ).length,
        draftSessions: sessions.filter(
          (s) => (s.coachStatus ?? 'draft') !== 'published',
        ).length,
      });
    }
    return out;
  }

  async getOverview(companyId: string, programId: string) {
    const program = await this.requireProgram(companyId, programId);
    const enrollments = await this.enrollRepo.find({
      where: { programId, status: 'active' },
    });
    const athleteIds = enrollments.map((e) => e.athleteId);
    if (athleteIds.length === 0) {
      return { program: this.serializeProgram(program, 0), weeks: [] };
    }
    const sessions = await this.sessionRepo.find({
      where: { groupProgramId: programId, athleteId: In(athleteIds) },
    });
    const byWeek = new Map<number, typeof sessions>();
    for (const s of sessions) {
      const match = s.macroWeekId.match(/-w-(\d+)$/);
      const w = match ? Number(match[1]) : 0;
      const list = byWeek.get(w) ?? [];
      list.push(s);
      byWeek.set(w, list);
    }
    const weeks = [...byWeek.entries()]
      .sort(([a], [b]) => a - b)
      .map(([weekIndex, list]) => ({
        weekIndex,
        sessions: list.map((s) => ({
          id: s.id,
          athleteId: s.athleteId,
          scheduledDate: s.scheduledDate,
          coachStatus: s.coachStatus,
          feedbackStatus: s.feedbackStatus,
          athleteCompletionStatus: s.athleteCompletionStatus,
          safetyConflictCount: Array.isArray(s.safetyConflicts)
            ? s.safetyConflicts.length
            : 0,
        })),
      }));
    return {
      program: this.serializeProgram(program, enrollments.length),
      weeks,
    };
  }

  async loadGroupProgramMeta(
    programIds: string[],
  ): Promise<
    Map<
      string,
      {
        id: string;
        name: string;
        shortName: string;
        phase: string;
        weeksCount: number;
      }
    >
  > {
    const map = new Map<
      string,
      {
        id: string;
        name: string;
        shortName: string;
        phase: string;
        weeksCount: number;
      }
    >();
    if (programIds.length === 0) return map;
    const programs = await this.programRepo.find({
      where: { id: In(programIds) },
    });
    for (const p of programs) {
      map.set(p.id, {
        id: p.id,
        name: p.name,
        shortName: p.shortName ?? p.name.slice(0, 24),
        phase: p.phase,
        weeksCount: p.weeksCount,
      });
    }
    return map;
  }

  groupProgramContextFromSession(
    e: STPSessionInstance,
    meta: {
      id: string;
      name: string;
      shortName: string;
      phase: string;
      weeksCount: number;
    } | undefined,
  ) {
    if (!e.groupProgramId || !meta) return null;
    const match = e.macroWeekId.match(/-w-(\d+)$/);
    const weekIndex = match ? Number(match[1]) : null;
    return {
      id: meta.id,
      name: meta.name,
      shortName: meta.shortName,
      phase: meta.phase,
      weekIndex,
      weeksCount: meta.weeksCount,
    };
  }

  private async requireProgram(companyId: string, programId: string) {
    const program = await this.programRepo.findOne({
      where: { id: programId, companyId },
    });
    if (!program) throw new NotFoundException('Programa no encontrado');
    return program;
  }

  private validateSessionsPerWeek(n: number) {
    if (!Number.isInteger(n) || n < 2 || n > 5) {
      throw new BadRequestException('sessionsPerWeek debe ser 2–5.');
    }
  }

  /** Ordena, dedupe y acota a sessionsPerWeek. */
  private normalizeAthleteTrainingDays(
    days: number[],
    sessionsPerWeek: number,
  ): number[] {
    const unique = [
      ...new Set(
        (days ?? []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
      ),
    ].sort((a, b) => a - b);
    if (unique.length === 0) {
      throw new BadRequestException(
        'trainingDays debe incluir al menos un día (0–6).',
      );
    }
    if (unique.length > sessionsPerWeek) {
      return unique.slice(0, sessionsPerWeek);
    }
    return unique;
  }

  private resolveAthleteTrainingDays(
    enrollment: STPGroupProgramEnrollment,
    program: STPGroupProgram,
  ): number[] {
    const fromEnrollment = enrollment.trainingDays ?? [];
    if (fromEnrollment.length > 0) {
      return this.normalizeAthleteTrainingDays(
        fromEnrollment,
        program.sessionsPerWeek ?? 3,
      );
    }
    const fallback =
      program.trainingDays?.length > 0
        ? program.trainingDays
        : defaultTrainingDaysForFrequency(program.sessionsPerWeek ?? 3);
    return this.normalizeAthleteTrainingDays(
      fallback,
      program.sessionsPerWeek ?? 3,
    );
  }

  private async countActiveEnrollments(programId: string): Promise<number> {
    return this.enrollRepo.count({
      where: { programId, status: 'active' },
    });
  }

  private serializeProgram(p: STPGroupProgram, enrolledCount: number) {
    const sessionsPerWeek = p.sessionsPerWeek ?? 3;
    return {
      id: p.id,
      companyId: p.companyId,
      name: p.name,
      shortName: p.shortName ?? p.name.slice(0, 24),
      description: p.description,
      phase: p.phase,
      startDate:
        typeof p.startDate === 'string'
          ? p.startDate.slice(0, 10)
          : String(p.startDate).slice(0, 10),
      weeksCount: p.weeksCount,
      sessionsPerWeek,
      trainingDays: p.trainingDays ?? defaultTrainingDaysForFrequency(sessionsPerWeek),
      status: p.status,
      enrolledCount,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
    };
  }

  private serializeSlot(s: STPGroupProgramSlot) {
    return {
      id: s.id,
      programId: s.programId,
      weekIndex: s.weekIndex,
      dayOfWeek: s.dayOfWeek,
      sessionOrdinal: s.sessionOrdinal,
      workoutTemplateId: s.workoutTemplateId,
      weekType: s.weekType,
      prescriptionOverrides: s.prescriptionOverrides,
      notes: s.notes,
    };
  }

  private serializeEnrollment(e: STPGroupProgramEnrollment) {
    return {
      id: e.id,
      athleteId: e.athleteId,
      startWeekIndex: e.startWeekIndex,
      scheduleAnchorDate:
        typeof e.scheduleAnchorDate === 'string'
          ? e.scheduleAnchorDate.slice(0, 10)
          : String(e.scheduleAnchorDate ?? '').slice(0, 10),
      trainingDays: e.trainingDays ?? [],
      status: e.status,
      enrolledAt: e.enrolledAt.toISOString(),
    };
  }

  private programStartDate(program: STPGroupProgram): string {
    return typeof program.startDate === 'string'
      ? program.startDate.slice(0, 10)
      : String(program.startDate).slice(0, 10);
  }

  private enrollmentAnchorDate(
    enrollment: STPGroupProgramEnrollment,
    program: STPGroupProgram,
  ): string {
    if (enrollment.scheduleAnchorDate) {
      return typeof enrollment.scheduleAnchorDate === 'string'
        ? enrollment.scheduleAnchorDate.slice(0, 10)
        : String(enrollment.scheduleAnchorDate).slice(0, 10);
    }
    return this.programStartDate(program);
  }

  private async closeEnrollmentKeepingDoneSessions(
    enrollment: STPGroupProgramEnrollment,
  ) {
    enrollment.status = 'removed';
    await this.enrollRepo.save(enrollment);
    const today = calendarDateInArgentina();
    await this.sessionRepo
      .createQueryBuilder()
      .softDelete()
      .where('group_program_id = :programId', {
        programId: enrollment.programId,
      })
      .andWhere('athlete_id = :athleteId', { athleteId: enrollment.athleteId })
      .andWhere('scheduled_date >= :today', { today })
      .andWhere('athlete_completion_status = :pending', { pending: 'pending' })
      .andWhere('feedback_status = :none', { none: 'none' })
      .execute();
  }

  /** Semanas del programa que ya tienen al menos una sesión publicada. */
  private async loadPublishedWeekIndexes(
    programId: string,
  ): Promise<Set<number>> {
    const published = await this.sessionRepo
      .createQueryBuilder('s')
      .select('DISTINCT s.macro_week_id', 'macroWeekId')
      .where('s.group_program_id = :programId', { programId })
      .andWhere('s.coach_status = :published', { published: 'published' })
      .andWhere('s.deleted_at IS NULL')
      .getRawMany<{ macroWeekId: string }>();
    const weeks = new Set<number>();
    for (const row of published) {
      const match = String(row.macroWeekId ?? '').match(/-w-(\d+)$/);
      if (match) weeks.add(Number(match[1]));
    }
    return weeks;
  }

  /** Semanas del programa con al menos una sesión en borrador. */
  private async loadDraftWeekIndexes(
    programId: string,
  ): Promise<Set<number>> {
    const drafts = await this.sessionRepo
      .createQueryBuilder('s')
      .select('DISTINCT s.macro_week_id', 'macroWeekId')
      .where('s.group_program_id = :programId', { programId })
      .andWhere('(s.coach_status IS NULL OR s.coach_status <> :published)', {
        published: 'published',
      })
      .andWhere('s.deleted_at IS NULL')
      .getRawMany<{ macroWeekId: string }>();
    const weeks = new Set<number>();
    for (const row of drafts) {
      const match = String(row.macroWeekId ?? '').match(/-w-(\d+)$/);
      if (match) weeks.add(Number(match[1]));
    }
    return weeks;
  }

  private async countPlannedWeeks(programId: string): Promise<number> {
    const slots = await this.slotRepo.find({
      where: { programId },
      select: ['weekIndex'],
    });
    return new Set(slots.map((s) => s.weekIndex)).size;
  }

  private async syncAllSessionsForProgram(programId: string, actor: User) {
    const enrollments = await this.enrollRepo.find({
      where: { programId, status: 'active' },
    });
    const program = await this.programRepo.findOne({ where: { id: programId } });
    if (!program) return;
    for (const e of enrollments) {
      // Grilla cambió: hay que crear faltantes y re-sincronizar las existentes.
      await this.materializeSessionsForAthlete(program, e.athleteId, actor);
      await this.syncLinkedSessionsForAthlete(program, e.athleteId, actor);
      await this.syncAthleteMacroFromGroupProgram(program, e.athleteId, e);
    }
    await this.promoteSafeDraftGroupSessions(programId);
  }

  /**
   * Completa el calendario de los inscriptos: crea copias que falten (publicadas)
   * y pasa a published los borradores viejos sin conflicto de lesión.
   */
  private async ensurePublishedCopies(program: STPGroupProgram, actor: User) {
    const enrollments = await this.enrollRepo.find({
      where: { programId: program.id, status: 'active' },
    });
    if (enrollments.length === 0) return;
    const slotCount = await this.slotRepo.count({
      where: { programId: program.id },
    });
    if (slotCount === 0) return;

    for (const e of enrollments) {
      await this.materializeSessionsForAthlete(program, e.athleteId, actor);
    }
    await this.promoteSafeDraftGroupSessions(program.id);
  }

  /** Borradores residuales (inscripciones previas al auto-publish) sin lesión. */
  private async promoteSafeDraftGroupSessions(programId: string) {
    const drafts = await this.sessionRepo.find({
      where: { groupProgramId: programId, coachStatus: 'draft' },
    });
    const toSave = drafts.filter((session) => {
      if (session.isCustomized) return false;
      const conflicts = Array.isArray(session.safetyConflicts)
        ? session.safetyConflicts
        : [];
      if (conflicts.length > 0) return false;
      const blocks = Array.isArray(session.blocks) ? session.blocks : [];
      return blocks.length > 0;
    });
    if (toSave.length === 0) return 0;
    for (const session of toSave) {
      session.coachStatus = 'published';
    }
    await this.sessionRepo.save(toSave);
    return toSave.length;
  }

  /**
   * Inscripción / transferencia: crea las sesiones ya visibles en el calendario
   * del atleta. Solo re-sincroniza copias existentes (cambio de días / reingreso).
   */
  private async materializeAthleteCalendar(
    program: STPGroupProgram,
    athleteId: string,
    actor: User,
  ) {
    const materialized = await this.materializeSessionsForAthlete(
      program,
      athleteId,
      actor,
    );
    if (materialized.hadExisting) {
      await this.syncLinkedSessionsForAthlete(program, athleteId, actor);
    }
  }

  /**
   * Escribe la fase del programa en las semanas del macro personal que cubre
   * esta inscripción (incluye semanas que estaban sin fase).
   */
  private async syncAthleteMacroFromGroupProgram(
    program: STPGroupProgram,
    athleteId: string,
    enrollment: STPGroupProgramEnrollment,
  ) {
    const slots = await this.slotRepo.find({ where: { programId: program.id } });
    const weekTypeByIndex = new Map<number, string>();
    for (const slot of slots) {
      if (!weekTypeByIndex.has(slot.weekIndex)) {
        weekTypeByIndex.set(slot.weekIndex, slot.weekType || 'carga');
      }
    }

    const anchor = this.enrollmentAnchorDate(enrollment, program);
    const startWeek = Math.max(1, enrollment.startWeekIndex || 1);
    const endWeek = Math.max(startWeek, program.weeksCount || 1);

    const existingPlan = await this.planner.getMacroPlan(athleteId);
    let weeks: MacroWeekLike[] = Array.isArray(existingPlan?.weeks)
      ? (existingPlan!.weeks as MacroWeekLike[]).map((w) => ({
          ...w,
          startDate: String(w.startDate ?? '').slice(0, 10),
          endDate: String(w.endDate ?? '').slice(0, 10),
          phase: w.phase ?? null,
          weekType: w.weekType || 'carga',
        }))
      : [];

    let changed = false;
    for (let weekIndex = startWeek; weekIndex <= endWeek; weekIndex++) {
      const programWeekStart = weekStartDateForProgram(anchor, weekIndex);
      const monday = mondayOfWeekContaining(programWeekStart);
      const sunday = addDaysYmd(monday, 6);
      const existing = weeks.find(
        (w) => monday >= w.startDate && monday <= w.endDate,
      );
      const slotWeekType = weekTypeByIndex.get(weekIndex) || 'carga';

      if (!existing) {
        weeks.push({
          id: `macro-week-${randomUUID()}`,
          weekIndex: 0,
          startDate: monday,
          endDate: sunday,
          phase: program.phase || null,
          weekType: slotWeekType,
          notes: '',
        });
        changed = true;
        continue;
      }

      // Semanas de esta inscripción: la fase del programa prevalece para que el
      // calendario del alumno no quede en “Sin fase” dentro del mesociclo grupal.
      if (program.phase && existing.phase !== program.phase) {
        existing.phase = program.phase;
        changed = true;
      }
      if (!existing.weekType) {
        existing.weekType = slotWeekType;
        changed = true;
      }
    }

    if (!changed && existingPlan) return;

    weeks = weeks
      .filter((w) => w.startDate && w.endDate)
      .sort((a, b) => a.startDate.localeCompare(b.startDate))
      .map((w, index) => ({ ...w, weekIndex: index + 1 }));

    await this.planner.saveMacroPlan({
      id: existingPlan?.id ?? `macro-plan-${randomUUID()}`,
      athleteId,
      weeks,
      status: existingPlan?.status ?? 'active',
      weeklyFrequency:
        existingPlan?.weeklyFrequency ?? program.sessionsPerWeek ?? 3,
      goal: existingPlan?.goal,
      targetDate: existingPlan?.targetDate || undefined,
      level: existingPlan?.level,
      planMode: existingPlan?.planMode,
    });
  }

  /** Para atletas ya inscriptos: al abrir el planner, rellena fases vacías del macro. */
  async syncMacroPhasesForAthlete(athleteId: string) {
    const enrollments = await this.enrollRepo.find({
      where: { athleteId, status: 'active' },
    });
    if (enrollments.length === 0) return { synced: 0 };

    const programIds = [...new Set(enrollments.map((e) => e.programId))];
    const programs = await this.programRepo.find({
      where: { id: In(programIds) },
    });
    const programMap = new Map(programs.map((p) => [p.id, p]));

    let synced = 0;
    for (const enrollment of enrollments) {
      const program = programMap.get(enrollment.programId);
      if (!program) continue;
      await this.syncAthleteMacroFromGroupProgram(
        program,
        athleteId,
        enrollment,
      );
      synced += 1;
    }
    return { synced };
  }

  /**
   * Mapa del centro: atletas activos por fase del programa grupal,
   * microciclo actual, fase cumplida y plantel sin plan grupal.
   */
  async getPhaseMap(companyId: string) {
    const programs = await this.programRepo.find({
      where: { companyId },
      order: { phase: 'ASC', name: 'ASC' },
    });
    const roster = await this.listCompanyRosterAthletes(companyId);
    if (programs.length === 0) {
      return {
        phases: [],
        athletes: [],
        unassigned: buildUnassignedAthletes(roster, new Set()),
      };
    }

    const programIds = programs.map((p) => p.id);
    const enrollments = await this.enrollRepo.find({
      where: { programId: In(programIds), status: 'active' },
    });
    const today = calendarDateInArgentina();
    const programMap = new Map(programs.map((p) => [p.id, p]));
    const publishedByProgram = new Map<string, number>();
    const plannedByProgram = new Map<string, Set<number>>();
    const allSlots =
      programIds.length > 0
        ? await this.slotRepo.find({
            where: { programId: In(programIds) },
            select: ['programId', 'weekIndex'],
          })
        : [];
    for (const slot of allSlots) {
      const set = plannedByProgram.get(slot.programId) ?? new Set<number>();
      set.add(slot.weekIndex);
      plannedByProgram.set(slot.programId, set);
    }
    for (const programId of programIds) {
      const weeks = await this.loadPublishedWeekIndexes(programId);
      publishedByProgram.set(programId, weeks.size);
    }

    const athletes = enrollments.map((enrollment) => {
      const program = programMap.get(enrollment.programId)!;
      const anchor = this.enrollmentAnchorDate(enrollment, program);
      const elapsedWeeks = Math.floor(daysBetweenYmd(anchor, today) / 7) + 1;
      const weeksCount = Math.max(1, program.weeksCount || 1);
      const publishedWeeksCount = publishedByProgram.get(program.id) ?? 0;
      const progress = computeEnrollmentProgress({
        elapsedWeeks,
        weeksCount,
        publishedWeeksCount,
        plannedWeeksCount: plannedByProgram.get(program.id)?.size ?? 0,
      });
      return {
        athleteId: enrollment.athleteId,
        enrollmentId: enrollment.id,
        programId: program.id,
        programName: program.name,
        phase: program.phase,
        scheduleAnchorDate: anchor,
        weeksCount,
        currentWeekIndex: progress.currentWeekIndex,
        phaseCompleted: progress.phaseCompleted,
        awaitingPublish: progress.awaitingPublish,
        publishedWeeksCount,
        sessionsPerWeek: program.sessionsPerWeek ?? 3,
        trainingDays: enrollment.trainingDays ?? [],
      };
    });

    const phaseBuckets = new Map<
      string,
      {
        phase: string;
        programs: Array<{
          id: string;
          name: string;
          weeksCount: number;
          draftWeekIndexes: number[];
        }>;
        athleteCount: number;
        completedCount: number;
        awaitingPublishCount: number;
      }
    >();

    const draftWeeksByProgram = new Map<string, number[]>();
    for (const programId of programIds) {
      const weeks = await this.loadDraftWeekIndexes(programId);
      draftWeeksByProgram.set(programId, [...weeks].sort((a, b) => a - b));
    }

    for (const program of programs) {
      const key = program.phase || 'sin_fase';
      const bucket = phaseBuckets.get(key) ?? {
        phase: key,
        programs: [],
        athleteCount: 0,
        completedCount: 0,
        awaitingPublishCount: 0,
      };
      bucket.programs.push({
        id: program.id,
        name: program.name,
        weeksCount: program.weeksCount,
        draftWeekIndexes: draftWeeksByProgram.get(program.id) ?? [],
      });
      phaseBuckets.set(key, bucket);
    }

    for (const athlete of athletes) {
      const key = athlete.phase || 'sin_fase';
      const bucket = phaseBuckets.get(key);
      if (!bucket) continue;
      bucket.athleteCount += 1;
      if (athlete.phaseCompleted) bucket.completedCount += 1;
      if (athlete.awaitingPublish) bucket.awaitingPublishCount += 1;
    }

    const enrolledIds = new Set(athletes.map((a) => a.athleteId));
    return {
      phases: [...phaseBuckets.values()],
      athletes,
      unassigned: buildUnassignedAthletes(roster, enrolledIds),
    };
  }

  /**
   * Coloca alumnos en un programa destino (inscripción o transferencia),
   * de a uno, sin cortar el lote si falla un alumno.
   */
  async placeAthletes(
    companyId: string,
    programId: string,
    dto: PlaceGroupProgramAthletesDto,
    actor: User,
  ) {
    const target = await this.requireProgram(companyId, programId);
    const defaultDays =
      target.trainingDays?.length > 0
        ? target.trainingDays
        : defaultTrainingDaysForFrequency(target.sessionsPerWeek ?? 3);
    const batchDays =
      dto.trainingDays && dto.trainingDays.length > 0
        ? dto.trainingDays
        : defaultDays;
    const perAthleteMap = new Map(
      (dto.perAthlete ?? []).map((row) => [row.athleteId, row.trainingDays]),
    );
    const shouldUpdateExisting =
      Boolean(dto.startDate) ||
      Boolean(dto.trainingDays?.length) ||
      Boolean(dto.perAthlete?.length);

    let enrolled = 0;
    let transferred = 0;
    let skipped = 0;
    let updatedExisting = 0;
    const errors: Array<{ athleteId: string; error: string }> = [];

    const seen = new Set<string>();
    for (const item of dto.athletes ?? []) {
      const athleteId = item.athleteId;
      if (!athleteId || seen.has(athleteId)) continue;
      seen.add(athleteId);
      const trainingDays = perAthleteMap.get(athleteId) ?? batchDays;

      try {
        const active = await this.enrollRepo.findOne({
          where: { athleteId, status: 'active' },
        });
        const decision = decidePlacement({
          targetProgramId: programId,
          fromProgramId: item.fromProgramId,
          activeEnrollmentProgramId: active?.programId ?? null,
        });

        if (decision.kind === 'skip') {
          if (shouldUpdateExisting) {
            await this.enrollAthletes(
              companyId,
              programId,
              {
                athleteIds: [athleteId],
                trainingDays,
                ...(dto.startDate ? { startDate: dto.startDate } : {}),
              },
              actor,
              { skipAutoPublish: true },
            );
            updatedExisting += 1;
          }
          skipped += 1;
          continue;
        }

        if (decision.kind === 'enroll') {
          await this.enrollAthletes(
            companyId,
            programId,
            {
              athleteIds: [athleteId],
              trainingDays,
              ...(dto.startDate ? { startDate: dto.startDate } : {}),
            },
            actor,
            { skipAutoPublish: true },
          );
          enrolled += 1;
          continue;
        }

        await this.transferAthlete(
          companyId,
          decision.fromProgramId,
          athleteId,
          {
            targetProgramId: programId,
            trainingDays,
            ...(dto.startDate ? { startDate: dto.startDate } : {}),
          },
          actor,
          { skipAutoPublish: true },
        );
        transferred += 1;
      } catch (err: unknown) {
        const message =
          err instanceof Error ? err.message : 'No se pudo colocar al alumno';
        errors.push({ athleteId, error: message });
      }
    }

    const autoPublish =
      enrolled + transferred + updatedExisting > 0
        ? await this.autoPublishWeeksWithSlots(companyId, programId, actor)
        : { publishedWeeks: 0, failedSessions: 0 };

    return {
      enrolled,
      transferred,
      skipped,
      errors,
      publishedWeeks: autoPublish.publishedWeeks,
      failedSessions: autoPublish.failedSessions,
      targetProgram: await this.getProgramDetail(companyId, programId),
    };
  }

  private async listCompanyRosterAthletes(companyId: string) {
    const invitations = await this.invitationRepo.find({
      where: {
        company: { id: companyId },
        status: InvitationStatus.APPROVED,
      },
      relations: ['user'],
    });

    const byId = new Map<
      string,
      { athleteId: string; name: string; lastName: string }
    >();
    for (const inv of invitations) {
      if (!inv.user || inv.user.evaluationPortalOnly) continue;
      byId.set(inv.user.id, {
        athleteId: inv.user.id,
        name: inv.user.name ?? '',
        lastName: inv.user.lastName ?? '',
      });
    }
    return [...byId.values()];
  }

  private async materializeSessionsForAthlete(
    program: STPGroupProgram,
    athleteId: string,
    actor: User,
  ): Promise<{ created: number; hadExisting: boolean }> {
    const enrollment = await this.enrollRepo.findOne({
      where: { programId: program.id, athleteId, status: 'active' },
    });
    if (!enrollment) return { created: 0, hadExisting: false };

    const slots = await this.slotRepo.find({
      where: { programId: program.id },
      order: { weekIndex: 'ASC', sessionOrdinal: 'ASC' },
    });
    const templateIds = [
      ...new Set(slots.map((s) => s.workoutTemplateId).filter(Boolean)),
    ];
    const templates =
      templateIds.length > 0
        ? await this.templateRepo.find({ where: { id: In(templateIds) } })
        : [];
    const templateMap = new Map(templates.map((t) => [t.id, t]));
    const loadMap = await this.buildLoadMapForAthlete(athleteId);
    const anchorDate = this.enrollmentAnchorDate(enrollment, program);
    const athleteDays = this.resolveAthleteTrainingDays(enrollment, program);

    const existingRows = await this.sessionRepo.find({
      where: { athleteId, groupProgramId: program.id },
      select: [
        'id',
        'groupProgramSlotId',
        'blocks',
        'isCustomized',
        'feedbackStatus',
      ],
    });
    const existingBySlot = new Set<string>();
    for (const row of existingRows) {
      if (!row.groupProgramSlotId) continue;
      const blocks = Array.isArray(row.blocks) ? row.blocks : null;
      const emptyPlaceholder =
        blocks !== null &&
        blocks.length === 0 &&
        !row.isCustomized &&
        (row.feedbackStatus ?? 'none') === 'none';
      if (emptyPlaceholder) {
        await this.sessionRepo.softDelete({ id: row.id });
        continue;
      }
      existingBySlot.add(row.groupProgramSlotId);
    }

    const pending: Array<{
      slot: STPGroupProgramSlot;
      template: STPWorkoutTemplate;
      scheduledDate: string;
      weekStartDate: string;
      weekLabel: string;
      blocks: unknown[];
    }> = [];

    for (const slot of slots) {
      if (slot.weekIndex < enrollment.startWeekIndex) continue;
      if (slot.sessionOrdinal > athleteDays.length) continue;
      if (existingBySlot.has(slot.id)) continue;

      const template = templateMap.get(slot.workoutTemplateId);
      if (!template) continue;

      const scheduledDate = scheduledDateForAthleteSlot(
        anchorDate,
        slot.weekIndex,
        slot.sessionOrdinal,
        athleteDays,
      );
      if (!scheduledDate) continue;

      let blocks = this.planner.cloneSessionBlocks(
        Array.isArray(template.blocks) ? template.blocks : [],
      );
      blocks = applySuggestedLoads(blocks, loadMap);
      pending.push({
        slot,
        template,
        scheduledDate,
        weekStartDate: weekStartDateForProgram(anchorDate, slot.weekIndex),
        weekLabel: `Microciclo ${slot.weekIndex} de ${program.weeksCount}`,
        blocks,
      });
    }

    if (pending.length === 0) {
      return { created: 0, hadExisting: existingRows.length > 0 };
    }

    const safeties = await this.planner.evaluateManySessionBlocksSafety(
      athleteId,
      pending.map((item) => item.blocks),
    );

    const toSave = pending.map((item, index) => {
      const safety = safeties[index] ?? { conflicts: [], warnings: [] };
      return this.sessionRepo.create({
        id: `session-${randomUUID()}`,
        athleteId,
        macroPlanId: null,
        macroWeekId: macroWeekIdFor(program.id, item.slot.weekIndex),
        weekStartDate: item.weekStartDate,
        weekLabel: item.weekLabel,
        sessionOrdinal: item.slot.sessionOrdinal,
        scheduledDate: item.scheduledDate,
        phase: program.phase,
        weekType: item.slot.weekType,
        pattern: item.template.pattern ?? 'libre',
        templateId: 'group-program',
        templateDayId: item.slot.id,
        enduranceFormat: item.template.enduranceFormat,
        enduranceConfig: item.template.enduranceConfig,
        progressionConfig: null,
        warnings: mergeSessionWarnings([], safety.warnings),
        blocks: item.blocks,
        feedbackStatus: 'none',
        feedback: null,
        review: null,
        athleteCompletionStatus: 'pending',
        // Visible en el calendario del atleta al inscribir, salvo conflicto de lesión.
        coachStatus: safety.conflicts.length === 0 ? 'published' : 'draft',
        sourceWorkoutTemplateId: item.template.id,
        safetyConflicts: safety.conflicts,
        groupProgramId: program.id,
        groupProgramSlotId: item.slot.id,
        isCustomized: false,
        notes: null,
        coachObservations: null,
        createdByUserId: actor.id,
        createdByName: staffName(actor),
        lastSavedByUserId: actor.id,
        lastSavedByName: staffName(actor),
      });
    });

    await this.sessionRepo.save(toSave);
    return { created: toSave.length, hadExisting: existingRows.length > 0 };
  }

  private async syncLinkedSessionsForAthlete(
    program: STPGroupProgram,
    athleteId: string,
    actor: User,
  ) {
    const today = calendarDateInArgentina();
    const sessions = await this.sessionRepo.find({
      where: {
        groupProgramId: program.id,
        athleteId,
        isCustomized: false,
      },
    });
    const enrollment = await this.enrollRepo.findOne({
      where: { programId: program.id, athleteId, status: 'active' },
    });
    if (!enrollment) return;
    const athleteDays = this.resolveAthleteTrainingDays(enrollment, program);
    const anchorDate = this.enrollmentAnchorDate(enrollment, program);

    const slots = await this.slotRepo.find({ where: { programId: program.id } });
    const slotMap = new Map(slots.map((s) => [s.id, s]));
    const templateIds = [
      ...new Set(slots.map((s) => s.workoutTemplateId).filter(Boolean)),
    ];
    const templates =
      templateIds.length > 0
        ? await this.templateRepo.find({ where: { id: In(templateIds) } })
        : [];
    const templateMap = new Map(templates.map((t) => [t.id, t]));
    const loadMap = await this.buildLoadMapForAthlete(athleteId);

    const pending: Array<{
      session: STPSessionInstance;
      slot: STPGroupProgramSlot;
      template: STPWorkoutTemplate;
      scheduledDate: string;
      blocks: unknown[];
    }> = [];

    for (const session of sessions) {
      if (session.scheduledDate < today) continue;
      if (session.feedbackStatus !== 'none' || session.feedback) continue;
      if (session.athleteCompletionStatus !== 'pending') continue;
      // Pesos / ediciones del coach: no pisar la copia personalizada.
      if (session.isCustomized) continue;
      const slot = session.groupProgramSlotId
        ? slotMap.get(session.groupProgramSlotId)
        : undefined;
      if (!slot) continue;
      if (slot.sessionOrdinal > athleteDays.length) {
        await this.sessionRepo.softDelete({ id: session.id });
        continue;
      }
      const template = templateMap.get(slot.workoutTemplateId);
      if (!template) continue;

      const scheduledDate = scheduledDateForAthleteSlot(
        anchorDate,
        slot.weekIndex,
        slot.sessionOrdinal,
        athleteDays,
      );
      if (!scheduledDate) {
        await this.sessionRepo.softDelete({ id: session.id });
        continue;
      }

      let blocks = this.planner.cloneSessionBlocks(
        Array.isArray(template.blocks) ? template.blocks : [],
      );
      blocks = applySuggestedLoads(blocks, loadMap);
      pending.push({ session, slot, template, scheduledDate, blocks });
    }

    if (pending.length === 0) return;

    const safeties = await this.planner.evaluateManySessionBlocksSafety(
      athleteId,
      pending.map((item) => item.blocks),
    );

    const toSave = pending.map((item, index) => {
      const safety = safeties[index] ?? { conflicts: [], warnings: [] };
      const session = item.session;
      session.blocks = item.blocks;
      session.scheduledDate = item.scheduledDate;
      session.weekStartDate = weekStartDateForProgram(
        anchorDate,
        item.slot.weekIndex,
      );
      session.sessionOrdinal = item.slot.sessionOrdinal;
      session.weekLabel = `Microciclo ${item.slot.weekIndex} de ${program.weeksCount}`;
      session.phase = program.phase;
      session.weekType = item.slot.weekType;
      session.pattern = item.template.pattern ?? 'libre';
      session.enduranceFormat = item.template.enduranceFormat;
      session.enduranceConfig = item.template.enduranceConfig;
      session.sourceWorkoutTemplateId = item.template.id;
      session.warnings = mergeSessionWarnings(
        session.warnings ?? [],
        safety.warnings,
      );
      session.safetyConflicts = safety.conflicts;
      session.coachStatus =
        safety.conflicts.length > 0 ? 'draft' : 'published';
      if (!session.createdByUserId) {
        session.createdByUserId = actor.id;
        session.createdByName = staffName(actor);
      }
      session.lastSavedByUserId = actor.id;
      session.lastSavedByName = staffName(actor);
      return session;
    });

    await this.sessionRepo.save(toSave);
  }

  private async buildLoadMapForAthlete(
    athleteId: string,
  ): Promise<Map<string, number>> {
    const history = await this.planner.getExerciseHistory(athleteId, true);
    const map = new Map<string, number>();
    const exercises = history.exercises ?? {};
    for (const row of Object.values(exercises)) {
      if (row.lastLoad != null && row.lastLoad > 0) {
        map.set(row.exerciseId, row.lastLoad);
      }
    }
    return map;
  }
}
