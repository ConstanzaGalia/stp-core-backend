import { Injectable, BadRequestException, ForbiddenException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Company } from 'src/entities/company.entity';
import { Reservation } from 'src/entities/reservation.entity';
import { TimeSlot } from 'src/entities/timeSlot.entity';
import { ScheduleConfig } from 'src/entities/schedule-config.entity';
import { ScheduleResource } from 'src/entities/schedule-resource.entity';
import { ScheduleException } from 'src/entities/schedule-exception.entity';
import { TimeSlotGeneration } from 'src/entities/time-slot-generation.entity';
import { AthleteSchedule, ScheduleFrequency, ScheduleEndType, ScheduleStatus } from 'src/entities/athlete-schedule.entity';
import { UserPaymentSubscription } from 'src/entities/user-payment-subscription.entity';
import { AthleteInvitation, InvitationStatus } from 'src/entities/athlete-invitation.entity';
import { Repository, Between, In, IsNull } from 'typeorm';
import { UserRole } from 'src/common/enums/enums';
import { User } from 'src/entities/user.entity';
import { STPSessionInstance } from 'src/entities/stp-session-instance.entity';
import { CreateRecurringReservationDto, RecurringFrequency, RecurringEndType } from './dto/create-recurring-reservation.dto';
import { CreateScheduleResourceDto, UpdateScheduleResourceDto } from './dto/schedule-resource.dto';
import { ScheduleResourceType } from 'src/common/enums/schedule-resource-type.enum';
import { PaymentsService } from '../payments/payments.service';
import { ClassUsage, ClassUsageType } from '../../entities/class-usage.entity';
import { Payment, PaymentStatus } from '../../entities/payment.entity';
import { WaitlistReservation, WaitlistStatus } from '../../entities/waitlist-reservation.entity';
import { AvailableClass, AvailableClassReason, AvailableClassStatus } from '../../entities/available-class.entity';
import {
  ATHLETE_RESERVATION_CHANGE_HOURS,
  endOfDateOnlyLocal,
  isAtLeastHoursBeforeSlot,
  isSlotInThePast,
  slotInstantInArgentina,
  startOfDateOnlyLocal,
  subtractHoursFromClock,
  toDateOnlyKey,
} from 'src/common/utils/date-only.util';

export interface RecurringGenerationSummary {
  createdReservations: number;
  skippedPastDates: string[];
  noCapacityDates: string[];
  cannotBookDates: string[];
  duplicateDates: string[];
  missingTimeSlotDates: string[];
  availableClassesCreated: number;
}


@Injectable()
export class ReservationsService {
  private readonly logger = new Logger(ReservationsService.name);

  constructor(
    @InjectRepository(Reservation)
    private readonly reservationRepository: Repository<Reservation>,
    @InjectRepository(TimeSlot)
    private readonly timeSlotRepository: Repository<TimeSlot>,
    @InjectRepository(Company)
    private readonly companyRepository: Repository<Company>,
    @InjectRepository(ScheduleConfig)
    private readonly scheduleConfigRepository: Repository<ScheduleConfig>,
    @InjectRepository(ScheduleResource)
    private readonly scheduleResourceRepository: Repository<ScheduleResource>,
    @InjectRepository(ScheduleException)
    private readonly scheduleExceptionRepository: Repository<ScheduleException>,
    @InjectRepository(TimeSlotGeneration)
    private readonly timeSlotGenerationRepository: Repository<TimeSlotGeneration>,
    @InjectRepository(AthleteSchedule)
    private readonly athleteScheduleRepository: Repository<AthleteSchedule>,
    @InjectRepository(UserPaymentSubscription)
    private readonly subscriptionRepository: Repository<UserPaymentSubscription>,
    @InjectRepository(ClassUsage)
    private readonly classUsageRepository: Repository<ClassUsage>,
    @InjectRepository(Payment)
    private readonly paymentRepository: Repository<Payment>,
    @InjectRepository(WaitlistReservation)
    private readonly waitlistRepository: Repository<WaitlistReservation>,
    @InjectRepository(AvailableClass)
    private readonly availableClassRepository: Repository<AvailableClass>,
    @InjectRepository(AthleteInvitation)
    private readonly athleteInvitationRepository: Repository<AthleteInvitation>,
    @InjectRepository(STPSessionInstance)
    private readonly sessionRepository: Repository<STPSessionInstance>,
    private readonly paymentsService: PaymentsService,
  ) {}

  private normalizeTimeString(time?: string): string {
    if (!time) {
      return '00:00';
    }
    const parts = time.split(':');
    const hours = parts[0] ?? '00';
    const minutes = parts[1] ?? '00';
    return `${hours.padStart(2, '0')}:${minutes.padStart(2, '0')}`;
  }

  /** Variantes HH:MM / HH:MM:SS para matchear columnas time/varchar. */
  private timeColumnVariants(time?: string): string[] {
    const normalized = this.normalizeTimeString(time);
    const variants = new Set<string>([normalized]);
    if (/^\d{2}:\d{2}$/.test(normalized)) {
      variants.add(`${normalized}:00`);
    }
    return [...variants];
  }

  private dateKeyFromValue(value?: string | Date | null): string | undefined {
    return (
      toDateOnlyKey(value) ??
      (value instanceof Date
        ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
        : undefined)
    );
  }

  /**
   * Elige el TimeSlot a usar para un fijo.
   * Si el horario fijo no tiene resourceId, acepta cualquier recurso en esa fecha/hora (prioriza con cupo).
   */
  private pickTimeSlotForSchedule(
    candidatesByDate: Map<string, TimeSlot[]>,
    dateKey: string,
    scheduleResourceId: string | null,
  ): TimeSlot | undefined {
    const candidates = candidatesByDate.get(dateKey) ?? [];
    if (candidates.length === 0) return undefined;

    const filtered = scheduleResourceId
      ? candidates.filter((ts) => ts.resourceId === scheduleResourceId)
      : candidates;

    if (filtered.length === 0) return undefined;

    const withCapacity = filtered.find((ts) => {
      const reserved = ts.reservedCount ?? ts.reservations?.length ?? 0;
      return reserved < ts.capacity;
    });
    return withCapacity ?? filtered[0];
  }

  private timeToMinutes(time: string): number {
    const normalized = this.normalizeTimeString(time);
    const [hours, minutes] = normalized.split(':').map(Number);
    return (hours ?? 0) * 60 + (minutes ?? 0);
  }

  private minutesToTime(totalMinutes: number): string {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  }

  /**
   * Si falta el TimeSlot del fijo pero cae dentro de la config del día (turno normal o intermedio),
   * lo crea. Cubre huecos de agenda (ej. 19:30 intermedio ausente).
   */
  private async ensureTimeSlotFromScheduleConfig(
    company: Company,
    slotDate: Date,
    startTime: string,
    resourceId: string | null,
    scheduleConfigsByDay: Map<string, ScheduleConfig>,
  ): Promise<TimeSlot | null> {
    const dayOfWeek = slotDate.getDay();
    const config =
      scheduleConfigsByDay.get(`${dayOfWeek}|${resourceId ?? ''}`) ??
      scheduleConfigsByDay.get(`${dayOfWeek}|`);
    if (!config?.isActive) return null;

    const startMin = this.timeToMinutes(startTime);
    const configStartMin = this.timeToMinutes(config.startTime);
    const configEndMin = this.timeToMinutes(config.endTime);
    const duration = config.slotDurationMinutes || 60;
    if (duration <= 0) return null;
    if (startMin < configStartMin || startMin + duration > configEndMin) return null;

    const offset = startMin - configStartMin;
    const isMain = offset % duration === 0;
    const isIntermediate =
      !!config.allowIntermediateSlots &&
      offset % duration === Math.floor(duration / 2);
    if (!isMain && !isIntermediate) return null;

    const dateOnly = new Date(slotDate.getFullYear(), slotDate.getMonth(), slotDate.getDate());
    const normalizedStart = this.normalizeTimeString(startTime);
    const normalizedEnd = this.minutesToTime(startMin + duration);
    const resolvedResourceId = resourceId ?? config.resourceId ?? null;

    // Evitar duplicar si otro proceso lo creó entre el preload y ahora.
    const existing = await this.timeSlotRepository.findOne({
      where: {
        company: { id: company.id },
        date: dateOnly,
        startTime: In(this.timeColumnVariants(normalizedStart)),
        ...(resolvedResourceId ? { resourceId: resolvedResourceId } : { resourceId: IsNull() }),
      },
      relations: ['reservations'],
    });
    if (existing) return existing;

    const created = this.timeSlotRepository.create({
      date: dateOnly,
      startTime: normalizedStart,
      endTime: normalizedEnd,
      capacity: isIntermediate ? (config.intermediateCapacity || config.capacity) : config.capacity,
      durationMinutes: duration,
      isIntermediateSlot: isIntermediate,
      resourceId: resolvedResourceId,
      branchId: config.branchId ?? null,
      company,
      reservedCount: 0,
      attendedCount: 0,
    });
    const saved = await this.timeSlotRepository.save(created);
    this.logger.log(
      `ensureTimeSlotFromScheduleConfig -> created slot ${saved.id} date=${this.dateKeyFromValue(dateOnly)} start=${normalizedStart}`,
    );
    return saved;
  }

  private mapResourceSummary(resource?: ScheduleResource | null) {
    if (!resource) return null;
    return {
      id: resource.id,
      name: resource.name,
      type: resource.type,
      divisionId: resource.divisionId ?? null,
    };
  }

  private buildSlotExistsKey(
    date: Date,
    startTime: string,
    resourceId: string | null | undefined,
    isIntermediateSlot: boolean,
  ): string {
    const d = new Date(date);
    const dateKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    return `${dateKey}|${startTime}|${resourceId ?? ''}|${isIntermediateSlot}`;
  }

  private async getAthleteDivisionIdForCompany(userId: string, companyId: string): Promise<string | null> {
    const invitation = await this.athleteInvitationRepository.findOne({
      where: {
        user: { id: userId },
        company: { id: companyId },
        status: InvitationStatus.APPROVED,
      },
    });
    return invitation?.divisionId ?? null;
  }

  private static readonly SAME_DAY_RESERVATION_MESSAGE =
    'Ya tenés una reserva ese día. Para cambiar de horario, modificá esa reserva.';

  private async assertUserCanBookResourceSlot(
    userId: string,
    timeSlot: TimeSlot,
    excludeReservationId?: string,
  ): Promise<void> {
    const companyId = timeSlot.company?.id;
    if (!companyId) return;

    const resource = timeSlot.resource
      ?? (timeSlot.resourceId
        ? await this.scheduleResourceRepository.findOne({ where: { id: timeSlot.resourceId } })
        : null);

    if (resource?.divisionId) {
      const athleteDivisionId = await this.getAthleteDivisionIdForCompany(userId, companyId);
      if (athleteDivisionId !== resource.divisionId) {
        throw new BadRequestException('Este turno no está disponible para tu grupo o división');
      }
    }

    const sameDaySlotsQb = this.timeSlotRepository
      .createQueryBuilder('slot')
      .select('slot.id')
      .innerJoin('slot.company', 'company')
      .where('company.id = :companyId', { companyId })
      .andWhere('DATE(slot.date) = DATE(:slotDate)', { slotDate: timeSlot.date });

    const sameDayQb = this.reservationRepository
      .createQueryBuilder('reservation')
      .where('reservation.userId = :userId', { userId })
      .andWhere(`reservation.timeSlotId IN (${sameDaySlotsQb.getQuery()})`)
      .setParameters({ userId, ...sameDaySlotsQb.getParameters() });

    if (excludeReservationId) {
      sameDayQb.andWhere('reservation.id != :excludeReservationId', { excludeReservationId });
    }

    const sameDayReservation = await sameDayQb.getCount();

    if (sameDayReservation > 0) {
      throw new BadRequestException(ReservationsService.SAME_DAY_RESERVATION_MESSAGE);
    }
  }

  /**
   * Busca un horario fijo por id y verifica que el caller tenga permiso (dueño del horario o staff del centro).
   * @throws BadRequestException si no existe
   * @throws ForbiddenException si no tiene permiso
   */
  private async findAthleteScheduleWithPermission(
    recurringReservationId: string,
    callerId: string,
  ): Promise<AthleteSchedule> {
    const athleteSchedule = await this.athleteScheduleRepository.findOne({
      where: { id: recurringReservationId },
      relations: ['company', 'user'],
    });
    if (!athleteSchedule) {
      throw new BadRequestException('Horario del atleta no encontrado');
    }
    if (athleteSchedule.user?.id === callerId) {
      return athleteSchedule;
    }
    const isStaff = await this.isTurnosStaffOfCompany(callerId, athleteSchedule.company?.id);
    if (!isStaff) {
      throw new ForbiddenException('No tienes permiso para modificar este horario fijo');
    }
    return athleteSchedule;
  }

  private static readonly TURNOS_STAFF_ROLES: UserRole[] = [
    UserRole.STP_ADMIN,
    UserRole.DIRECTOR,
    UserRole.TRAINER,
    UserRole.SUB_TRAINER,
    UserRole.SECRETARIA,
  ];

  async callerCanLoadAthleteSlots(callerId: string, companyId?: string | null): Promise<boolean> {
    return this.isTurnosStaffOfCompany(callerId, companyId);
  }

  private async isTurnosStaffOfCompany(callerId: string, companyId?: string | null): Promise<boolean> {
    if (!companyId) return false;
    const company = await this.companyRepository.findOne({
      where: { id: companyId },
      relations: ['users'],
    });
    return !!company?.users?.some(
      (user) => user.id === callerId && ReservationsService.TURNOS_STAFF_ROLES.includes(user.role),
    );
  }

  private async isApprovedAthleteOfCompany(athleteUserId: string, companyId: string): Promise<boolean> {
    const invitation = await this.athleteInvitationRepository.findOne({
      where: {
        user: { id: athleteUserId },
        company: { id: companyId },
        status: InvitationStatus.APPROVED,
      },
    });
    return !!invitation;
  }

  async assertCallerCanCreateReservation(
    callerId: string,
    athleteUserId: string,
    timeSlotId: string,
  ): Promise<void> {
    if (callerId === athleteUserId) return;

    const timeSlot = await this.timeSlotRepository.findOne({
      where: { id: timeSlotId },
      relations: ['company'],
    });
    if (!timeSlot) {
      throw new BadRequestException('El turno no existe o ya no está disponible');
    }
    const companyId = timeSlot.company?.id;
    const isStaff = await this.isTurnosStaffOfCompany(callerId, companyId);
    if (!isStaff) {
      throw new ForbiddenException('Solo puedes reservar para tu propia cuenta');
    }
    if (!companyId || !(await this.isApprovedAthleteOfCompany(athleteUserId, companyId))) {
      throw new ForbiddenException('El atleta no pertenece a este centro');
    }
  }

  private async hasOtherReservationAtSameTime(
    userId: string,
    timeSlot: TimeSlot,
    excludeReservationId: string,
  ): Promise<boolean> {
    const companyId = timeSlot.company?.id;
    if (!companyId) return false;

    const sameTimeSlotsQb = this.timeSlotRepository
      .createQueryBuilder('slot')
      .select('slot.id')
      .innerJoin('slot.company', 'company')
      .where('company.id = :companyId', { companyId })
      .andWhere('DATE(slot.date) = DATE(:slotDate)', { slotDate: timeSlot.date })
      .andWhere('slot.startTime = :startTime', { startTime: timeSlot.startTime });

    const count = await this.reservationRepository
      .createQueryBuilder('reservation')
      .where('reservation.userId = :userId', { userId })
      .andWhere('reservation.id != :excludeReservationId', { excludeReservationId })
      .andWhere(`reservation.timeSlotId IN (${sameTimeSlotsQb.getQuery()})`)
      .setParameters({ userId, excludeReservationId, ...sameTimeSlotsQb.getParameters() })
      .getCount();

    return count > 0;
  }

  /**
   * Reasignación de un turno por staff del centro.
   * No cambia créditos del período. El tope semanal aplica solo si el plan lo tiene activo.
   */
  private async canStaffReassignReservation(
    reservation: Reservation,
    newTimeSlotId?: string,
  ): Promise<{ canModify: boolean; reason?: string; canRecover?: boolean }> {
    if (reservation.attendanceStatus != null) {
      return {
        canModify: false,
        reason: 'Este turno ya tiene asistencia marcada',
      };
    }

    if (isSlotInThePast(reservation.timeSlot.date, reservation.timeSlot.startTime)) {
      return {
        canModify: false,
        reason: 'Este turno ya comenzó',
      };
    }

    if (!newTimeSlotId) {
      return { canModify: true, canRecover: true };
    }

    if (newTimeSlotId === reservation.timeSlot.id) {
      return {
        canModify: false,
        reason: 'Elegí otro horario',
      };
    }

    const newTimeSlot = await this.timeSlotRepository.findOne({
      where: { id: newTimeSlotId },
      relations: ['company', 'resource'],
    });

    if (!newTimeSlot) {
      return { canModify: false, reason: 'El nuevo horario no existe' };
    }

    const companyId = reservation.timeSlot.company?.id;
    if (!newTimeSlot.company?.id || newTimeSlot.company.id !== companyId) {
      return { canModify: false, reason: 'El horario no pertenece a este centro' };
    }

    if (isSlotInThePast(newTimeSlot.date, newTimeSlot.startTime)) {
      return { canModify: false, reason: 'El horario elegido ya pasó' };
    }

    if (!newTimeSlot.isAvailable()) {
      return { canModify: false, reason: 'El nuevo horario no tiene disponibilidad' };
    }

    const athleteId = reservation.user.id;
    try {
      await this.assertUserCanBookResourceSlot(athleteId, newTimeSlot, reservation.id);
    } catch (error) {
      if (error instanceof BadRequestException) {
        const response = error.getResponse();
        const reason = typeof response === 'string'
          ? response
          : (response as { message?: string })?.message || 'Este turno no está disponible para el atleta';
        return { canModify: false, reason: Array.isArray(reason) ? reason[0] : reason };
      }
      throw error;
    }

    const destinationDate = newTimeSlot.date;
    const activeSubscription = await this.getActiveSubscriptionForUser(athleteId, companyId, destinationDate);
    if (!activeSubscription) {
      return {
        canModify: false,
        reason: 'El horario queda fuera del período pago del atleta',
      };
    }

    const enforceWeeklyLimit = activeSubscription.paymentPlan?.enforceWeeklyLimit !== false;
    const classesPerWeek = activeSubscription.paymentPlan?.classesPerWeek || 0;
    if (enforceWeeklyLimit && classesPerWeek > 0) {
      const dateKey = toDateOnlyKey(destinationDate);
      const weekAnchor = dateKey ? new Date(`${dateKey}T12:00:00.000Z`) : new Date(destinationDate);
      const weekStart = this.getWeekStartDate(weekAnchor);
      const weekEnd = this.getWeekEndDate(weekAnchor);
      const weekReservations = await this.reservationRepository.find({
        where: {
          user: { id: athleteId },
          timeSlot: {
            date: Between(weekStart, weekEnd),
            company: { id: companyId },
          },
        },
      });
      const othersThisWeek = weekReservations.filter((row) => row.id !== reservation.id).length;
      if (othersThisWeek >= classesPerWeek) {
        return {
          canModify: false,
          reason: 'Esa semana ya alcanzó el cupo semanal del plan',
        };
      }
    }

    return { canModify: true, canRecover: true };
  }

  /**
   * Obtener clave de semana en formato YYYY-WW
   */
  private getWeekKey(date: Date): string {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    // Obtener lunes de la semana
    const day = d.getDay();
    const diff = d.getDate() - day + (day === 0 ? -6 : 1); // Ajustar para que lunes sea el primer día
    const monday = new Date(d.setDate(diff));
    
    // Calcular número de semana ISO
    const startOfYear = new Date(monday.getFullYear(), 0, 1);
    const days = Math.floor((monday.getTime() - startOfYear.getTime()) / (24 * 60 * 60 * 1000));
    const weekNumber = Math.ceil((days + startOfYear.getDay() + 1) / 7);
    
    return `${monday.getFullYear()}-W${weekNumber.toString().padStart(2, '0')}`;
  }

  /**
   * Obtener fecha de inicio de semana (lunes)
   */
  private getWeekStartDate(date: Date): Date {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    const day = d.getDay();
    const diff = d.getDate() - day + (day === 0 ? -6 : 1); // Ajustar para que lunes sea el primer día
    const monday = new Date(d.setDate(diff));
    monday.setHours(0, 0, 0, 0);
    return monday;
  }

  /**
   * Obtener fecha de fin de semana (domingo)
   */
  private getWeekEndDate(date: Date): Date {
    const monday = this.getWeekStartDate(date);
    const sunday = new Date(monday);
    sunday.setDate(sunday.getDate() + 6);
    sunday.setHours(23, 59, 59, 999);
    return sunday;
  }

  /**
   * Obtener la suscripción accesible de un usuario (período pagado vigente).
   */
  private async getActiveSubscriptionForUser(
    userId: string,
    companyId?: string,
    referenceDate?: Date,
  ): Promise<UserPaymentSubscription | null> {
    return this.paymentsService.getAccessibleSubscriptionForUser(
      userId,
      companyId,
      referenceDate,
    );
  }

  /**
   * Respuesta plana de alta de reserva: evita JSON circular
   * (Reservation ↔ AvailableClass, TimeSlot ↔ Reservation).
   */
  private toReservationCreateResponse(reservation: Reservation) {
    const availableClass = reservation.availableClass
      ? {
          id: reservation.availableClass.id,
          status: reservation.availableClass.status,
          usedAt: reservation.availableClass.usedAt,
          expiresAt: reservation.availableClass.expiresAt,
          intendedDate: reservation.availableClass.intendedDate,
        }
      : null;

    const timeSlot = reservation.timeSlot
      ? {
          id: reservation.timeSlot.id,
          date: reservation.timeSlot.date,
          startTime: reservation.timeSlot.startTime,
          endTime: reservation.timeSlot.endTime,
          capacity: reservation.timeSlot.capacity,
          reservedCount: reservation.timeSlot.reservedCount,
          companyId: reservation.timeSlot.company?.id ?? null,
          resourceId: reservation.timeSlot.resource?.id ?? null,
        }
      : null;

    return {
      id: reservation.id,
      timeSlotId: reservation.timeSlotId,
      attendanceStatus: reservation.attendanceStatus,
      createdAt: reservation.createdAt,
      updatedAt: reservation.updatedAt,
      availableClass,
      timeSlot,
    };
  }

  async createReservation(userId: string, timeSlotId: string): Promise<Reservation | Record<string, unknown>> {
    this.logger.debug(`createReservation -> userId=${userId}, timeSlotId=${timeSlotId}`);

    // 1. Validar que el time slot existe
    let timeSlot = await this.timeSlotRepository.findOne({
      where: { id: timeSlotId },
      relations: ['reservations', 'company', 'resource'],
    });

    if (!timeSlot) {
      this.logger.warn(`createReservation -> timeSlot not found: ${timeSlotId}`);
      throw new BadRequestException('El turno no existe o ya no está disponible');
    }

    const companyId = timeSlot.company?.id;
    const activeSubscription = await this.getActiveSubscriptionForUser(
      userId,
      companyId,
      timeSlot.date,
    );
    if (!activeSubscription) {
      throw new BadRequestException('No tienes una suscripción activa para reservar clases');
    }
    this.logger.debug(`createReservation -> activeSubscription=${activeSubscription.id}`);

    // 3. Validar que puede reservar (plan pagado para este período, clases disponibles)
    // Pasar la fecha del turno para validar que haya un pago pagado para ese período
    const bookCheck = await this.paymentsService.canUserBookClass(activeSubscription.id, timeSlot.date);
    if (!bookCheck.canBook) {
      this.logger.warn(
        `createReservation -> canBookClass=false for subscription=${activeSubscription.id}, reason=${bookCheck.reason}`,
      );
      throw new BadRequestException(
        bookCheck.message ?? 'No puedes reservar clases. Verifica que tengas el pago del mes correspondiente o clases disponibles',
      );
    }

    await this.assertUserCanBookResourceSlot(userId, timeSlot);

    // 4. Validar que el time slot esté disponible
    if (timeSlot.isAvailable()) {
      if (isSlotInThePast(timeSlot.date, timeSlot.startTime)) {
        throw new BadRequestException('No puedes reservar un turno en el pasado');
      }

      timeSlot.reservedCount += 1;
      if (!timeSlot.id) {
        timeSlot = await this.timeSlotRepository.save(timeSlot);
      }
      await this.timeSlotRepository.save(timeSlot);

      if (!timeSlot.id) {
        throw new BadRequestException('No se pudo determinar el turno para la reserva');
      }

      const reservation = this.reservationRepository.create();
      reservation.user = { id: userId } as any;
      reservation.timeSlot = timeSlot;
      reservation.timeSlotId = timeSlot.id;

      const savedReservation = await this.reservationRepository.save(reservation);
      this.logger.log(`createReservation -> reservation created id=${savedReservation.id}`);

      const syncCredits = () =>
        this.paymentsService.syncActiveSubscriptionCredits(
          userId,
          timeSlot.company?.id ?? null,
        );

      // Si ese día ya tiene un presente sin reserva, el crédito ya está pago.
      const dayCoveredByWalkIn = await this.paymentsService.hasWalkInUsageOnDate(
        userId,
        timeSlot.date,
      );
      if (dayCoveredByWalkIn) {
        this.logger.log(
          `createReservation -> walk-in already covers ${toDateOnlyKey(timeSlot.date)}, skipping class usage`,
        );
        await syncCredits();
        return this.toReservationCreateResponse(savedReservation);
      }

      // 5. Intentar consumir una clase disponible antes de registrar uso del período
      const slotDate = new Date(timeSlot.date);
      slotDate.setHours(0, 0, 0, 0);
      
      // Buscar una clase disponible válida
      const availableClasses = await this.getUserAvailableClasses(userId);
      const validAvailableClass = availableClasses.find(ac => {
        const expiresAt = new Date(ac.expiresAt);
        expiresAt.setHours(0, 0, 0, 0);
        return ac.status === AvailableClassStatus.AVAILABLE && 
               expiresAt >= slotDate &&
               ac.subscription?.id === activeSubscription.id;
      });

      if (validAvailableClass) {
        // Consumir la clase disponible
        try {
          validAvailableClass.status = AvailableClassStatus.USED;
          validAvailableClass.usedAt = new Date();
          validAvailableClass.reservation = savedReservation;
          await this.availableClassRepository.save(validAvailableClass);
          
          // Vincular la reserva con la clase disponible
          savedReservation.availableClass = validAvailableClass;
          await this.reservationRepository.save(savedReservation);
          
          this.logger.log(`createReservation -> used available class id=${validAvailableClass.id} instead of period class`);
          await syncCredits();
          return this.toReservationCreateResponse(savedReservation);
        } catch (error) {
          this.logger.error(`createReservation -> error consuming available class: ${error?.message}`, error?.stack);
          // Si falla, continuar con el registro normal de uso de clase
        }
      }

      // El crédito se consume al marcar asistencia, no al reservar.
      // La reserva pendiente baja los libres vía sync.
      await syncCredits();
      return this.toReservationCreateResponse(savedReservation);
    } else {
      this.logger.warn(`createReservation -> timeSlot full id=${timeSlot.id}`);
      throw new BadRequestException('No hay cupo disponible en este horario. Elegí otro turno.');
    }
  }

  async cancelReservation(reservationId: string, callerId: string): Promise<void> {
    const reservation = await this.reservationRepository.findOne({
      where: { id: reservationId },
      relations: ['timeSlot', 'timeSlot.company', 'user'],
    });

    if (!reservation) {
      throw new BadRequestException('Reserva no encontrada');
    }

    const athleteUserId = reservation.user.id;
    const isOwner = athleteUserId === callerId;
    const companyId = reservation.timeSlot.company?.id;
    const isStaff = !isOwner && (await this.isTurnosStaffOfCompany(callerId, companyId));

    if (!isOwner && !isStaff) {
      throw new ForbiddenException('Solo puedes cancelar tus propias reservas');
    }

    if (isOwner) {
      if (!isAtLeastHoursBeforeSlot(
        reservation.timeSlot.date,
        reservation.timeSlot.startTime,
        ATHLETE_RESERVATION_CHANGE_HOURS,
      )) {
        throw new BadRequestException(
          `Solo puedes cancelar tu reserva con al menos ${ATHLETE_RESERVATION_CHANGE_HOURS} hora de anticipación`,
        );
      }
    } else if (reservation.attendanceStatus != null) {
      throw new BadRequestException('Este turno ya tiene asistencia marcada');
    }

    const timeSlot = reservation.timeSlot;
    timeSlot.reservedCount = Math.max(0, timeSlot.reservedCount - 1);
    
    // Si había asistencia marcada, también decrementar attendedCount
    if (reservation.attendanceStatus === true) {
      timeSlot.attendedCount = Math.max(0, (timeSlot.attendedCount || 0) - 1);
    }
    
    await this.timeSlotRepository.save(timeSlot);
    await this.reservationRepository.remove(reservation);

    const activeSubscription = await this.getActiveSubscriptionForUser(
      athleteUserId,
      companyId,
      timeSlot.date,
    );
    if (activeSubscription) {
      await this.paymentsService.refreshWeeklyClassCounters(activeSubscription.id);
      await this.paymentsService.syncActiveSubscriptionCredits(athleteUserId, companyId);
    }

    // Procesar lista de espera después de cancelar la reserva
    try {
      const waitlistResult = await this.processWaitlistForTimeSlot(timeSlot.id);
      if (waitlistResult.createdReservations > 0) {
        this.logger.log(`cancelReservation -> processed waitlist: ${waitlistResult.createdReservations} reservations created from waitlist`);
      }
      if (waitlistResult.errors.length > 0) {
        this.logger.warn(`cancelReservation -> waitlist processing errors: ${waitlistResult.errors.join('; ')}`);
      }
    } catch (error) {
      // No fallar la cancelación si hay error procesando lista de espera
      this.logger.error(`cancelReservation -> error processing waitlist: ${error?.message}`, error?.stack);
    }
  }

  /**
   * Validar si se puede modificar una reserva
   * Reglas:
   * - 1 hora de anticipación antes del horario (hora de Argentina), igual que cancelar
   * - Si newTimeSlotId está presente, validar que esté en la misma semana
   * - Si tiene plan de 3x semana, no puede tener más de 3 reservas en la semana
   */
  async canModifyReservation(
    reservationId: string,
    userId: string,
    newTimeSlotId?: string
  ): Promise<{ canModify: boolean; reason?: string; canRecover?: boolean }> {
    const reservation = await this.reservationRepository.findOne({
      where: { id: reservationId },
      relations: ['timeSlot', 'user', 'timeSlot.company']
    });

    if (!reservation) {
      throw new BadRequestException('Reserva no encontrada');
    }

    if (reservation.user.id !== userId) {
      const companyId = reservation.timeSlot?.company?.id;
      const canReassign = await this.isTurnosStaffOfCompany(userId, companyId);
      if (!canReassign) {
        throw new ForbiddenException('Solo puedes modificar tus propias reservas');
      }
      return this.canStaffReassignReservation(reservation, newTimeSlotId);
    }

    const timeSlot = reservation.timeSlot;
    const dateKey = toDateOnlyKey(timeSlot.date);
    const timeSlotDate = dateKey
      ? new Date(`${dateKey}T12:00:00.000Z`)
      : new Date(timeSlot.date);

    if (!isAtLeastHoursBeforeSlot(timeSlot.date, timeSlot.startTime, ATHLETE_RESERVATION_CHANGE_HOURS)) {
      return {
        canModify: false,
        reason: `Solo puedes modificar tu reserva con al menos ${ATHLETE_RESERVATION_CHANGE_HOURS} hora de anticipación`,
      };
    }

    // Si se está cambiando a otro horario, validar recuperación semanal
    if (newTimeSlotId) {
      const activeSubscription = await this.getActiveSubscriptionForUser(userId);
      if (!activeSubscription) {
        return {
          canModify: false,
          reason: 'No tienes una suscripción activa',
        };
      }

      const paymentPlan = activeSubscription.paymentPlan;
      const enforceWeeklyLimit = paymentPlan?.enforceWeeklyLimit !== false;
      const classesPerWeek = paymentPlan?.classesPerWeek || 0;

      // Obtener la semana actual (lunes a domingo)
      const weekStart = this.getWeekStartDate(timeSlotDate);
      const weekEnd = this.getWeekEndDate(timeSlotDate);

      // Contar reservas de esta semana excluyendo la actual
      const weekReservations = await this.reservationRepository.find({
        where: {
          user: { id: userId },
          timeSlot: {
            date: Between(weekStart, weekEnd),
          },
        },
        relations: ['timeSlot'],
      });

      const reservationsThisWeek = weekReservations.filter((r) => r.id !== reservationId).length;

      // Validar que el nuevo time slot esté en la misma semana
      const newTimeSlot = await this.timeSlotRepository.findOne({
        where: { id: newTimeSlotId },
        relations: ['company', 'resource'],
      });

      if (!newTimeSlot) {
        return {
          canModify: false,
          reason: 'El nuevo horario no existe',
        };
      }

      try {
        await this.assertUserCanBookResourceSlot(userId, newTimeSlot, reservationId);
      } catch (error) {
        if (error instanceof BadRequestException) {
          const response = error.getResponse();
          const reason = typeof response === 'string'
            ? response
            : (response as { message?: string })?.message || ReservationsService.SAME_DAY_RESERVATION_MESSAGE;
          return { canModify: false, reason: Array.isArray(reason) ? reason[0] : reason };
        }
        throw error;
      }

      const newTimeSlotDate = new Date(newTimeSlot.date);
      if (newTimeSlotDate < weekStart || newTimeSlotDate > weekEnd) {
        return {
          canModify: true,
          canRecover: false,
          reason: 'Solo puedes recuperar clases dentro de la misma semana',
        };
      }

      if (enforceWeeklyLimit && classesPerWeek > 0 && reservationsThisWeek >= classesPerWeek) {
        return {
          canModify: true,
          canRecover: false,
          reason: 'Ya has usado todas tus clases de esta semana. Solo puedes recuperar clases dentro de la misma semana.',
        };
      }
    }

    return {
      canModify: true,
      canRecover: true,
    };
  }

  /**
   * Modificar reserva (cambiar horario del día)
   */
  async modifyReservation(
    reservationId: string,
    userId: string,
    newTimeSlotId: string
  ): Promise<Reservation> {
    const validation = await this.canModifyReservation(reservationId, userId, newTimeSlotId);

    if (!validation.canModify) {
      throw new BadRequestException(validation.reason || 'No se puede modificar la reserva');
    }

    if (validation.canRecover === false) {
      throw new BadRequestException(validation.reason || 'No se puede recuperar la clase');
    }

    const reservation = await this.reservationRepository.findOne({
      where: { id: reservationId },
      relations: ['timeSlot', 'timeSlot.company', 'user'],
    });

    if (!reservation) {
      throw new BadRequestException('Reserva no encontrada');
    }

    const isOwner = reservation.user.id === userId;

    const newTimeSlot = await this.timeSlotRepository.findOne({
      where: { id: newTimeSlotId },
      relations: ['reservations', 'company'],
    });

    if (!newTimeSlot) {
      throw new BadRequestException('Nuevo horario no encontrado');
    }

    // Validar disponibilidad del nuevo horario
    if (!newTimeSlot.isAvailable()) {
      throw new BadRequestException('El nuevo horario no tiene disponibilidad');
    }

    const oldTimeSlot = reservation.timeSlot;

    // Actualizar reserva
    reservation.timeSlot = newTimeSlot;
    reservation.timeSlotId = newTimeSlot.id;

    // Actualizar contadores
    oldTimeSlot.reservedCount = Math.max(0, (oldTimeSlot.reservedCount || 0) - 1);
    newTimeSlot.reservedCount = (newTimeSlot.reservedCount || 0) + 1;

    await this.timeSlotRepository.save([oldTimeSlot, newTimeSlot]);
    const updatedReservation = await this.reservationRepository.save(reservation);

    this.logger.log(
      `modifyReservation -> reservation ${reservationId} modified from ${oldTimeSlot.id} to ${newTimeSlot.id}`
    );

    if (!isOwner) {
      const companyId = oldTimeSlot.company?.id ?? newTimeSlot.company?.id;
      const activeSubscription = await this.getActiveSubscriptionForUser(
        reservation.user.id,
        companyId,
        newTimeSlot.date,
      );
      if (activeSubscription) {
        await this.paymentsService.refreshWeeklyClassCounters(activeSubscription.id);
      }

      try {
        const waitlistResult = await this.processWaitlistForTimeSlot(oldTimeSlot.id);
        if (waitlistResult.createdReservations > 0) {
          this.logger.log(`modifyReservation -> processed waitlist: ${waitlistResult.createdReservations} reservations created from waitlist`);
        }
      } catch (error) {
        this.logger.error(`modifyReservation -> error processing waitlist: ${error?.message}`, error?.stack);
      }
    }

    return updatedReservation;
  }

  async createTimeSlots(
    companyId: string,
    daysOfWeek: number[],      // Ejemplo: [1, 2, 3, 4, 5] para Lunes a Viernes
    startTime: string,         // Ejemplo: "06:00"
    endTime: string,           // Ejemplo: "21:00"
    capacity: number,          // Ejemplo: 10 alumnos
    startDate: Date,           // Fecha inicial del rango
    endDate: Date              // Fecha final del rango
  ): Promise<TimeSlot[]> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });

    if (!company) {
      throw new BadRequestException('Invalid company ID');
    }

    const timeSlots: TimeSlot[] = [];
    let currentDate = new Date(startDate);

    while (currentDate <= endDate) {
      const dayOfWeek = currentDate.getDay();

      if (daysOfWeek.includes(dayOfWeek)) {
        let currentTime = new Date(`${currentDate.toISOString().split('T')[0]}T${startTime}`);
        const endTimeDate = new Date(`${currentDate.toISOString().split('T')[0]}T${endTime}`);

        while (currentTime < endTimeDate) {
          const slot = this.timeSlotRepository.create({
            date: currentDate,
            startTime: currentTime.toISOString().split('T')[1].slice(0, 5),
            endTime: new Date(currentTime.getTime() + 60 * 60 * 1000).toISOString().split('T')[1].slice(0, 5),
            capacity: capacity,
            company: company,
          });

          timeSlots.push(slot);
          currentTime = new Date(currentTime.getTime() + 60 * 60 * 1000);
        }
      }
      // Avanza al siguiente día
      currentDate.setDate(currentDate.getDate() + 1);
    }

    return await this.timeSlotRepository.save(timeSlots);
  }

  // Métodos para la configuración de horarios
  async listScheduleResources(companyId: string, branchId?: string): Promise<ScheduleResource[]> {
    return this.scheduleResourceRepository.find({
      where: { companyId, ...(branchId ? { branchId } : {}) },
      order: { sortOrder: 'ASC', name: 'ASC' },
    });
  }

  async createScheduleResource(companyId: string, dto: CreateScheduleResourceDto): Promise<ScheduleResource> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!company) {
      throw new BadRequestException('Company not found');
    }

    const resource = this.scheduleResourceRepository.create({
      name: dto.name.trim(),
      type: dto.type ?? ScheduleResourceType.SPACE,
      defaultCapacity: dto.defaultCapacity ?? 10,
      sortOrder: dto.sortOrder ?? 0,
      divisionId: dto.divisionId ?? null,
      branchId: dto.branchId ?? null,
      companyId,
    });

    return this.scheduleResourceRepository.save(resource);
  }

  async updateScheduleResource(
    companyId: string,
    resourceId: string,
    dto: UpdateScheduleResourceDto,
  ): Promise<ScheduleResource> {
    const resource = await this.scheduleResourceRepository.findOne({
      where: { id: resourceId, companyId },
    });
    if (!resource) {
      throw new BadRequestException('Recurso no encontrado');
    }

    if (dto.name !== undefined) resource.name = dto.name.trim();
    if (dto.type !== undefined) resource.type = dto.type;
    if (dto.defaultCapacity !== undefined) resource.defaultCapacity = dto.defaultCapacity;
    if (dto.sortOrder !== undefined) resource.sortOrder = dto.sortOrder;
    if (dto.divisionId !== undefined) resource.divisionId = dto.divisionId;
    if (dto.isActive !== undefined) resource.isActive = dto.isActive;

    return this.scheduleResourceRepository.save(resource);
  }

  async deleteScheduleResource(companyId: string, resourceId: string): Promise<void> {
    const resource = await this.scheduleResourceRepository.findOne({
      where: { id: resourceId, companyId },
    });
    if (!resource) {
      throw new BadRequestException('Recurso no encontrado');
    }
    await this.scheduleResourceRepository.remove(resource);
  }

  async createScheduleConfig(companyId: string, createScheduleConfigDto: any): Promise<ScheduleConfig> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });

    if (!company) {
      throw new BadRequestException('Company not found');
    }

    const resourceId = createScheduleConfigDto.resourceId ?? null;
    const branchId = createScheduleConfigDto.branchId ?? null;
    const duplicateWhere: Record<string, unknown> = {
      company: { id: companyId },
      dayOfWeek: createScheduleConfigDto.dayOfWeek,
      ...(branchId ? { branchId } : { branchId: IsNull() }),
    };
    if (resourceId) {
      duplicateWhere.resourceId = resourceId;
    } else {
      duplicateWhere.resourceId = IsNull();
    }

    const existing = await this.scheduleConfigRepository.findOne({ where: duplicateWhere as any });
    if (existing) {
      throw new BadRequestException(
        resourceId
          ? 'Ya existe una configuración para este día y recurso'
          : 'Ya existe una configuración para este día',
      );
    }

    if (resourceId) {
      const resource = await this.scheduleResourceRepository.findOne({
        where: { id: resourceId, companyId, isActive: true },
      });
      if (!resource) {
        throw new BadRequestException('El recurso no existe o no pertenece al centro');
      }
    }

    const result = await this.scheduleConfigRepository.insert({
      ...createScheduleConfigDto,
      resourceId,
      branchId,
      company: { id: companyId },
    });

    return await this.scheduleConfigRepository.findOne({
      where: { id: result.identifiers[0].id },
      relations: ['resource'],
    });
  }

  async getScheduleConfigs(companyId: string, branchId?: string): Promise<ScheduleConfig[]> {
    return this.scheduleConfigRepository.find({
      where: {
        company: { id: companyId },
        ...(branchId ? { branchId } : {}),
      },
      relations: ['resource'],
      order: { dayOfWeek: 'ASC', startTime: 'ASC' },
    });
  }

  async updateScheduleConfig(id: string, updateScheduleConfigDto: any): Promise<ScheduleConfig> {
    const scheduleConfig = await this.scheduleConfigRepository.findOne({ where: { id } });
    
    if (!scheduleConfig) {
      throw new BadRequestException('Schedule config not found');
    }

    Object.assign(scheduleConfig, updateScheduleConfigDto);
    return await this.scheduleConfigRepository.save(scheduleConfig);
  }

  async deleteScheduleConfig(id: string): Promise<void> {
    const scheduleConfig = await this.scheduleConfigRepository.findOne({ where: { id } });
    
    if (!scheduleConfig) {
      throw new BadRequestException('Schedule config not found');
    }

    await this.scheduleConfigRepository.remove(scheduleConfig);
  }

  async generateTimeSlotsFromConfig(
    companyId: string,
    startDate: Date,
    endDate: Date,
    branchId?: string,
  ): Promise<TimeSlot[]> {
    const scheduleConfigs = await this.getScheduleConfigs(companyId, branchId);
    const activeConfigs = scheduleConfigs.filter((config) => config.isActive);

    const company = await this.companyRepository.findOne({ where: { id: companyId } });

    if (!company) {
      throw new BadRequestException('Company not found');
    }

    if (activeConfigs.length === 0) {
      throw new BadRequestException('No hay configuraciones de horarios para esta compañía. Primero debes configurar los horarios.');
    }

    const rangeStart = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
    const rangeEnd = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());

    const existingSlots = await this.timeSlotRepository.find({
      where: {
        company: { id: companyId },
        date: Between(rangeStart, rangeEnd),
        ...(branchId ? { branchId } : {}),
      },
    });
    const existingKeys = new Set(
      existingSlots.map((slot) =>
        this.buildSlotExistsKey(slot.date, slot.startTime, slot.resourceId, slot.isIntermediateSlot),
      ),
    );

    const timeSlots: TimeSlot[] = [];
    let currentDate = new Date(rangeStart);
    let totalDaysProcessed = 0;
    let totalSlotsCreated = 0;

    while (currentDate <= rangeEnd) {
      const dayOfWeek = currentDate.getDay();
      const configsForDay = activeConfigs.filter((config) => config.dayOfWeek === dayOfWeek);

      for (const configForDay of configsForDay) {
        const year = currentDate.getFullYear();
        const month = currentDate.getMonth();
        const day = currentDate.getDate();

        const [startHour, startMinute] = configForDay.startTime.split(':').map(Number);
        const [endHour, endMinute] = configForDay.endTime.split(':').map(Number);

        let currentTime = new Date(year, month, day, startHour, startMinute, 0, 0);
        const endTimeDate = new Date(year, month, day, endHour, endMinute, 0, 0);
        const slotDuration = (configForDay.slotDurationMinutes || 60) * 60 * 1000;
        const resourceId = configForDay.resourceId ?? null;

        while (currentTime < endTimeDate) {
          const slotEndTime = new Date(currentTime.getTime() + slotDuration);

          if (slotEndTime <= endTimeDate) {
            const startTimeStr = currentTime.toTimeString().slice(0, 5);
            const existsKey = this.buildSlotExistsKey(
              new Date(year, month, day),
              startTimeStr,
              resourceId,
              false,
            );

            if (!existingKeys.has(existsKey)) {
              const slot = this.timeSlotRepository.create({
                date: new Date(year, month, day),
                startTime: startTimeStr,
                endTime: slotEndTime.toTimeString().slice(0, 5),
                capacity: configForDay.capacity,
                durationMinutes: configForDay.slotDurationMinutes || 60,
                isIntermediateSlot: false,
                resourceId,
                branchId: configForDay.branchId ?? branchId ?? null,
                company: company,
              });
              timeSlots.push(slot);
              existingKeys.add(existsKey);
              totalSlotsCreated++;
            }
          }

          currentTime = new Date(currentTime.getTime() + slotDuration);
        }

        if (configForDay.allowIntermediateSlots && configForDay.intermediateCapacity) {
          const intermediateSlotDuration = slotDuration;
          const offsetTime = slotDuration / 2;

          let intermediateTime = new Date(year, month, day, startHour, startMinute, 0, 0);
          intermediateTime = new Date(intermediateTime.getTime() + offsetTime);

          while (intermediateTime < endTimeDate) {
            const intermediateEndTime = new Date(intermediateTime.getTime() + intermediateSlotDuration);

            if (intermediateEndTime <= endTimeDate) {
              const startTimeStr = intermediateTime.toTimeString().slice(0, 5);
              const existsKey = this.buildSlotExistsKey(
                new Date(year, month, day),
                startTimeStr,
                resourceId,
                true,
              );

              if (!existingKeys.has(existsKey)) {
                const intermediateSlot = this.timeSlotRepository.create({
                  date: new Date(year, month, day),
                  startTime: startTimeStr,
                  endTime: intermediateEndTime.toTimeString().slice(0, 5),
                  capacity: configForDay.intermediateCapacity,
                  durationMinutes: configForDay.slotDurationMinutes || 60,
                  isIntermediateSlot: true,
                  resourceId,
                  branchId: configForDay.branchId ?? branchId ?? null,
                  company: company,
                });
                timeSlots.push(intermediateSlot);
                existingKeys.add(existsKey);
                totalSlotsCreated++;
              }
            }

            intermediateTime = new Date(intermediateTime.getTime() + slotDuration);
          }
        }
      }

      totalDaysProcessed++;
      currentDate.setDate(currentDate.getDate() + 1);
    }

    if (timeSlots.length === 0) {
      throw new BadRequestException('No se pudieron generar turnos. Verifica que las configuraciones de horarios estén activas y cubran los días en el rango de fechas.');
    }

    const savedTimeSlots = await this.timeSlotRepository.save(timeSlots);

    const startDateOnly = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
    const endDateForHistory = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());

    const generationRecord = this.timeSlotGenerationRepository.create({
      startDate: startDateOnly,
      endDate: endDateForHistory,
      totalDays: totalDaysProcessed,
      totalTimeSlots: totalSlotsCreated,
      daysWithConfig: activeConfigs.length,
      daysWithoutConfig: totalDaysProcessed - totalSlotsCreated,
      branchId: branchId ?? null,
      company: company,
    });

    await this.timeSlotGenerationRepository.save(generationRecord);

    return savedTimeSlots;
  }

  async getTimeSlots(
    companyId: string,
    startDate?: Date,
    endDate?: Date,
    branchId?: string,
  ): Promise<TimeSlot[]> {
    const queryBuilder = this.timeSlotRepository
      .createQueryBuilder('timeSlot')
      .leftJoinAndSelect('timeSlot.company', 'company')
      .leftJoinAndSelect('timeSlot.resource', 'resource')
      .where('company.id = :companyId', { companyId })
      .orderBy('timeSlot.date', 'ASC')
      .addOrderBy('timeSlot.startTime', 'ASC')
      .addOrderBy('resource.sortOrder', 'ASC', 'NULLS LAST');

    if (branchId) {
      queryBuilder.andWhere('timeSlot.branchId = :branchId', { branchId });
    }

    if (startDate) {
      queryBuilder.andWhere('timeSlot.date >= :startDate', { startDate });
    }

    if (endDate) {
      queryBuilder.andWhere('timeSlot.date <= :endDate', { endDate });
    }

    return await queryBuilder.getMany();
  }

  async getAvailableTimeSlots(
    companyId: string,
    startDate?: Date,
    endDate?: Date,
    userId?: string,
    branchId?: string,
  ): Promise<any[]> {
    const timeSlots = await this.getTimeSlots(companyId, startDate, endDate, branchId);
    const reservedCount = (slot: TimeSlot) => slot.reservedCount ?? 0;

    let athleteDivisionId: string | null = null;
    if (userId) {
      athleteDivisionId = await this.getAthleteDivisionIdForCompany(userId, companyId);
    }

    const visibleSlots = timeSlots.filter((slot) => {
      const divisionId = slot.resource?.divisionId ?? null;
      if (!divisionId) return true;
      if (!userId) return true;
      return athleteDivisionId === divisionId;
    });

    return visibleSlots.map((slot) => {
      const count = reservedCount(slot);
      return {
        id: slot.id,
        date: slot.date,
        startTime: slot.startTime,
        endTime: slot.endTime,
        capacity: slot.capacity,
        reservedCount: count,
        attendedCount: slot.attendedCount || 0,
        availableSpots: slot.capacity - count,
        isAvailable: count < slot.capacity,
        dayOfWeek: new Date(slot.date).getDay(),
        dayName: this.getDayName(new Date(slot.date).getDay()),
        isIntermediateSlot: slot.isIntermediateSlot || false,
        durationMinutes: slot.durationMinutes || 60,
        resourceId: slot.resourceId ?? null,
        resource: this.mapResourceSummary(slot.resource),
      };
    });
  }

  getDayName(dayOfWeek: number): string {
    const days = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    return days[dayOfWeek];
  }

  /**
   * Obtener todos los time slots de un día específico con las reservas y alumnos para la vista de administración
   * @param companyId ID de la empresa
   * @param date Fecha para la cual obtener los time slots (YYYY-MM-DD)
   * @returns Array de time slots con información de reservas y alumnos
   */
  async getDailyReservationsForAdmin(companyId: string, date: Date, branchId?: string): Promise<any[]> {
    // Obtener año, mes y día directamente de la fecha (ya viene parseada correctamente del controller)
    // Usar getFullYear(), getMonth(), getDate() que devuelven valores en hora local
    const year = date.getFullYear();
    const month = date.getMonth(); // 0-indexed (0 = Enero, 11 = Diciembre)
    const day = date.getDate();
    
    // Crear string de fecha para comparación en PostgreSQL (formato YYYY-MM-DD)
    const dateString = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    // Buscar todos los time slots para esa fecha usando DATE() de PostgreSQL
    // Esto compara solo la parte de fecha, ignorando hora y zona horaria
    const timeSlots = await this.timeSlotRepository
      .createQueryBuilder('timeSlot')
      .leftJoinAndSelect('timeSlot.company', 'company')
      .leftJoinAndSelect('timeSlot.resource', 'resource')
      .where('company.id = :companyId', { companyId })
      .andWhere(`DATE(timeSlot.date) = DATE(:dateString)`, { dateString })
      .andWhere(branchId ? 'timeSlot.branchId = :branchId' : '1=1', { branchId })
      .orderBy('timeSlot.startTime', 'ASC')
      .addOrderBy('resource.sortOrder', 'ASC', 'NULLS LAST')
      .getMany();

    // Obtener todos los IDs de time slots
    const timeSlotIds = timeSlots.map(ts => ts.id);

    // Cargar todas las reservas para estos time slots con sus usuarios usando query builder
    // Esto asegura que las relaciones se carguen correctamente
    // Usamos leftJoin para traer todas las reservas, incluso si el usuario está eliminado
    // Luego filtraremos en JavaScript
    let reservationsWithUsers: Reservation[] = [];
    if (timeSlotIds.length > 0) {
      reservationsWithUsers = await this.reservationRepository
        .createQueryBuilder('reservation')
        .leftJoinAndSelect('reservation.user', 'user')
        .leftJoinAndSelect('reservation.timeSlot', 'timeSlot')
        .where('reservation.timeSlotId IN (:...timeSlotIds)', { timeSlotIds })
        .getMany();
    }

    // Crear un mapa de timeSlotId -> reservas para acceso rápido
    const reservationsByTimeSlot = new Map<string, Reservation[]>();
    reservationsWithUsers.forEach(reservation => {
      if (!reservationsByTimeSlot.has(reservation.timeSlotId)) {
        reservationsByTimeSlot.set(reservation.timeSlotId, []);
      }
      reservationsByTimeSlot.get(reservation.timeSlotId)!.push(reservation);
    });

    // Log útil para monitoreo en producción
    const totalReservations = reservationsWithUsers.length;
    const totalStudents = reservationsWithUsers.filter(r => r.user && r.user.deletedAt === null).length;
    this.logger.log(`[getDailyReservationsForAdmin] Company: ${companyId}, Date: ${dateString}, TimeSlots: ${timeSlots.length}, Reservations: ${totalReservations}, Students: ${totalStudents}`);

    // Obtener lista de espera para todos los TimeSlots
    const waitlistCounts = new Map<string, number>();
    if (timeSlotIds.length > 0) {
      const waitlistEntries = await this.waitlistRepository.find({
        where: {
          timeSlot: { id: In(timeSlotIds) },
          status: WaitlistStatus.PENDING
        }
      });
      waitlistEntries.forEach(entry => {
        const count = waitlistCounts.get(entry.timeSlotId) || 0;
        waitlistCounts.set(entry.timeSlotId, count + 1);
      });
    }

    // Formatear la respuesta
    return Promise.all(timeSlots.map(async (timeSlot) => {
      const reservations = reservationsByTimeSlot.get(timeSlot.id) || [];
      
      // Filtrar reservas que tienen usuario válido (no eliminado y no null)
      const validReservations = reservations.filter(reservation => {
        if (!reservation || !reservation.user) {
          return false;
        }
        // Verificar que el usuario no esté eliminado (deletedAt debe ser null o undefined)
        return reservation.user.deletedAt === null || reservation.user.deletedAt === undefined;
      });
      
      // Calcular estadísticas de asistencia
      const stats = await this.getAttendanceStats(timeSlot.id);
      const reservedCount = timeSlot.reservedCount || validReservations.length;
      
      return {
        id: timeSlot.id,
        date: timeSlot.date,
        startTime: timeSlot.startTime,
        endTime: timeSlot.endTime,
        capacity: timeSlot.capacity,
        reservedCount,
        attendedCount: timeSlot.attendedCount || 0,
        availableSpots: timeSlot.capacity - reservedCount,
        waitlistCount: waitlistCounts.get(timeSlot.id) || 0,
        durationMinutes: timeSlot.durationMinutes || 60,
        isIntermediateSlot: timeSlot.isIntermediateSlot || false,
        resourceId: timeSlot.resourceId ?? null,
        resource: this.mapResourceSummary(timeSlot.resource),
        attendanceStats: stats,
        students: validReservations.map(reservation => {
          const user = reservation.user;
          if (!user) {
            return null;
          }
          
          return {
            id: user.id,
            reservationId: reservation.id,
            name: user.name || '',
            lastName: user.lastName || '',
            fullName: `${user.name || ''} ${user.lastName || ''}`.trim() || 'Usuario sin nombre',
            email: user.email || '',
            createdAt: reservation.createdAt,
            attendanceStatus: reservation.attendanceStatus, // true = presente, false = ausente, null = sin marcar
            // Campos adicionales que podrían ser útiles
            imageProfile: user.imageProfile || null,
          };
        }).filter(student => student !== null), // Eliminar cualquier estudiante null
        // Información del entrenador (por ahora null, se puede agregar después)
        trainer: null,
        trainerName: null,
      };
    }));
  }

  /**
   * Actualizar el estado de asistencia de una reserva
   * @param reservationId ID de la reserva
   * @param attendanceStatus Estado de asistencia (true = presente, false = ausente, null = sin marcar)
   * @returns Reserva actualizada
   */
  async updateAttendance(
    reservationId: string,
    attendanceStatus: boolean | null,
    actor?: Pick<User, 'id' | 'name' | 'lastName'>,
  ): Promise<Reservation> {
    const reservation = await this.reservationRepository.findOne({
      where: { id: reservationId },
      relations: ['user', 'timeSlot'],
    });

    if (!reservation) {
      throw new BadRequestException('Reserva no encontrada');
    }

    const timeSlot = await this.timeSlotRepository.findOne({
      where: { id: reservation.timeSlotId },
      relations: ['company'],
    });

    if (!timeSlot) {
      throw new BadRequestException('Time slot no encontrado');
    }

    // Guardar el estado anterior para calcular el cambio
    const previousStatus = reservation.attendanceStatus;
    reservation.attendanceStatus = attendanceStatus;
    const updatedReservation = await this.reservationRepository.save(reservation);

    // Actualizar attendedCount del TimeSlot
    let attendedCountChange = 0;
    if (previousStatus !== true && attendanceStatus === true) {
      // Cambió a presente: incrementar
      attendedCountChange = 1;
    } else if (previousStatus === true && attendanceStatus !== true) {
      // Cambió de presente a ausente o sin marcar: decrementar
      attendedCountChange = -1;
    }

    if (attendedCountChange !== 0) {
      const newAttendedCount = Math.max(0, (timeSlot.attendedCount || 0) + attendedCountChange);
      // Validar que attendedCount nunca sea mayor que reservedCount
      const maxAttendedCount = Math.min(newAttendedCount, timeSlot.reservedCount || 0);
      timeSlot.attendedCount = maxAttendedCount;
      await this.timeSlotRepository.save(timeSlot);
      this.logger.log(`[updateAttendance] TimeSlot ${timeSlot.id} attendedCount updated: ${timeSlot.attendedCount - attendedCountChange} -> ${maxAttendedCount}`);
    }

    this.logger.log(`[updateAttendance] Reservation ${reservationId} updated: attendanceStatus=${attendanceStatus}`);

    await this.syncPlannerSessionsFromReservation(
      reservation.user.id,
      timeSlot.date,
      attendanceStatus,
      actor,
    );

    const companyId = timeSlot.company?.id;
    await this.paymentsService.syncActiveSubscriptionCredits(reservation.user.id, companyId ?? null);

    return updatedReservation;
  }

  /**
   * Refleja la asistencia del turno en las sesiones de planificación del mismo día.
   * No vuelve a escribir reservas: el calendario de turnos ya guardó el estado.
   */
  private async syncPlannerSessionsFromReservation(
    athleteId: string,
    slotDate: Date | string,
    attendanceStatus: boolean | null,
    actor?: Pick<User, 'id' | 'name' | 'lastName'>,
  ): Promise<void> {
    const dateKey = toDateOnlyKey(slotDate);
    if (!dateKey) return;

    const completion =
      attendanceStatus === true ? 'completed' : attendanceStatus === false ? 'skipped' : 'pending';

    try {
      const sessions = await this.sessionRepository
        .createQueryBuilder('session')
        .where('session.athleteId = :athleteId', { athleteId })
        .andWhere(
          '(session.scheduledDate = :dateKey OR session.scheduledDate LIKE :prefix)',
          { dateKey, prefix: `${dateKey}%` },
        )
        .getMany();

      if (sessions.length === 0) return;

      const markedAt = new Date();
      const markerName = actor ? `${actor.name ?? ''} ${actor.lastName ?? ''}`.trim() : '';
      for (const session of sessions) {
        session.athleteCompletionStatus = completion;
        session.attendanceMarkedAt = markedAt;
        session.attendanceSource = 'coach';
        if (actor?.id) session.attendanceMarkedByUserId = actor.id;
        if (markerName) session.attendanceMarkedByName = markerName;
      }
      await this.sessionRepository.save(sessions);
      this.logger.log(
        `[updateAttendance] Synced ${sessions.length} planner sessions for athlete ${athleteId} on ${dateKey} -> ${completion}`,
      );
    } catch (error) {
      this.logger.warn(
        `[updateAttendance] Failed to sync planner sessions for athlete ${athleteId} on ${dateKey}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Calcular estadísticas de asistencia para un TimeSlot
   */
  async getAttendanceStats(timeSlotId: string): Promise<{
    totalReservations: number;
    attendedCount: number;
    absentCount: number;
    notMarkedCount: number;
  }> {
    const reservations = await this.reservationRepository.find({
      where: { timeSlotId },
    });

    const stats = {
      totalReservations: reservations.length,
      attendedCount: reservations.filter(r => r.attendanceStatus === true).length,
      absentCount: reservations.filter(r => r.attendanceStatus === false).length,
      notMarkedCount: reservations.filter(r => r.attendanceStatus === null).length,
    };

    return stats;
  }

  /**
   * Procesar lista de espera para un TimeSlot cuando se libera un cupo
   */
  async processWaitlistForTimeSlot(timeSlotId: string): Promise<{ createdReservations: number; errors: string[] }> {
    const timeSlot = await this.timeSlotRepository.findOne({
      where: { id: timeSlotId },
    });

    if (!timeSlot) {
      return { createdReservations: 0, errors: ['TimeSlot no encontrado'] };
    }

    // Si el TimeSlot está lleno, no procesar lista de espera
    if (timeSlot.reservedCount >= timeSlot.capacity) {
      return { createdReservations: 0, errors: [] };
    }

    const createdReservations: number[] = [];
    const errors: string[] = [];

    // Buscar primera entrada pendiente en lista de espera para este TimeSlot (FIFO)
    const waitlistEntries = await this.waitlistRepository.find({
      where: {
        timeSlot: { id: timeSlotId },
        status: WaitlistStatus.PENDING
      },
      relations: ['user', 'timeSlot'],
      order: { createdAt: 'ASC' } // Primero en entrar, primero en salir
    });

    // Procesar hasta llenar los cupos disponibles
    const availableSpots = timeSlot.capacity - timeSlot.reservedCount;
    const entriesToProcess = waitlistEntries.slice(0, availableSpots);

    for (const waitlistEntry of entriesToProcess) {
      try {
        // Intentar crear la reserva
        const reservation = await this.createReservation(waitlistEntry.userId, timeSlotId);
        
        // Si tiene éxito, marcar waitlist como notified y eliminar
        waitlistEntry.status = WaitlistStatus.NOTIFIED;
        waitlistEntry.notifiedAt = new Date();
        await this.waitlistRepository.save(waitlistEntry);
        
        // Eliminar la entrada de lista de espera después de crear la reserva
        await this.waitlistRepository.remove(waitlistEntry);
        
        createdReservations.push(1);
        this.logger.log(`processWaitlistForTimeSlot -> reservation created from waitlist for user=${waitlistEntry.userId}, timeSlot=${timeSlotId}`);
      } catch (error) {
        const errorMsg = `Error procesando lista de espera para usuario ${waitlistEntry.userId}: ${error?.message}`;
        this.logger.error(`processWaitlistForTimeSlot -> ${errorMsg}`, error?.stack);
        errors.push(errorMsg);
        
        // Si falla, cancelar la entrada de lista de espera
        waitlistEntry.status = WaitlistStatus.CANCELLED;
        await this.waitlistRepository.save(waitlistEntry);
      }
    }

    return {
      createdReservations: createdReservations.length,
      errors
    };
  }

  private formatDateToUTC(date: any): string {
    try {
      // Si es null o undefined
      if (!date) {
        return 'Fecha no disponible';
      }
      
      // Si ya es un string en formato YYYY-MM-DD, convertirlo directamente
      if (typeof date === 'string' && date.match(/^\d{4}-\d{2}-\d{2}$/)) {
        const [year, month, day] = date.split('-');
        return `${day}/${month}/${year}`;
      }
      
      // Si es un objeto Date o string que necesita conversión
      const dateObj = typeof date === 'string' ? new Date(date) : date;
      
      // Verificar que la fecha es válida
      if (isNaN(dateObj.getTime())) {
        return 'Fecha inválida';
      }
      
      // Convertir la fecha a string en formato DD/MM/YYYY
      const year = dateObj.getFullYear();
      const month = String(dateObj.getMonth() + 1).padStart(2, '0');
      const day = String(dateObj.getDate()).padStart(2, '0');
      return `${day}/${month}/${year}`;
    } catch (error) {
      return 'Error en fecha';
    }
  }

  async getTimeSlotGenerations(companyId: string, page: number = 1, limit: number = 10): Promise<any> {
    const skip = (page - 1) * limit;
    
    // Obtener el total de registros
    const total = await this.timeSlotGenerationRepository.count({
      where: { company: { id: companyId } },
    });

    // Obtener los registros paginados
    const generations = await this.timeSlotGenerationRepository.find({
      where: { company: { id: companyId } },
      order: { createdAt: 'DESC' },
      skip,
      take: limit,
    });

    // Obtener todas las excepciones para el rango de fechas
    const allExceptions = await this.scheduleExceptionRepository.find({
      where: { company: { id: companyId } },
      order: { exceptionDate: 'ASC' },
    });

    const data = generations.map(generation => {
      // Filtrar excepciones que están dentro del rango de esta generación
      const exceptionsInRange = allExceptions.filter(exception => {
        const exceptionDate = new Date(exception.exceptionDate);
        const startDate = new Date(generation.startDate);
        const endDate = new Date(generation.endDate);
        return exceptionDate >= startDate && exceptionDate <= endDate;
      });

      // Calcular estadísticas de excepciones
      const totalExceptions = exceptionsInRange.length;
      const closedDays = exceptionsInRange.filter(ex => ex.isClosed).length;
      const reducedHoursDays = exceptionsInRange.filter(ex => !ex.isClosed && (ex.startTime || ex.endTime)).length;
      const capacityChanges = exceptionsInRange.filter(ex => ex.capacity > 0).length;

      return {
        id: generation.id,
        startDate: generation.startDate,
        endDate: generation.endDate,
        totalDays: generation.totalDays,
        totalTimeSlots: generation.totalTimeSlots,
        daysWithConfig: generation.daysWithConfig,
        daysWithoutConfig: generation.daysWithoutConfig,
        createdAt: generation.createdAt,
        // Información adicional calculada
        dateRange: `${this.formatDateToUTC(generation.startDate)} - ${this.formatDateToUTC(generation.endDate)}`,
        averageSlotsPerDay: generation.totalDays > 0 ? Math.round(generation.totalTimeSlots / generation.totalDays) : 0,
        successRate: generation.totalDays > 0 ? Math.round((generation.daysWithConfig / generation.totalDays) * 100) : 0,
        // Información de excepciones
        exceptions: {
          total: totalExceptions,
          closedDays,
          reducedHoursDays,
          capacityChanges,
          details: exceptionsInRange.map(exception => ({
            id: exception.id,
            date: this.formatDateToUTC(exception.exceptionDate),
            reason: exception.reason,
            isClosed: exception.isClosed,
            startTime: exception.startTime,
            endTime: exception.endTime,
            capacity: exception.capacity,
            isActive: exception.isActive,
          })),
        },
      };
    });

    const totalPages = Math.ceil(total / limit);
    const hasNextPage = page < totalPages;
    const hasPreviousPage = page > 1;

    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage,
        hasPreviousPage,
        nextPage: hasNextPage ? page + 1 : null,
        previousPage: hasPreviousPage ? page - 1 : null,
      },
    };
  }

  async getTimeSlotGenerationsDetailed(companyId: string, page: number = 1, limit: number = 10): Promise<any> {
    const skip = (page - 1) * limit;
    
    // Obtener el total de registros
    const total = await this.timeSlotGenerationRepository.count({
      where: { company: { id: companyId } },
    });

    // Obtener los registros paginados
    const generations = await this.timeSlotGenerationRepository.find({
      where: { company: { id: companyId } },
      order: { createdAt: 'DESC' },
      skip,
      take: limit,
    });

    // Obtener todas las excepciones
    const allExceptions = await this.scheduleExceptionRepository.find({
      where: { company: { id: companyId } },
      order: { exceptionDate: 'ASC' },
    });

    // Obtener estadísticas de turnos actuales
    const currentTimeSlots = await this.timeSlotRepository.find({
      where: { company: { id: companyId } },
      relations: ['reservations'],
    });

    const data = generations.map(generation => {
      // Filtrar excepciones que están dentro del rango de esta generación
      const exceptionsInRange = allExceptions.filter(exception => {
        const exceptionDate = new Date(exception.exceptionDate);
        const startDate = new Date(generation.startDate);
        const endDate = new Date(generation.endDate);
        return exceptionDate >= startDate && exceptionDate <= endDate;
      });

      // Filtrar turnos que están dentro del rango de esta generación
      const timeSlotsInRange = currentTimeSlots.filter(slot => {
        const slotDate = new Date(slot.date);
        const startDate = new Date(generation.startDate);
        const endDate = new Date(generation.endDate);
        return slotDate >= startDate && slotDate <= endDate;
      });

      // Calcular estadísticas detalladas
      const totalExceptions = exceptionsInRange.length;
      const closedDays = exceptionsInRange.filter(ex => ex.isClosed).length;
      const reducedHoursDays = exceptionsInRange.filter(ex => !ex.isClosed && (ex.startTime || ex.endTime)).length;
      const capacityChanges = exceptionsInRange.filter(ex => ex.capacity > 0).length;

      const totalCurrentSlots = timeSlotsInRange.length;
      const totalReservations = timeSlotsInRange.reduce((sum, slot) => sum + (slot.reservations?.length || 0), 0);
      const availableSlots = timeSlotsInRange.reduce((sum, slot) => sum + (slot.capacity - (slot.reservations?.length || 0)), 0);

      return {
        id: generation.id,
        startDate: generation.startDate,
        endDate: generation.endDate,
        totalDays: generation.totalDays,
        totalTimeSlots: generation.totalTimeSlots,
        daysWithConfig: generation.daysWithConfig,
        daysWithoutConfig: generation.daysWithoutConfig,
        createdAt: generation.createdAt,
        // Información adicional calculada
        dateRange: `${this.formatDateToUTC(generation.startDate)} - ${this.formatDateToUTC(generation.endDate)}`,
        averageSlotsPerDay: generation.totalDays > 0 ? Math.round(generation.totalTimeSlots / generation.totalDays) : 0,
        successRate: generation.totalDays > 0 ? Math.round((generation.daysWithConfig / generation.totalDays) * 100) : 0,
        // Estadísticas actuales
        currentStats: {
          totalSlots: totalCurrentSlots,
          totalReservations,
          availableSlots,
          occupancyRate: totalCurrentSlots > 0 ? Math.round((totalReservations / (totalCurrentSlots * 10)) * 100) : 0, // Asumiendo capacidad promedio de 10
        },
        // Información de excepciones
        exceptions: {
          total: totalExceptions,
          closedDays,
          reducedHoursDays,
          capacityChanges,
          details: exceptionsInRange.map(exception => ({
            id: exception.id,
            date: this.formatDateToUTC(exception.exceptionDate),
            reason: exception.reason,
            isClosed: exception.isClosed,
            startTime: exception.startTime,
            endTime: exception.endTime,
            capacity: exception.capacity,
            isActive: exception.isActive,
          })),
        },
      };
    });

    const totalPages = Math.ceil(total / limit);
    const hasNextPage = page < totalPages;
    const hasPreviousPage = page > 1;

    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage,
        hasPreviousPage,
        nextPage: hasNextPage ? page + 1 : null,
        previousPage: hasPreviousPage ? page - 1 : null,
      },
    };
  }

  async deleteTimeSlotGeneration(generationId: string, companyId: string): Promise<any> {
    // Verificar que la generación existe y pertenece a la compañía
    const generation = await this.timeSlotGenerationRepository.findOne({
      where: { id: generationId, company: { id: companyId } },
    });

    if (!generation) {
      throw new BadRequestException('Generación no encontrada o no pertenece a esta compañía');
    }

    // Eliminar todos los turnos generados en ese rango de fechas
    const deletedTimeSlots = await this.timeSlotRepository.delete({
      company: { id: companyId },
      date: Between(generation.startDate, generation.endDate),
    });

    // Eliminar el registro de generación
    await this.timeSlotGenerationRepository.remove(generation);

    return {
      message: 'Lote de turnos eliminado correctamente',
      deletedGeneration: {
        id: generation.id,
        dateRange: `${this.formatDateToUTC(generation.startDate)} - ${this.formatDateToUTC(generation.endDate)}`,
        totalTimeSlots: generation.totalTimeSlots,
      },
      deletedTimeSlots: deletedTimeSlots.affected || 0,
    };
  }

  async getUserReservations(
    userId: string,
    companyId?: string,
    options?: { includePeriodPending?: boolean },
  ): Promise<any[]> {
    const reservations = await this.reservationRepository.find({
      where: { user: { id: userId } },
      relations: ['user', 'timeSlot', 'timeSlot.company'],
    });

    const now = new Date();
    const creditLookup = companyId
      ? await this.buildPeriodCreditLookup(userId, companyId, reservations)
      : null;

    let periodStart: string | null = null;
    let periodEnd: string | null = null;
    if (options?.includePeriodPending && companyId) {
      const subscription = await this.getActiveSubscriptionForUser(userId, companyId);
      periodStart = toDateOnlyKey(subscription?.periodStartDate);
      periodEnd = toDateOnlyKey(subscription?.periodEndDate);
    }

    const upcoming = reservations
      .filter(reservation => {
        if (!reservation.timeSlot || !reservation.timeSlot.date) {
          return false;
        }
        if (companyId && reservation.timeSlot.company?.id !== companyId) {
          return false;
        }
        const endDateTime = slotInstantInArgentina(
          reservation.timeSlot.date,
          reservation.timeSlot.endTime || reservation.timeSlot.startTime,
        );
        const isUpcoming = endDateTime ? endDateTime >= now : false;
        if (isUpcoming) return true;

        // Staff: incluir reservas del período vigente sin asistencia aunque el turno ya pasó.
        if (
          options?.includePeriodPending
          && periodStart
          && periodEnd
          && reservation.attendanceStatus == null
        ) {
          const key = toDateOnlyKey(reservation.timeSlot.date);
          return !!key && key >= periodStart && key <= periodEnd;
        }
        return false;
      })
      .sort((a, b) => {
        const dateA = slotInstantInArgentina(a.timeSlot.date, a.timeSlot.startTime);
        const dateB = slotInstantInArgentina(b.timeSlot.date, b.timeSlot.startTime);
        return (dateA?.getTime() ?? 0) - (dateB?.getTime() ?? 0);
      });

    return upcoming.map(reservation => {
      const timeSlotDate = slotInstantInArgentina(
        reservation.timeSlot.date,
        reservation.timeSlot.startTime,
      ) ?? new Date(reservation.timeSlot.date);
      const canChange = isAtLeastHoursBeforeSlot(
        reservation.timeSlot.date,
        reservation.timeSlot.startTime,
        ATHLETE_RESERVATION_CHANGE_HOURS,
        now,
      );
      const hasStarted = timeSlotDate.getTime() <= now.getTime();
      const changeDeadline = new Date(
        timeSlotDate.getTime() - ATHLETE_RESERVATION_CHANGE_HOURS * 60 * 60 * 1000,
      );

      const capacity = reservation.timeSlot.capacity ?? 0;
      const reservedCount = reservation.timeSlot.reservedCount ?? 0;

      const item: Record<string, unknown> = {
        id: reservation.id,
        userId: reservation.user.id,
        timeSlotId: reservation.timeSlot.id,
        date: reservation.timeSlot.date,
        startTime: reservation.timeSlot.startTime,
        endTime: reservation.timeSlot.endTime,
        companyName: reservation.timeSlot.company?.name ?? null,
        company: reservation.timeSlot.company ? { name: reservation.timeSlot.company.name } : null,
        capacity,
        currentReservations: reservedCount,
        canCancel: canChange,
        canModify: canChange,
        hasStarted,
        changeDeadlineTime: subtractHoursFromClock(
          reservation.timeSlot.startTime,
          ATHLETE_RESERVATION_CHANGE_HOURS,
        ),
        cancelDeadline: changeDeadline,
        createdAt: reservation.createdAt,
        timeSlot: {
          capacity,
          reservedCount,
          currentReservations: reservedCount,
          company: reservation.timeSlot.company ? { name: reservation.timeSlot.company.name } : null,
        },
      };
      if (companyId) {
        item.companyId = reservation.timeSlot.company?.id ?? companyId;
        item.creditIndex = creditLookup?.byReservationId.get(reservation.id) ?? null;
        item.creditTotal = creditLookup?.creditTotal ?? null;
      }
      return item;
    });
  }

  /** Posición de cada reserva del período (pasadas y próximas), ordenadas por fecha, sobre el cupo del plan. */
  private async buildPeriodCreditLookup(
    userId: string,
    companyId: string,
    reservations: Reservation[],
  ): Promise<{ byReservationId: Map<string, number>; creditTotal: number | null }> {
    const subscription = await this.getActiveSubscriptionForUser(userId, companyId);
    const creditTotal = subscription?.paymentPlan?.maxClassesPerPeriod ?? null;
    const periodStart = toDateOnlyKey(subscription?.periodStartDate);
    const periodEnd = toDateOnlyKey(subscription?.periodEndDate);
    const byReservationId = new Map<string, number>();
    if (!periodStart || !periodEnd) {
      return { byReservationId, creditTotal };
    }

    const inPeriod = reservations
      .filter((reservation) => {
        if (!reservation.timeSlot?.date || reservation.timeSlot.company?.id !== companyId) return false;
        const key = toDateOnlyKey(reservation.timeSlot.date);
        return !!key && key >= periodStart && key <= periodEnd;
      })
      .sort((a, b) => {
        const dateA = slotInstantInArgentina(a.timeSlot.date, a.timeSlot.startTime);
        const dateB = slotInstantInArgentina(b.timeSlot.date, b.timeSlot.startTime);
        return (dateA?.getTime() ?? 0) - (dateB?.getTime() ?? 0);
      });

    inPeriod.forEach((reservation, index) => {
      byReservationId.set(reservation.id, index + 1);
    });

    return { byReservationId, creditTotal };
  }

  // Métodos para gestión de excepciones de horarios
  async createScheduleException(
    companyId: string,
    createScheduleExceptionDto: any,
  ): Promise<any> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    
    if (!company) {
      throw new BadRequestException('Company not found');
    }

    // Crear la excepción
    const result = await this.scheduleExceptionRepository.insert({
      ...createScheduleExceptionDto,
      branchId: createScheduleExceptionDto.branchId ?? null,
      company: { id: companyId },
    });

    const exception = await this.scheduleExceptionRepository.findOne({ where: { id: result.identifiers[0].id } });

    // Aplicar la excepción a los turnos existentes
    const applicationResult = await this.applyExceptionToExistingTimeSlots(companyId, exception);

    return {
      exception,
      applicationResult,
      message: 'Excepción creada correctamente',
    };
  }

  async applyExceptionToExistingTimeSlots(companyId: string, exception: ScheduleException): Promise<any> {
    console.log(`Aplicando excepción ${exception.id} a turnos existentes para ${exception.exceptionDate}`);

    // Buscar turnos sin reservas primero (más rápido para eliminar)
    const timeSlotsToDelete = await this.timeSlotRepository.find({
      where: {
        company: { id: companyId },
        date: exception.exceptionDate,
        ...(exception.branchId ? { branchId: exception.branchId } : {}),
      },
      relations: ['reservations'],
    });

    console.log(`Encontrados ${timeSlotsToDelete.length} turnos para la fecha ${exception.exceptionDate}`);

    if (timeSlotsToDelete.length === 0) {
      console.log('No hay turnos existentes para aplicar la excepción');
      return { 
        message: 'No hay turnos existentes para esta fecha',
        updatedSlots: 0,
        deletedSlots: 0,
        totalProcessed: 0,
        note: 'La excepción se guardó pero no se aplicó a ningún turno'
      };
    }

    let updatedSlots = 0;
    let deletedSlots = 0;
    let skippedSlots = 0;

    // Procesar en lotes para mejor rendimiento
    const batchSize = 10;
    const batches = [];
    
    for (let i = 0; i < timeSlotsToDelete.length; i += batchSize) {
      batches.push(timeSlotsToDelete.slice(i, i + batchSize));
    }

    for (const batch of batches) {
      const operations = [];

      for (const timeSlot of batch) {
        // Si el día está completamente cerrado
        if (exception.isClosed) {
          // Verificar si hay reservas
          if (timeSlot.reservations && timeSlot.reservations.length > 0) {
            console.log(`⚠️ No se puede cerrar el turno ${timeSlot.id} porque tiene ${timeSlot.reservations.length} reservas`);
            skippedSlots++;
            continue;
          }
          
          // Agregar a operaciones de eliminación
          operations.push(this.timeSlotRepository.remove(timeSlot));
          deletedSlots++;
        } else {
          // Modificar el turno según la excepción
          if (exception.startTime && exception.endTime) {
            const slotStart = timeSlot.startTime;
            const slotEnd = timeSlot.endTime;
            const exceptionStart = exception.startTime;
            const exceptionEnd = exception.endTime;

            // Si el turno está completamente fuera del horario de la excepción
            if (slotEnd <= exceptionStart || slotStart >= exceptionEnd) {
              // Verificar si hay reservas
              if (timeSlot.reservations && timeSlot.reservations.length > 0) {
                console.log(`⚠️ No se puede eliminar el turno ${timeSlot.id} porque tiene reservas`);
                skippedSlots++;
                continue;
              }
              
              // Agregar a operaciones de eliminación
              operations.push(this.timeSlotRepository.remove(timeSlot));
              deletedSlots++;
            } else {
              // Ajustar el turno al horario de la excepción
              const newStartTime = slotStart < exceptionStart ? exceptionStart : slotStart;
              const newEndTime = slotEnd > exceptionEnd ? exceptionEnd : slotEnd;
              
              // Verificar que el turno tenga duración válida
              if (newStartTime < newEndTime) {
                timeSlot.startTime = newStartTime;
                timeSlot.endTime = newEndTime;
                timeSlot.capacity = exception.capacity || timeSlot.capacity;
                
                // Agregar a operaciones de actualización
                operations.push(this.timeSlotRepository.save(timeSlot));
                updatedSlots++;
              } else {
                // Turno sin duración válida, eliminarlo si no tiene reservas
                if (!timeSlot.reservations || timeSlot.reservations.length === 0) {
                  operations.push(this.timeSlotRepository.remove(timeSlot));
                  deletedSlots++;
                } else {
                  skippedSlots++;
                }
              }
            }
          } else {
            // Solo cambiar la capacidad
            timeSlot.capacity = exception.capacity || timeSlot.capacity;
            operations.push(this.timeSlotRepository.save(timeSlot));
            updatedSlots++;
          }
        }
      }

      // Ejecutar operaciones en lote
      if (operations.length > 0) {
        await Promise.all(operations);
        console.log(`✅ Procesado lote: ${operations.length} operaciones`);
      }
    }

    console.log(`✅ Excepción aplicada: ${updatedSlots} turnos actualizados, ${deletedSlots} turnos eliminados, ${skippedSlots} turnos omitidos`);

    return {
      message: 'Excepción aplicada correctamente',
      updatedSlots,
      deletedSlots,
      skippedSlots,
      totalProcessed: timeSlotsToDelete.length,
    };
  }

  async getScheduleExceptions(companyId: string, branchId?: string): Promise<ScheduleException[]> {
    return this.scheduleExceptionRepository.find({
      where: {
        company: { id: companyId },
        ...(branchId ? { branchId } : {}),
      },
      order: { exceptionDate: 'ASC' },
    });
  }

  async getScheduleExceptionById(exceptionId: string): Promise<ScheduleException | null> {
    return this.scheduleExceptionRepository.findOne({
      where: { id: exceptionId },
      relations: ['company']
    });
  }

  async updateScheduleException(
    id: string,
    updateScheduleExceptionDto: any,
  ): Promise<ScheduleException> {
    const scheduleException = await this.scheduleExceptionRepository.findOne({ where: { id } });
    
    if (!scheduleException) {
      throw new BadRequestException('Schedule exception not found');
    }

    // Guardar la fecha original para aplicar la excepción
    const originalDate = scheduleException.exceptionDate;

    Object.assign(scheduleException, updateScheduleExceptionDto);
    const updatedException = await this.scheduleExceptionRepository.save(scheduleException);

    // Si la fecha cambió, aplicar la excepción a la nueva fecha
    if (originalDate !== updatedException.exceptionDate) {
      await this.applyExceptionToExistingTimeSlots(scheduleException.company.id, updatedException);
    }

    return updatedException;
  }

  async deleteScheduleException(id: string): Promise<void> {
    const scheduleException = await this.scheduleExceptionRepository.findOne({ 
      where: { id },
      relations: ['company'] // Cargar la relación company
    });
    
    if (!scheduleException) {
      throw new BadRequestException('Schedule exception not found');
    }

    // Restaurar los turnos originales antes de eliminar la excepción
    await this.restoreTimeSlotsFromException(scheduleException);

    await this.scheduleExceptionRepository.remove(scheduleException);
  }

  async restoreTimeSlotsFromException(exception: ScheduleException): Promise<any> {
    console.log(`Restaurando turnos para la fecha ${exception.exceptionDate} después de eliminar excepción`);

    // Regenerar turnos para esa fecha específica usando la configuración base
    const companyId = exception.company.id;
    const scheduleConfigs = await this.getScheduleConfigs(companyId);
    const company = await this.companyRepository.findOne({ where: { id: companyId } });

    if (!company || scheduleConfigs.length === 0) {
      console.log('No se pueden restaurar turnos: configuración no encontrada');
      return { message: 'No se pueden restaurar turnos' };
    }

    // Eliminar turnos existentes para esa fecha
    await this.timeSlotRepository.delete({
      company: { id: companyId },
      date: exception.exceptionDate,
    });

    // Regenerar turnos usando la configuración base
    const dayOfWeek = new Date(exception.exceptionDate).getDay();
    const configForDay = scheduleConfigs.find(config => 
      config.dayOfWeek === dayOfWeek && config.isActive
    );

    if (configForDay) {
      const timeSlots: TimeSlot[] = [];
      let currentTime = new Date(`${exception.exceptionDate}T${configForDay.startTime}`);
      const endTimeDate = new Date(`${exception.exceptionDate}T${configForDay.endTime}`);

      while (currentTime < endTimeDate) {
        const slot = this.timeSlotRepository.create({
          date: new Date(exception.exceptionDate),
          startTime: currentTime.toISOString().split('T')[1].slice(0, 5),
          endTime: new Date(currentTime.getTime() + 60 * 60 * 1000).toISOString().split('T')[1].slice(0, 5),
          capacity: configForDay.capacity,
          company: company,
        });

        timeSlots.push(slot);
        currentTime = new Date(currentTime.getTime() + 60 * 60 * 1000);
      }

      await this.timeSlotRepository.save(timeSlots);
      console.log(`✅ Restaurados ${timeSlots.length} turnos para ${exception.exceptionDate}`);
      
      return {
        message: 'Turnos restaurados correctamente',
        restoredSlots: timeSlots.length,
      };
    }

    return { message: 'No hay configuración para restaurar turnos' };
  }

  // Método mejorado para generar turnos considerando excepciones
  async generateTimeSlotsWithExceptions(
    companyId: string,
    startDate: Date,
    endDate: Date,
    branchId?: string,
  ): Promise<TimeSlot[]> {
    const scheduleConfigs = await this.getScheduleConfigs(companyId, branchId);
    const scheduleExceptions = await this.getScheduleExceptions(companyId, branchId);
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    
    if (!company) {
      throw new BadRequestException('Company not found');
    }

    const timeSlots: TimeSlot[] = [];
    let currentDate = new Date(startDate);

    while (currentDate <= endDate) {
      const dayOfWeek = currentDate.getDay();
      const dateString = currentDate.toISOString().split('T')[0];
      
      // Verificar si hay una excepción para esta fecha
      const exception = scheduleExceptions.find(ex => 
        ex.exceptionDate.toISOString().split('T')[0] === dateString && ex.isActive
      );

      if (exception) {
        // Aplicar excepción
        if (!exception.isClosed && exception.startTime && exception.endTime) {
          // Horario reducido
          let currentTime = new Date(`${dateString}T${exception.startTime}`);
          const endTimeDate = new Date(`${dateString}T${exception.endTime}`);

          while (currentTime < endTimeDate) {
            const slot = this.timeSlotRepository.create({
              date: new Date(currentDate),
              startTime: currentTime.toISOString().split('T')[1].slice(0, 5),
              endTime: new Date(currentTime.getTime() + 60 * 60 * 1000).toISOString().split('T')[1].slice(0, 5),
              capacity: exception.capacity || 5, // Capacidad reducida
              branchId: exception.branchId ?? branchId ?? null,
              company: company,
            });

            timeSlots.push(slot);
            currentTime = new Date(currentTime.getTime() + 60 * 60 * 1000);
          }
        }
        // Si isClosed es true, no se generan turnos para ese día
      } else {
        // Horario normal
        const configForDay = scheduleConfigs.find(config => 
          config.dayOfWeek === dayOfWeek && config.isActive
        );

        if (configForDay) {
          let currentTime = new Date(`${dateString}T${configForDay.startTime}`);
          const endTimeDate = new Date(`${dateString}T${configForDay.endTime}`);

          while (currentTime < endTimeDate) {
            const slot = this.timeSlotRepository.create({
              date: new Date(currentDate),
              startTime: currentTime.toISOString().split('T')[1].slice(0, 5),
              endTime: new Date(currentTime.getTime() + 60 * 60 * 1000).toISOString().split('T')[1].slice(0, 5),
              capacity: configForDay.capacity,
              branchId: configForDay.branchId ?? branchId ?? null,
              company: company,
            });

            timeSlots.push(slot);
            currentTime = new Date(currentTime.getTime() + 60 * 60 * 1000);
          }
        }
      }
      currentDate.setDate(currentDate.getDate() + 1);
    }

    return await this.timeSlotRepository.save(timeSlots);
  }

  /**
   * Crear una reserva recurrente
   */
  async createRecurringReservation(
    userId: string,
    createRecurringDto: CreateRecurringReservationDto
  ): Promise<{ recurringReservation: AthleteSchedule; generationSummary: RecurringGenerationSummary }> {
    this.logger.debug(`createRecurringReservation -> userId=${userId}, days=${createRecurringDto.daysOfWeek?.join(',')}, startTime=${createRecurringDto.startTime}`);
    const { daysOfWeek, startTime, endTime, companyId, frequency, startDate, endType, endDate, maxOccurrences, notes, resourceId } = createRecurringDto;

    const normalizedStartTime = this.normalizeTimeString(startTime);
    const normalizedEndTime = this.normalizeTimeString(endTime);

    // Obtener companyId del usuario si no se proporciona
    let finalCompanyId = companyId;
    let activeSubscription: UserPaymentSubscription | null = null;
    const isAdminCreating = !!companyId; // Si companyId está presente, es un admin creando para otro usuario
    
    if (!finalCompanyId) {
      // Obtener la suscripción activa del usuario para obtener el companyId
      activeSubscription = await this.getActiveSubscriptionForUser(userId);
      if (activeSubscription) {
        finalCompanyId = activeSubscription.company.id;
      } else {
        // Sin suscripción: intentar obtener el centro desde la invitación aprobada (alumno vinculado al centro)
        const approvedInvitations = await this.athleteInvitationRepository.find({
          where: { user: { id: userId }, status: InvitationStatus.APPROVED },
          relations: ['company'],
        });
        if (approvedInvitations.length === 1) {
          finalCompanyId = approvedInvitations[0].company.id;
          this.logger.debug(`createRecurringReservation -> companyId from invitation: ${finalCompanyId}`);
        } else if (approvedInvitations.length > 1) {
          throw new BadRequestException('Tienes más de un centro vinculado. Indica el companyId del centro donde quieres el horario.');
        } else {
          throw new BadRequestException('No estás vinculado a ningún centro. Necesitas ser aprobado en un centro o indicar el companyId.');
        }
      }
    } else {
      // Si companyId está presente, intentar obtener la suscripción pero no es obligatoria
      // (puede que el admin esté creando reservas para un usuario que aún no tiene suscripción activa)
      activeSubscription = await this.getActiveSubscriptionForUser(userId);
    }

    // Verificar que la empresa existe
    const company = await this.companyRepository.findOne({
      where: { id: finalCompanyId }
    });

    if (!company) {
      throw new BadRequestException('La empresa no existe');
    }

    if (resourceId) {
      const resource = await this.scheduleResourceRepository.findOne({
        where: { id: resourceId, companyId: finalCompanyId, isActive: true },
      });
      if (!resource) {
        throw new BadRequestException('El recurso no existe o no pertenece al centro');
      }
      if (resource.divisionId) {
        const athleteDivisionId = await this.getAthleteDivisionIdForCompany(userId, finalCompanyId);
        if (athleteDivisionId !== resource.divisionId) {
          throw new BadRequestException('Este recurso no corresponde a tu grupo o división');
        }
      }
    }

    // Valores por defecto - mapear desde DTO a entidad
    const finalFrequency = (frequency ? frequency as unknown as ScheduleFrequency : ScheduleFrequency.WEEKLY);
    const finalEndType = (endType ? endType as unknown as ScheduleEndType : ScheduleEndType.NEVER);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const finalStartDate = startDate ? new Date(startDate) : today;

    // Validar fechas
    if (finalStartDate < today) {
      throw new BadRequestException('La fecha de inicio no puede ser anterior a hoy');
    }

    if (finalEndType === ScheduleEndType.DATE && endDate) {
      const endDateObj = new Date(endDate);
      if (endDateObj <= finalStartDate) {
        throw new BadRequestException('La fecha de fin debe ser posterior a la fecha de inicio');
      }
    }

    // Capacidad por defecto: 1 (reserva individual)
    const capacity = 1;

    // Crear la reserva recurrente
    const athleteSchedule = this.athleteScheduleRepository.create({
      frequency: finalFrequency,
      daysOfWeek: daysOfWeek.join(','),
      startTime: normalizedStartTime,
      endTime: normalizedEndTime,
      capacity,
      startDate: finalStartDate,
      endType: finalEndType,
      endDate: finalEndType === ScheduleEndType.DATE && endDate ? new Date(endDate) : null,
      maxOccurrences: finalEndType === ScheduleEndType.COUNT ? maxOccurrences : null,
      currentOccurrences: 0,
      status: ScheduleStatus.ACTIVE,
      notes,
      resourceId: resourceId ?? null,
      branchId: resourceId
        ? (await this.scheduleResourceRepository.findOne({ where: { id: resourceId } }))?.branchId ?? null
        : null,
      user: { id: userId } as any,
      company: { id: finalCompanyId } as any,
    });

    const savedAthleteSchedule = await this.athleteScheduleRepository.save(athleteSchedule);

    const generationSummary = await this.generateRecurringReservations(savedAthleteSchedule.id);

    return {
      recurringReservation: savedAthleteSchedule,
      generationSummary,
    };
  }

  /**
   * Generar reservas para una reserva recurrente
   * @param customStartDate Fecha de inicio personalizada (opcional, para pagos)
   * @param customEndDate Fecha de fin personalizada (opcional, para pagos)
   * @param paymentId ID del pago que generó estas reservas (opcional)
   * @param periodEndDate Fecha de vencimiento del período (opcional)
   */
  async generateRecurringReservations(
    recurringReservationId: string,
    customStartDate?: Date,
    customEndDate?: Date,
    paymentId?: string,
    periodEndDate?: Date
  ): Promise<RecurringGenerationSummary> {
    this.logger.debug(`generateRecurringReservations -> recurringReservationId=${recurringReservationId}`);
    const athleteSchedule = await this.athleteScheduleRepository.findOne({
      where: { id: recurringReservationId },
      relations: ['user', 'company']
    });

    if (!athleteSchedule || athleteSchedule.status !== ScheduleStatus.ACTIVE) {
      this.logger.warn(`generateRecurringReservations -> reservation inactive or not found id=${recurringReservationId}`);
      return {
        createdReservations: 0,
        skippedPastDates: [],
        noCapacityDates: [],
        cannotBookDates: [],
        duplicateDates: [],
        missingTimeSlotDates: [],
        availableClassesCreated: 0,
      };
    }

    // Manejar daysOfWeek como string o array (TypeORM simple-array puede devolver ambos)
    let daysOfWeek: number[];
    if (typeof athleteSchedule.daysOfWeek === 'string') {
      daysOfWeek = athleteSchedule.daysOfWeek.split(',').map(Number);
    } else if (Array.isArray(athleteSchedule.daysOfWeek)) {
      daysOfWeek = (athleteSchedule.daysOfWeek as any[]).map(Number);
    } else {
      daysOfWeek = [];
    }
    const startDate = new Date(athleteSchedule.startDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Ajustar el rango de generación según la suscripción y la reserva recurrente
    const activeSubscription = await this.getActiveSubscriptionForUser(athleteSchedule.user.id);
    if (!activeSubscription) {
      // Sin suscripción activa: se permite crear el horario fijo pero no se generan reservas.
      // Las reservas se generarán cuando se active la suscripción (pago) vía generateReservationsFromRecurringOnPayment.
      this.logger.log(`generateRecurringReservations -> no active subscription for user=${athleteSchedule.user.id}, skipping reservation generation`);
      return {
        createdReservations: 0,
        skippedPastDates: [],
        noCapacityDates: [],
        cannotBookDates: [],
        duplicateDates: [],
        missingTimeSlotDates: [],
        availableClassesCreated: 0,
      };
    }

    // Ajustar el rango de generación según la suscripción y la reserva recurrente
    // Si se pasan fechas personalizadas (desde pago), usarlas; sino usar las de la suscripción
    let periodStart: Date;
    let periodEnd: Date;
    
    if (customStartDate && customEndDate) {
      // Usar fechas del período de pago (fecha de pago a fecha de pago + 31 días)
      periodStart = new Date(customStartDate);
      periodStart.setHours(0, 0, 0, 0);
      periodEnd = new Date(customEndDate);
      periodEnd.setHours(23, 59, 59, 999);
      this.logger.log(`generateRecurringReservations -> using custom dates: start=${periodStart.toISOString()}, end=${periodEnd.toISOString()}`);
    } else {
      // Usar fechas del período de la suscripción
      periodStart = new Date(activeSubscription.periodStartDate);
      periodStart.setHours(0, 0, 0, 0);
      periodEnd = new Date(activeSubscription.periodEndDate);
      periodEnd.setHours(23, 59, 59, 999);
    }

    // endGenerationDate debe incluir el último día del período (periodEnd ya tiene 23:59:59.999)
    let endGenerationDate = new Date(periodEnd);
    if (athleteSchedule.endDate) {
      const recurrenceEnd = new Date(athleteSchedule.endDate);
      recurrenceEnd.setHours(23, 59, 59, 999);
      if (recurrenceEnd.getTime() < endGenerationDate.getTime()) {
        endGenerationDate = recurrenceEnd;
      }
    }
    
    this.logger.log(`generateRecurringReservations -> periodStart=${periodStart.toISOString()}, periodEnd=${periodEnd.toISOString()}, endGenerationDate=${endGenerationDate.toISOString()}`);

    let remainingOccurrences = athleteSchedule.maxOccurrences
      ? Math.max(athleteSchedule.maxOccurrences - (athleteSchedule.currentOccurrences || 0), 0)
      : Number.MAX_SAFE_INTEGER;

    if (remainingOccurrences <= 0) {
      return {
        createdReservations: 0,
        skippedPastDates: [],
        noCapacityDates: [],
        cannotBookDates: [],
        duplicateDates: [],
        missingTimeSlotDates: [],
        availableClassesCreated: 0,
      };
    }

    // Si se están usando fechas personalizadas (desde pago), usar periodStart directamente
    // Si no, usar la lógica normal que respeta lastGeneratedDate
    let effectiveStartDate: Date;
    if (customStartDate && customEndDate) {
      // Para pagos, siempre empezar desde la fecha de pago (periodStart)
      effectiveStartDate = periodStart;
      this.logger.log(`generateRecurringReservations -> using payment start date: ${effectiveStartDate.toISOString()}`);
    } else {
      // Para generación normal, respetar lastGeneratedDate si existe
      effectiveStartDate = startDate;
      if (athleteSchedule.lastGeneratedDate) {
        const lastGenerated = new Date(athleteSchedule.lastGeneratedDate);
        lastGenerated.setDate(lastGenerated.getDate() + 1);
        lastGenerated.setHours(0, 0, 0, 0);
        effectiveStartDate = lastGenerated;
      }
    }

    const effectiveStartTimestamp = Math.max(today.getTime(), effectiveStartDate.getTime(), periodStart.getTime());
    let currentDate = new Date(effectiveStartTimestamp);
    currentDate.setHours(0, 0, 0, 0);

    if (currentDate.getTime() > endGenerationDate.getTime()) {
      return {
        createdReservations: 0,
        skippedPastDates: [],
        noCapacityDates: [],
        cannotBookDates: [],
        duplicateDates: [],
        missingTimeSlotDates: [],
        availableClassesCreated: 0,
      };
    }

    let remainingClassesPeriod = activeSubscription.classesRemainingThisPeriod ?? 0;
    if (remainingClassesPeriod <= 0) {
      const maxClassesPerPeriod = activeSubscription.paymentPlan?.maxClassesPerPeriod ?? 0;
      const classesUsedThisPeriod = activeSubscription.classesUsedThisPeriod ?? 0;
      if (maxClassesPerPeriod > 0 && classesUsedThisPeriod < maxClassesPerPeriod) {
        remainingClassesPeriod = maxClassesPerPeriod - classesUsedThisPeriod;
      }
    }

    if (remainingClassesPeriod <= 0) {
      this.logger.warn(`generateRecurringReservations -> no remaining classes subscription=${activeSubscription.id}`);
      return {
        createdReservations: 0,
        skippedPastDates: [],
        noCapacityDates: [],
        cannotBookDates: [],
        duplicateDates: [],
        missingTimeSlotDates: [],
        availableClassesCreated: 0,
      };
    }

    let generatedCount = 0;
    let availableClassesCreated = 0;
    let lastGeneratedDate: Date | null = null;
    const skippedPastDates: string[] = [];
    const noCapacityDates: string[] = [];
    const cannotBookDates: string[] = [];
    const duplicateDates: string[] = [];
    const missingTimeSlotDates: string[] = [];
    
    // OPTIMIZACIÓN: Agrupar clases disponibles y time slots para batch save
    const availableClassesToCreate: AvailableClass[] = [];
    // Usar Map para contar correctamente las reservas por timeSlot (evitar problemas con múltiples reservas al mismo slot)
    const timeSlotsReservationCount = new Map<string, number>();


    const nowGlobal = new Date();
    nowGlobal.setSeconds(0, 0);
    const recurringStartTime = this.normalizeTimeString(athleteSchedule.startTime);

    // Contador semanal: solo si el plan limita el cupo por semana
    const weeklyReservationCount = new Map<string, number>();
    const enforceWeeklyLimit = activeSubscription.paymentPlan?.enforceWeeklyLimit !== false;
    const classesPerWeek = activeSubscription.paymentPlan?.classesPerWeek ?? 0;

    // OPTIMIZACIÓN: Pre-cargar datos fuera del loop
    // 1. Cargar configuraciones de horarios una sola vez
    const scheduleConfigs = await this.getScheduleConfigs(athleteSchedule.company.id);
    const scheduleConfigsByDay = new Map<string, ScheduleConfig>();
    scheduleConfigs.forEach(config => {
      if (config.isActive) {
        const key = `${config.dayOfWeek}|${config.resourceId ?? ''}`;
        scheduleConfigsByDay.set(key, config);
      }
    });

    const recurringResourceId = athleteSchedule.resourceId ?? null;
    // Match por fecha + hora de inicio (el endTime del fijo a veces no coincide con el del TimeSlot).
    const timeSlotWhere: Record<string, unknown> = {
      company: { id: athleteSchedule.company.id },
      startTime: In(this.timeColumnVariants(recurringStartTime)),
      date: Between(periodStart, periodEnd),
    };
    // Si el fijo declara recurso, filtrar; si no, aceptar cualquier recurso en ese horario.
    if (recurringResourceId) {
      timeSlotWhere.resourceId = recurringResourceId;
    }
    const timeSlotsBatch = await this.timeSlotRepository.find({
      where: timeSlotWhere as any,
      relations: ['reservations'],
    });
    const timeSlotsByDate = new Map<string, TimeSlot[]>();
    timeSlotsBatch.forEach((ts) => {
      const dateKey = this.dateKeyFromValue(ts.date);
      if (!dateKey) return;
      const list = timeSlotsByDate.get(dateKey) ?? [];
      list.push(ts);
      timeSlotsByDate.set(dateKey, list);
    });

    // 3. Pre-cargar reservas existentes del usuario para el rango de fechas (cualquier horario del día)
    const existingReservationsSet = new Set<string>();
    const existingReservationDates = new Set<string>();
    const existingReservations = await this.reservationRepository
      .createQueryBuilder('reservation')
      .innerJoinAndSelect('reservation.timeSlot', 'slot')
      .innerJoin('slot.company', 'company')
      .where('reservation.userId = :userId', { userId: athleteSchedule.user.id })
      .andWhere('company.id = :companyId', { companyId: athleteSchedule.company.id })
      .andWhere('slot.date BETWEEN :periodStart AND :periodEnd', {
        periodStart,
        periodEnd,
      })
      .getMany();
    existingReservations.forEach(res => {
      if (res.timeSlot) {
        const dateKey = this.dateKeyFromValue(res.timeSlot.date);
        if (!dateKey) return;
        existingReservationDates.add(dateKey);
        const start = this.normalizeTimeString(res.timeSlot.startTime);
        existingReservationsSet.add(
          `${dateKey}|${start}|${res.timeSlot.resourceId ?? ''}`,
        );
        // También por fecha+hora sin recurso: evita duplicar si el fijo no fija recurso.
        existingReservationsSet.add(`${dateKey}|${start}|`);
      }
    });

    // 4. Cuando generamos desde pago, NO necesitamos validar canBook (ya sabemos que puede reservar)
    // Solo validar si NO estamos generando desde pago
    const isGeneratingFromPayment = !!(customStartDate && customEndDate);
    const canBookGlobally = isGeneratingFromPayment
      ? true
      : (await this.paymentsService.canUserBookClass(activeSubscription.id)).canBook;
    
    // OPTIMIZACIÓN: Pre-cargar suscripción para actualizaciones batch
    let subscriptionForBatchUpdate = activeSubscription;

    try {
      this.logger.debug(`generateRecurringReservations -> start loop recurringId=${recurringReservationId}, remainingOccurrences=${remainingOccurrences}, remainingClasses=${remainingClassesPeriod}, classesPerWeek=${classesPerWeek}`);
      // Aumentar límite de generación para permitir más reservas en un solo proceso
      while (
        currentDate.getTime() <= endGenerationDate.getTime() &&
        generatedCount < 200 && // Aumentado de 50 a 200 para permitir generar más reservas
        remainingClassesPeriod > 0 &&
        remainingOccurrences > 0
      ) {
      const dayOfWeek = currentDate.getDay();
      
        if (!daysOfWeek.includes(dayOfWeek)) {
          this.logger.verbose(`generateRecurringReservations -> skip day (not in schedule) date=${currentDate.toISOString()}`);
          currentDate.setDate(currentDate.getDate() + 1);
          continue;
        }

        // Verificar si la fecha actual excede el período (inclusive del último día)
        // periodEnd ya tiene las horas en 23:59:59.999, así que comparamos con >=
        if (currentDate.getTime() > periodEnd.getTime()) {
          this.logger.verbose(`generateRecurringReservations -> reached period end date=${currentDate.toISOString()}, periodEnd=${periodEnd.toISOString()}`);
          break;
        }

        const slotDate = new Date(currentDate);
        slotDate.setHours(0, 0, 0, 0);

        if (isSlotInThePast(slotDate, recurringStartTime, nowGlobal)) {
          this.logger.verbose(`generateRecurringReservations -> skip past slot date=${slotDate.toISOString()} start=${recurringStartTime}`);
          skippedPastDates.push(slotDate.toISOString().split('T')[0]);
          currentDate.setDate(currentDate.getDate() + 1);
          continue;
        }

        // Verificar que el usuario pueda reservar (optimizado: solo si no estamos generando desde pago)
        if (!canBookGlobally) {
          // Si estamos generando desde pago, sabemos que puede reservar, pero validar fecha específica
          if (customStartDate && customEndDate) {
            // En generación desde pago, validar que la fecha esté dentro del período pagado
            const slotDateOnly = new Date(slotDate);
            slotDateOnly.setHours(0, 0, 0, 0);
            if (slotDateOnly < periodStart || slotDateOnly > periodEnd) {
              cannotBookDates.push(slotDate.toISOString().split('T')[0]);
              currentDate.setDate(currentDate.getDate() + 1);
              continue;
            }
          } else {
            // Validación completa solo si no estamos generando desde pago
        const canBook = await this.paymentsService.canUserBookClass(activeSubscription.id, slotDate);
        if (!canBook.canBook) {
          this.logger.verbose(`generateRecurringReservations -> canBook=false subscription=${activeSubscription.id} date=${slotDate.toISOString()}`);
          cannotBookDates.push(slotDate.toISOString().split('T')[0]);
          currentDate.setDate(currentDate.getDate() + 1);
          continue;
            }
          }
        }

        // OPTIMIZACIÓN: Usar time slot pre-cargado en lugar de query individual
        const dateKey = this.dateKeyFromValue(slotDate) ?? slotDate.toISOString().split('T')[0];
        let timeSlot = this.pickTimeSlotForSchedule(
          timeSlotsByDate,
          dateKey,
          recurringResourceId,
        );

        // Si falta en agenda pero el fijo calza en la config del día (ej. intermedio 19:30), crearlo.
        if (!timeSlot?.id) {
          timeSlot = await this.ensureTimeSlotFromScheduleConfig(
            athleteSchedule.company,
            slotDate,
            recurringStartTime,
            recurringResourceId,
            scheduleConfigsByDay,
          ) ?? undefined;
          if (timeSlot?.id) {
            const list = timeSlotsByDate.get(dateKey) ?? [];
            list.push(timeSlot);
            timeSlotsByDate.set(dateKey, list);
          }
        }

        if (!timeSlot?.id) {
          this.logger.verbose(`generateRecurringReservations -> no timeslot configured date=${slotDate.toISOString()} start=${athleteSchedule.startTime}`);
          
          missingTimeSlotDates.push(dateKey);
          
          // OPTIMIZACIÓN: Agrupar clase disponible para batch save al final
          if (paymentId && periodEndDate && remainingClassesPeriod > 0) {
            const availableClass = this.availableClassRepository.create({
              intendedDate: slotDate,
              reason: AvailableClassReason.MISSING_TIME_SLOT,
              status: AvailableClassStatus.AVAILABLE,
              expiresAt: periodEndDate,
              user: { id: athleteSchedule.user.id } as any,
              company: { id: athleteSchedule.company.id } as any,
              subscription: { id: activeSubscription.id } as any,
              payment: { id: paymentId } as any,
              notes: `Clase no reservada automáticamente por falta de turnos cargados el ${dateKey}`
            });
            availableClassesToCreate.push(availableClass);
            availableClassesCreated++;
          }
          
          currentDate.setDate(currentDate.getDate() + 1);
          continue;
        }

        // OPTIMIZACIÓN: Verificar duplicados usando el set pre-cargado (mismo día o mismo horario)
        const reservationKey = `${dateKey}|${recurringStartTime}|${timeSlot.resourceId ?? ''}`;
        const reservationKeyAnyResource = `${dateKey}|${recurringStartTime}|`;
        if (
          existingReservationDates.has(dateKey)
          || existingReservationsSet.has(reservationKey)
          || (!recurringResourceId && existingReservationsSet.has(reservationKeyAnyResource))
        ) {
          this.logger.verbose(`generateRecurringReservations -> reservation already exists on date=${dateKey}`);
          duplicateDates.push(dateKey);
          currentDate.setDate(currentDate.getDate() + 1);
          continue;
        }

        const reservedCount = timeSlot.reservedCount ?? timeSlot.reservations?.length ?? 0;
        if (reservedCount >= timeSlot.capacity) {
          this.logger.verbose(`generateRecurringReservations -> timeSlot full id=${timeSlot.id}`);
          noCapacityDates.push(slotDate.toISOString().split('T')[0]);
          
          // OPTIMIZACIÓN: Agrupar clase disponible para batch save al final
          if (paymentId && periodEndDate && remainingClassesPeriod > 0) {
            const availableClass = this.availableClassRepository.create({
              intendedDate: slotDate,
              reason: AvailableClassReason.NO_CAPACITY,
              status: AvailableClassStatus.AVAILABLE,
              expiresAt: periodEndDate,
              user: { id: athleteSchedule.user.id } as any,
              company: { id: athleteSchedule.company.id } as any,
              subscription: { id: activeSubscription.id } as any,
              payment: { id: paymentId } as any,
              notes: `Clase no reservada automáticamente por falta de cupo el ${slotDate.toISOString().split('T')[0]}`
            });
            availableClassesToCreate.push(availableClass);
            availableClassesCreated++;
          }
          
          currentDate.setDate(currentDate.getDate() + 1);
          continue;
        }

        if (enforceWeeklyLimit && classesPerWeek > 0) {
          const weekKey = this.getWeekKey(slotDate);
          const currentWeekCount = weeklyReservationCount.get(weekKey) || 0;
          
          if (currentWeekCount >= classesPerWeek) {
            this.logger.verbose(`generateRecurringReservations -> weekly limit reached week=${weekKey}, count=${currentWeekCount}, limit=${classesPerWeek}`);
            skippedPastDates.push(slotDate.toISOString().split('T')[0]);
            currentDate.setDate(currentDate.getDate() + 1);
            continue;
          }
        }

              const reservation = this.reservationRepository.create({
                user: { id: athleteSchedule.user.id } as any,
          timeSlot: { id: timeSlot.id } as any,
          timeSlotId: timeSlot.id,
        });

        const savedReservation = await this.reservationRepository.save(reservation);
        this.logger.log(`generateRecurringReservations -> created reservation id=${savedReservation.id} date=${slotDate.toISOString()}`);
        existingReservationDates.add(dateKey);
        existingReservationsSet.add(reservationKey);
        existingReservationsSet.add(reservationKeyAnyResource);

        // El crédito se consume al marcar asistencia. No incrementamos el período acá.

        // OPTIMIZACIÓN: Contar reservas por timeSlot para batch update al final
        // Usar Map para manejar correctamente múltiples reservas al mismo timeSlot
        const currentCount = timeSlotsReservationCount.get(timeSlot.id) || reservedCount;
        timeSlotsReservationCount.set(timeSlot.id, currentCount + 1);

          remainingClassesPeriod--;
          remainingOccurrences--;
          generatedCount++;
          
          if (enforceWeeklyLimit && classesPerWeek > 0) {
            const weekKey = this.getWeekKey(slotDate);
            const currentWeekCount = weeklyReservationCount.get(weekKey) || 0;
            weeklyReservationCount.set(weekKey, currentWeekCount + 1);
          }
          
          lastGeneratedDate = new Date(slotDate);

        currentDate.setDate(currentDate.getDate() + 1);
    }

    if (activeSubscription) {
      await this.paymentsService.syncActiveSubscriptionCredits(
        athleteSchedule.user.id,
        athleteSchedule.company?.id ?? null,
      );
    }

    // OPTIMIZACIÓN: Batch save de clases disponibles al final
    if (availableClassesToCreate.length > 0) {
      try {
        await this.availableClassRepository.save(availableClassesToCreate);
        this.logger.log(`generateRecurringReservations -> batch saved ${availableClassesToCreate.length} available classes`);
      } catch (error) {
        this.logger.error(`generateRecurringReservations -> error batch saving available classes: ${error?.message}`);
      }
    }

    // OPTIMIZACIÓN: Batch update de time slots al final
    // Actualizar reservedCount correctamente contando las reservas creadas
    if (timeSlotsReservationCount.size > 0) {
      try {
        await Promise.all(Array.from(timeSlotsReservationCount.entries()).map(([timeSlotId, newReservedCount]) => 
          this.timeSlotRepository.update({ id: timeSlotId }, { reservedCount: newReservedCount })
        ));
        this.logger.log(`generateRecurringReservations -> batch updated ${timeSlotsReservationCount.size} time slots`);
      } catch (error) {
        this.logger.error(`generateRecurringReservations -> error batch updating time slots: ${error?.message}`);
      }
    }

    await this.athleteScheduleRepository.update(recurringReservationId, {
      currentOccurrences: athleteSchedule.currentOccurrences + generatedCount,
        lastGeneratedDate: lastGeneratedDate ?? athleteSchedule.lastGeneratedDate
    });
    this.logger.log(`generateRecurringReservations -> completed recurringId=${recurringReservationId}, generated=${generatedCount}, availableClasses=${availableClassesCreated}`);
    return {
      createdReservations: generatedCount,
      skippedPastDates,
      noCapacityDates,
      cannotBookDates,
      duplicateDates,
      missingTimeSlotDates,
      availableClassesCreated,
    };
  } catch (error) {
      this.logger.error(`generateRecurringReservations -> fatal error recurringId=${recurringReservationId}: ${error?.message}`, error?.stack);
      throw error;
    }
  }

  /**
   * Obtener clases disponibles del usuario
   */
  async getUserAvailableClasses(userId: string): Promise<AvailableClass[]> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return await this.availableClassRepository.find({
      where: {
        user: { id: userId },
        status: AvailableClassStatus.AVAILABLE
      },
      relations: ['payment', 'subscription', 'company'],
      order: {
        expiresAt: 'ASC',
        intendedDate: 'ASC'
      }
    }).then(classes => 
      classes.filter(ac => {
        const expiresAt = new Date(ac.expiresAt);
        expiresAt.setHours(0, 0, 0, 0);
        return expiresAt >= today;
      })
    );
  }

  /**
   * Obtener conteo de clases disponibles del usuario
   */
  async getAvailableClassesCount(userId: string): Promise<number> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const count = await this.availableClassRepository.count({
      where: {
        user: { id: userId },
        status: AvailableClassStatus.AVAILABLE
      }
    });

    // Filtrar por expiresAt >= hoy
    const allClasses = await this.availableClassRepository.find({
      where: {
        user: { id: userId },
        status: AvailableClassStatus.AVAILABLE
      }
    });

    return allClasses.filter(ac => {
      const expiresAt = new Date(ac.expiresAt);
      expiresAt.setHours(0, 0, 0, 0);
      return expiresAt >= today;
    }).length;
  }

  /**
   * Generar reservas automáticamente cuando se acredita el pago
   * Basado en las reservas recurrentes activas del usuario
   * @param paymentStartDate Fecha de inicio (fecha de pago)
   * @param paymentEndDate Fecha de fin (fecha de pago + 31 días)
   * @param paymentId ID del pago que generó estas reservas
   */
  async generateReservationsFromRecurringOnPayment(
    userId: string,
    companyId: string,
    subscriptionId: string,
    paymentStartDate: Date,
    paymentEndDate: Date,
    paymentId?: string
  ): Promise<{ createdReservations: number; skippedDates: string[]; errors: string[]; availableClassesCreated: number }> {
    this.logger.log(`generateReservationsFromRecurringOnPayment -> userId=${userId}, companyId=${companyId}, subscriptionId=${subscriptionId}`);
    
    // 1. Obtener suscripción con relaciones
    const subscription = await this.subscriptionRepository.findOne({
      where: { id: subscriptionId },
      relations: ['paymentPlan', 'user', 'company']
    });

    if (!subscription) {
      throw new BadRequestException('Suscripción no encontrada');
    }

    // 2. Buscar todas las reservas recurrentes activas del usuario para esa empresa
    const activeAthleteSchedules = await this.athleteScheduleRepository.find({
      where: {
        user: { id: userId },
        company: { id: companyId },
        status: ScheduleStatus.ACTIVE
      },
      relations: ['user', 'company']
    });

    if (activeAthleteSchedules.length === 0) {
      this.logger.log(`generateReservationsFromRecurringOnPayment -> no active athlete schedules for user=${userId}`);
      return { createdReservations: 0, skippedDates: [], errors: [], availableClassesCreated: 0 };
    }

    // 3. Obtener el pago y la fecha de vencimiento del período
    let payment: Payment | null = null;
    let periodEndDate: Date = paymentEndDate;
    
    if (paymentId) {
      payment = await this.paymentRepository.findOne({
        where: { id: paymentId },
        relations: ['subscription']
      });
      
      if (payment && payment.subscription) {
        const subscription = await this.subscriptionRepository.findOne({
          where: { id: payment.subscription.id }
        });
        if (subscription) {
          periodEndDate = new Date(subscription.periodEndDate);
        }
      }
    }

    // 4. Generar reservas para cada horario del atleta
    let totalCreated = 0;
    let totalAvailableClassesCreated = 0;
    const allSkippedDates: string[] = [];
    const allErrors: string[] = [];

    for (const athleteSchedule of activeAthleteSchedules) {
      try {
        // Pasar las fechas del período de pago (fecha de pago a fecha de pago + 31 días)
        const summary = await this.generateRecurringReservations(
          athleteSchedule.id,
          paymentStartDate,
          paymentEndDate,
          paymentId,
          periodEndDate
        );
        totalCreated += summary.createdReservations;
        totalAvailableClassesCreated += summary.availableClassesCreated || 0;
        allSkippedDates.push(...summary.skippedPastDates);
        allSkippedDates.push(...summary.noCapacityDates);
        allSkippedDates.push(...summary.cannotBookDates);
        allSkippedDates.push(...summary.duplicateDates);
        allSkippedDates.push(...summary.missingTimeSlotDates);
      } catch (error) {
        const errorMsg = `Error generando reservas para horario del atleta ${athleteSchedule.id}: ${error?.message}`;
        this.logger.error(`generateReservationsFromRecurringOnPayment -> ${errorMsg}`, error?.stack);
        allErrors.push(errorMsg);
      }
    }

    this.logger.log(
      `generateReservationsFromRecurringOnPayment -> completed userId=${userId}, created=${totalCreated}, availableClasses=${totalAvailableClassesCreated}, skipped=${allSkippedDates.length}, errors=${allErrors.length}`
    );

    return {
      createdReservations: totalCreated,
      skippedDates: [...new Set(allSkippedDates)], // Eliminar duplicados
      errors: allErrors,
      availableClassesCreated: totalAvailableClassesCreated
    };
  }

  /**
   * Reconciliar reservas futuras del período con los horarios fijos activos.
   * 1) Genera reservas faltantes según fijos actuales.
   * 2) Cancela futuras (sin asistencia) que ya no calzan con esos fijos y libera cupo.
   * No toca el pasado ni reservas con asistencia marcada.
   */
  async reconcileReservationsFromRecurringSchedules(
    callerId: string,
    companyId: string,
    targetUserId?: string,
  ): Promise<{
    created: number;
    cancelled: number;
    duplicateSkipped: number;
    missingTimeSlotDates: string[];
    noCapacityDates: string[];
    cannotBookDates: string[];
    periodStart: string;
    periodEnd: string;
    schedulesProcessed: number;
  }> {
    const athleteUserId = targetUserId || callerId;

    if (athleteUserId !== callerId) {
      const isStaff = await this.isTurnosStaffOfCompany(callerId, companyId);
      if (!isStaff) {
        throw new ForbiddenException('No tienes permiso para reconciliar turnos de otro usuario');
      }
    } else {
      const isAthlete = await this.isApprovedAthleteOfCompany(athleteUserId, companyId);
      const isStaff = await this.isTurnosStaffOfCompany(callerId, companyId);
      if (!isAthlete && !isStaff) {
        throw new ForbiddenException('No tienes permiso para reconciliar turnos en este centro');
      }
    }

    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!company) {
      throw new BadRequestException('El centro no existe');
    }

    const activeSubscription = await this.getActiveSubscriptionForUser(athleteUserId, companyId);
    if (!activeSubscription?.periodStartDate || !activeSubscription?.periodEndDate) {
      throw new BadRequestException(
        'No hay una suscripción activa con período definido. Completá el pago del mes antes de actualizar los turnos.',
      );
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const periodStart = new Date(activeSubscription.periodStartDate);
    periodStart.setHours(0, 0, 0, 0);
    const periodEnd = new Date(activeSubscription.periodEndDate);
    periodEnd.setHours(23, 59, 59, 999);

    const windowStart = periodStart.getTime() > today.getTime() ? new Date(periodStart) : new Date(today);
    windowStart.setHours(0, 0, 0, 0);

    if (windowStart.getTime() > periodEnd.getTime()) {
      throw new BadRequestException('El período de la suscripción ya finalizó; no hay turnos futuros para actualizar.');
    }

    const activeSchedules = await this.athleteScheduleRepository.find({
      where: {
        user: { id: athleteUserId },
        company: { id: companyId },
        status: ScheduleStatus.ACTIVE,
      },
      relations: ['user', 'company'],
    });

    if (activeSchedules.length === 0) {
      throw new BadRequestException('No hay horarios fijos activos para este atleta en el centro.');
    }

    // Paso 1: generar (reservar) en los fijos actuales.
    for (const schedule of activeSchedules) {
      schedule.lastGeneratedDate = null;
      await this.athleteScheduleRepository.save(schedule);
    }

    let created = 0;
    let duplicateSkipped = 0;
    const missingTimeSlotDates: string[] = [];
    const noCapacityDates: string[] = [];
    const cannotBookDates: string[] = [];

    for (const schedule of activeSchedules) {
      const summary = await this.generateRecurringReservations(
        schedule.id,
        windowStart,
        periodEnd,
      );
      created += summary.createdReservations;
      duplicateSkipped += summary.duplicateDates.length;
      missingTimeSlotDates.push(...summary.missingTimeSlotDates);
      noCapacityDates.push(...summary.noCapacityDates);
      cannotBookDates.push(...summary.cannotBookDates);
    }

    // desiredSlots: proyección de fijos activos (resourceId null = cualquier recurso en esa fecha/hora).
    const desiredSlots: Array<{ dateKey: string; startTime: string; resourceId: string | null }> = [];
    for (const schedule of activeSchedules) {
      const daysOfWeek = this.parseDaysOfWeek(schedule.daysOfWeek);
      const startTime = this.normalizeTimeString(schedule.startTime);
      const scheduleResourceId = schedule.resourceId ?? null;
      const cursor = new Date(windowStart);
      while (cursor.getTime() <= periodEnd.getTime()) {
        if (daysOfWeek.includes(cursor.getDay())) {
          if (!isSlotInThePast(cursor, startTime)) {
            const dateKey = this.dateKeyFromValue(cursor);
            if (dateKey) {
              desiredSlots.push({
                dateKey,
                startTime,
                resourceId: scheduleResourceId,
              });
            }
          }
        }
        cursor.setDate(cursor.getDate() + 1);
      }
    }

    const matchesDesiredSlot = (dateKey: string, startTime: string, resourceId: string | null) =>
      desiredSlots.some(
        (desired) =>
          desired.dateKey === dateKey &&
          desired.startTime === startTime &&
          (desired.resourceId == null || desired.resourceId === resourceId),
      );

    // Paso 2: cancelar futuras desalineadas y liberar cupo.
    // Si no pudimos crear nada por agenda faltante, no cancelamos: evita dejar al atleta en 0 turnos.
    const userReservations = await this.reservationRepository.find({
      where: { user: { id: athleteUserId } },
      relations: ['timeSlot', 'timeSlot.company'],
    });

    let reservationsToDelete = userReservations.filter((reservation) => {
      const slot = reservation.timeSlot;
      if (!slot?.date || !slot.startTime) return false;
      if (slot.company?.id !== companyId) return false;
      if (reservation.attendanceStatus != null) return false;
      if (isSlotInThePast(slot.date, slot.startTime)) return false;

      const slotDate = new Date(slot.date);
      slotDate.setHours(0, 0, 0, 0);
      if (slotDate.getTime() < windowStart.getTime() || slotDate.getTime() > periodEnd.getTime()) {
        return false;
      }

      const dateKey = this.dateKeyFromValue(slot.date);
      if (!dateKey) return false;
      const startTime = this.normalizeTimeString(slot.startTime);
      return !matchesDesiredSlot(dateKey, startTime, slot.resourceId ?? null);
    });

    if (
      created === 0 &&
      missingTimeSlotDates.length > 0 &&
      reservationsToDelete.length > 0
    ) {
      this.logger.warn(
        `reconcileReservationsFromRecurringSchedules -> skip cancel: created=0 and ${missingTimeSlotDates.length} missing slots (would cancel ${reservationsToDelete.length})`,
      );
      reservationsToDelete = [];
    }

    let cancelled = 0;
    if (reservationsToDelete.length > 0) {
      const reservationDateMap = new Map<string, Date>();
      for (const reservation of reservationsToDelete) {
        if (reservation.timeSlot?.date) {
          const date = new Date(reservation.timeSlot.date);
          date.setHours(0, 0, 0, 0);
          const dateKey = date.toISOString().split('T')[0];
          reservationDateMap.set(dateKey, date);
        }
      }

      const allClassUsages = await this.classUsageRepository.find({
        where: {
          user: { id: athleteUserId },
          subscription: { id: activeSubscription.id },
          type: ClassUsageType.RESERVATION,
        },
      });
      const classUsagesToRemove = allClassUsages.filter((classUsage) => {
        const usageDate = new Date(classUsage.usageDate);
        usageDate.setHours(0, 0, 0, 0);
        return reservationDateMap.has(usageDate.toISOString().split('T')[0]);
      });
      for (const classUsage of classUsagesToRemove) {
        await this.classUsageRepository.remove(classUsage);
      }

      const timeSlotsToUpdate = new Map<string, { timeSlot: TimeSlot; count: number }>();
      for (const reservation of reservationsToDelete) {
        if (!reservation.timeSlot || !reservation.id) continue;
        await this.reservationRepository.delete(reservation.id);
        cancelled += 1;
        const timeSlotId = reservation.timeSlot.id;
        if (!timeSlotsToUpdate.has(timeSlotId)) {
          timeSlotsToUpdate.set(timeSlotId, { timeSlot: reservation.timeSlot, count: 0 });
        }
        const slotData = timeSlotsToUpdate.get(timeSlotId);
        if (slotData) slotData.count += 1;
      }

      for (const [timeSlotId, slotData] of timeSlotsToUpdate) {
        const currentReservedCount = slotData.timeSlot.reservedCount || 0;
        const newReservedCount = Math.max(0, currentReservedCount - slotData.count);
        await this.timeSlotRepository.update(timeSlotId, { reservedCount: newReservedCount });
      }

      await this.paymentsService.syncActiveSubscriptionCredits(athleteUserId, companyId);
      await this.paymentsService.refreshWeeklyClassCounters(activeSubscription.id);
    }

    this.logger.log(
      `reconcileReservationsFromRecurringSchedules -> user=${athleteUserId} company=${companyId} created=${created} cancelled=${cancelled}`,
    );

    return {
      created,
      cancelled,
      duplicateSkipped,
      missingTimeSlotDates: [...new Set(missingTimeSlotDates)],
      noCapacityDates: [...new Set(noCapacityDates)],
      cannotBookDates: [...new Set(cannotBookDates)],
      periodStart: toDateOnlyKey(windowStart) ?? windowStart.toISOString().split('T')[0],
      periodEnd: toDateOnlyKey(periodEnd) ?? periodEnd.toISOString().split('T')[0],
      schedulesProcessed: activeSchedules.length,
    };
  }

  private parseDaysOfWeek(raw: string | number[] | unknown): number[] {
    if (typeof raw === 'string') {
      return raw.split(',').map(Number).filter((n) => Number.isFinite(n));
    }
    if (Array.isArray(raw)) {
      return (raw as unknown[]).map(Number).filter((n) => Number.isFinite(n));
    }
    return [];
  }

  /**
   * Obtener reservas recurrentes de un usuario
   */
  async getUserRecurringReservations(userId: string): Promise<AthleteSchedule[]> {
    return await this.athleteScheduleRepository.find({
      where: { 
        user: { id: userId }
      },
      relations: ['company', 'user'],
      order: { createdAt: 'DESC' }
    });
  }

  /**
   * Obtener el estado de los horarios fijos (fechas con problemas)
   */
  async getRecurringReservationStatus(
    recurringReservationId: string,
    startDate?: Date,
    endDate?: Date
  ): Promise<{
    noCapacityDates: string[];
    missingTimeSlotDates: string[];
    canBookDates: string[];
  }> {
    const athleteSchedule = await this.athleteScheduleRepository.findOne({
      where: { id: recurringReservationId },
      relations: ['user', 'company']
    });

    if (!athleteSchedule || athleteSchedule.status !== ScheduleStatus.ACTIVE) {
      return {
        noCapacityDates: [],
        missingTimeSlotDates: [],
        canBookDates: []
      };
    }

    const activeSubscription = await this.getActiveSubscriptionForUser(athleteSchedule.user.id);
    if (!activeSubscription) {
      return {
        noCapacityDates: [],
        missingTimeSlotDates: [],
        canBookDates: []
      };
    }

    // Usar fechas proporcionadas o del período de suscripción
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    
    const periodStart = startDate ? new Date(startDate) : new Date(activeSubscription.periodStartDate);
    periodStart.setHours(0, 0, 0, 0);
    
    const periodEnd = endDate ? new Date(endDate) : new Date(activeSubscription.periodEndDate);
    periodEnd.setHours(23, 59, 59, 999);

    // Ajustar para empezar desde hoy o desde el inicio del período (lo que sea mayor)
    const effectiveStart = periodStart.getTime() > today.getTime() ? periodStart : today;
    let currentDate = new Date(effectiveStart);
    currentDate.setHours(0, 0, 0, 0);

    const noCapacityDates: string[] = [];
    const missingTimeSlotDates: string[] = [];
    const canBookDates: string[] = [];

    let daysOfWeek: number[];
    if (typeof athleteSchedule.daysOfWeek === 'string') {
      daysOfWeek = athleteSchedule.daysOfWeek.split(',').map(Number);
    } else if (Array.isArray(athleteSchedule.daysOfWeek)) {
      daysOfWeek = (athleteSchedule.daysOfWeek as any[]).map(Number);
    } else {
      daysOfWeek = [];
    }

    const recurringStartTime = this.normalizeTimeString(athleteSchedule.startTime);
    const recurringEndTime = this.normalizeTimeString(athleteSchedule.endTime);

    // Verificar hasta 60 días en el futuro
    let daysChecked = 0;
    while (currentDate.getTime() <= periodEnd.getTime() && daysChecked < 60) {
      const dayOfWeek = currentDate.getDay();
      
      if (daysOfWeek.includes(dayOfWeek)) {
        const slotDate = new Date(currentDate);
        slotDate.setHours(0, 0, 0, 0);

        // Verificar si puede reservar
        const canBook = await this.paymentsService.canUserBookClass(activeSubscription.id, slotDate);
        if (!canBook.canBook) {
          currentDate.setDate(currentDate.getDate() + 1);
          daysChecked++;
          continue;
        }

        // Buscar el time slot
        const timeSlot = await this.timeSlotRepository.findOne({
          where: {
            date: slotDate,
            startTime: recurringStartTime,
            endTime: recurringEndTime,
            resourceId: athleteSchedule.resourceId ? athleteSchedule.resourceId : IsNull(),
            company: { id: athleteSchedule.company.id },
          },
          relations: ['reservations'],
        });

        if (!timeSlot?.id) {
          missingTimeSlotDates.push(slotDate.toISOString().split('T')[0]);
        } else {
          const reservedCount = timeSlot.reservedCount ?? timeSlot.reservations?.length ?? 0;
          if (reservedCount >= timeSlot.capacity) {
            noCapacityDates.push(slotDate.toISOString().split('T')[0]);
          } else {
            canBookDates.push(slotDate.toISOString().split('T')[0]);
          }
        }
      }

      currentDate.setDate(currentDate.getDate() + 1);
      daysChecked++;
    }

    return {
      noCapacityDates,
      missingTimeSlotDates,
      canBookDates
    };
  }

  /**
   * Obtener reservas recurrentes de un usuario en un centro (para admin viendo perfil de atleta)
   */
  async getRecurringReservationsForUserInCompany(userId: string, companyId: string): Promise<AthleteSchedule[]> {
    return await this.athleteScheduleRepository.find({
      where: {
        user: { id: userId },
        company: { id: companyId }
      },
      relations: ['company', 'user'],
      order: { createdAt: 'DESC' }
    });
  }

  /**
   * Obtener todas las reservas recurrentes de una empresa
   */
  async getCompanyRecurringReservations(companyId: string): Promise<AthleteSchedule[]> {
    return await this.athleteScheduleRepository.find({
      where: { 
        company: { id: companyId }
      },
      relations: ['company', 'user'],
      order: { createdAt: 'DESC' }
    });
  }

  /**
   * Cancelar una reserva recurrente y eliminar todas las reservas asociadas
   */
  async cancelRecurringReservation(recurringReservationId: string, userId: string, deleteReservations: boolean = true): Promise<{ message: string; deletedReservations: number; deletedTimeSlots: number; restoredClasses: number }> {
    this.logger.debug(`cancelRecurringReservation -> recurringId=${recurringReservationId}, userId=${userId}, deleteReservations=${deleteReservations}`);

    const athleteSchedule = await this.findAthleteScheduleWithPermission(recurringReservationId, userId);
    const athleteId = athleteSchedule.user?.id;
    if (!athleteId) {
      throw new BadRequestException('Horario del atleta no encontrado');
    }

    // Obtener la suscripción activa del atleta (dueño del horario) para restaurar clases (opcional)
    const activeSubscription = await this.getActiveSubscriptionForUser(athleteId);
    
    // Si no hay suscripción activa pero se quiere eliminar reservas, solo permitir eliminar el horario fijo
    // sin restaurar clases
    if (!activeSubscription && deleteReservations) {
      this.logger.warn(`cancelRecurringReservation -> No active subscription for user ${athleteId}, will only delete schedule without restoring classes`);
      // Continuar pero sin restaurar clases
    }

    let deletedReservationsCount = 0;
    let deletedTimeSlotsCount = 0;
    let restoredClassesCount = 0;

    // Normalizar horarios de la reserva recurrente
    const recurringStartTime = this.normalizeTimeString(athleteSchedule.startTime);
    const recurringEndTime = this.normalizeTimeString(athleteSchedule.endTime);
    this.logger.debug(`cancelRecurringReservation -> recurring times: ${recurringStartTime}-${recurringEndTime}`);

    // Si se debe eliminar las reservas asociadas
    if (deleteReservations) {
      // Obtener los días de la semana de la reserva recurrente
      let daysOfWeek: number[];
      if (typeof athleteSchedule.daysOfWeek === 'string') {
        daysOfWeek = athleteSchedule.daysOfWeek.split(',').map(Number);
      } else if (Array.isArray(athleteSchedule.daysOfWeek)) {
        daysOfWeek = (athleteSchedule.daysOfWeek as any[]).map(Number);
      } else {
        daysOfWeek = [];
      }
      this.logger.debug(`cancelRecurringReservation -> daysOfWeek: ${daysOfWeek.join(',')}`);

      // Buscar todas las reservas del usuario que coincidan con los días y horarios de la reserva recurrente
      const startDate = new Date(athleteSchedule.startDate);
      startDate.setHours(0, 0, 0, 0);
      
      // Buscar todas las reservas del atleta (dueño del horario)
      const userReservations = await this.reservationRepository.find({
        where: {
          user: { id: athleteId }
        },
        relations: ['timeSlot', 'timeSlot.company']
      });
      this.logger.debug(`cancelRecurringReservation -> found ${userReservations.length} user reservations`);

      // Filtrar reservas que coincidan con la reserva recurrente
      const reservationsToDelete = userReservations.filter(reservation => {
        if (!reservation.timeSlot) {
          return false;
        }

        const reservationDate = new Date(reservation.timeSlot.date);
        reservationDate.setHours(0, 0, 0, 0);
        
        // Verificar que la fecha sea igual o posterior a la fecha de inicio
        if (reservationDate < startDate) {
          return false;
        }

        // Verificar que coincida el día de la semana
        const dayOfWeek = reservationDate.getDay();
        if (!daysOfWeek.includes(dayOfWeek)) {
          return false;
        }

        // Verificar que coincida el horario (normalizar antes de comparar)
        if (!reservation.timeSlot.startTime || !reservation.timeSlot.endTime) {
          return false;
        }

        const normalizedStartTime = this.normalizeTimeString(reservation.timeSlot.startTime);
        const normalizedEndTime = this.normalizeTimeString(reservation.timeSlot.endTime);

        if (normalizedStartTime !== recurringStartTime || normalizedEndTime !== recurringEndTime) {
          return false;
        }

        // Verificar que sea del mismo company
        if (!reservation.timeSlot.company || reservation.timeSlot.company.id !== athleteSchedule.company.id) {
          return false;
        }

        return true;
      });

      this.logger.log(`cancelRecurringReservation -> found ${reservationsToDelete.length} reservations to delete`);

      // Crear un mapa de fechas de reservas para buscar ClassUsage más eficientemente
      const reservationDateMap = new Map<string, Date>();
      for (const reservation of reservationsToDelete) {
        if (reservation.timeSlot && reservation.timeSlot.date) {
          const date = new Date(reservation.timeSlot.date);
          date.setHours(0, 0, 0, 0);
          const dateKey = date.toISOString().split('T')[0];
          reservationDateMap.set(dateKey, date);
        }
      }

      this.logger.debug(`cancelRecurringReservation -> reservation dates: ${Array.from(reservationDateMap.keys()).join(', ')}`);

      // Solo restaurar clases si hay suscripción activa
      if (activeSubscription) {
        // Buscar todos los ClassUsage del atleta para esta suscripción y tipo RESERVATION
        const allClassUsages = await this.classUsageRepository.find({
          where: {
            user: { id: athleteId },
            subscription: { id: activeSubscription.id },
            type: ClassUsageType.RESERVATION
          },
          relations: ['user', 'subscription']
        });
        this.logger.debug(`cancelRecurringReservation -> found ${allClassUsages.length} class usages`);

        // Filtrar los ClassUsage que coincidan con las fechas de las reservas a eliminar
        const classUsagesToRemove = allClassUsages.filter(classUsage => {
          const usageDate = new Date(classUsage.usageDate);
          usageDate.setHours(0, 0, 0, 0);
          const usageDateKey = usageDate.toISOString().split('T')[0];
          return reservationDateMap.has(usageDateKey);
        });

        this.logger.log(`cancelRecurringReservation -> found ${classUsagesToRemove.length} class usages to remove`);

        // Eliminar los registros de ClassUsage
        for (const classUsage of classUsagesToRemove) {
          await this.classUsageRepository.remove(classUsage);
          restoredClassesCount++;
          this.logger.verbose(`cancelRecurringReservation -> removed classUsage id=${classUsage.id}, date=${classUsage.usageDate}`);
        }

        // Restaurar créditos según asistencia real y reservas que quedan.
        await this.paymentsService.syncActiveSubscriptionCredits(
          athleteId,
          activeSubscription.companyId ?? activeSubscription.company?.id ?? null,
        );
      } else {
        this.logger.log(`cancelRecurringReservation -> skipping class restoration (no active subscription)`);
      }

      // Eliminar las reservas y actualizar contadores de time slots
      const timeSlotsToUpdate = new Map<string, { timeSlot: TimeSlot; count: number }>();

      for (const reservation of reservationsToDelete) {
        if (!reservation.timeSlot || !reservation.id) {
          continue;
        }

        // Eliminar la reserva
        await this.reservationRepository.delete(reservation.id);
        deletedReservationsCount++;
        this.logger.verbose(`cancelRecurringReservation -> deleted reservation id=${reservation.id}, date=${reservation.timeSlot.date}`);

        // Actualizar contador del time slot
        const timeSlotId = reservation.timeSlot.id;
        if (!timeSlotsToUpdate.has(timeSlotId)) {
          timeSlotsToUpdate.set(timeSlotId, {
            timeSlot: reservation.timeSlot,
            count: 0
          });
        }
        const slotData = timeSlotsToUpdate.get(timeSlotId);
        if (slotData) {
          slotData.count++;
        }
      }

      this.logger.log(`cancelRecurringReservation -> deleted ${deletedReservationsCount} reservations`);

      // Actualizar contadores de time slots (NO eliminar, solo restaurar capacidad)
      for (const [timeSlotId, slotData] of timeSlotsToUpdate) {
        if (!slotData.timeSlot) {
          continue;
        }

        const currentReservedCount = slotData.timeSlot.reservedCount || 0;
        const newReservedCount = Math.max(0, currentReservedCount - slotData.count);
        
        await this.timeSlotRepository.update(timeSlotId, { reservedCount: newReservedCount });
        this.logger.verbose(`cancelRecurringReservation -> updated timeSlot id=${timeSlotId}, reservedCount: ${currentReservedCount}->${newReservedCount} (capacity restored, timeSlot kept)`);
      }

      this.logger.log(`cancelRecurringReservation -> updated ${timeSlotsToUpdate.size} timeSlots (capacity restored, no timeSlots deleted)`);

      if (activeSubscription) {
        await this.paymentsService.refreshWeeklyClassCounters(activeSubscription.id);
      }
    }

    // Eliminar la reserva recurrente (no solo cancelarla)
    await this.athleteScheduleRepository.remove(athleteSchedule);
    this.logger.log(`cancelRecurringReservation -> deleted recurring reservation id=${recurringReservationId}`);

    return {
      message: 'Reserva recurrente eliminada exitosamente',
      deletedReservations: deletedReservationsCount,
      deletedTimeSlots: deletedTimeSlotsCount,
      restoredClasses: restoredClassesCount
    };
  }

  /**
   * Actualizar una reserva recurrente
   */
  async updateRecurringReservation(
    recurringReservationId: string,
    userId: string,
    updateDto: any
  ): Promise<AthleteSchedule> {
    this.logger.debug(`updateRecurringReservation -> recurringId=${recurringReservationId}, userId=${userId}`);

    const athleteSchedule = await this.findAthleteScheduleWithPermission(recurringReservationId, userId);

    // Si se cambian los días de la semana, resetear lastGeneratedDate para que se regeneren las reservas
    // Esto asegura que cuando se procese un pago, se generen reservas con los nuevos días
    if (updateDto.daysOfWeek && Array.isArray(updateDto.daysOfWeek)) {
      const oldDaysOfWeek = typeof athleteSchedule.daysOfWeek === 'string' 
        ? athleteSchedule.daysOfWeek.split(',').map(Number).sort()
        : Array.isArray(athleteSchedule.daysOfWeek) 
          ? [...athleteSchedule.daysOfWeek].map(Number).sort()
          : [];
      const newDaysOfWeek = [...updateDto.daysOfWeek].map(Number).sort();
      
      // Si los días cambiaron, resetear lastGeneratedDate
      if (JSON.stringify(oldDaysOfWeek) !== JSON.stringify(newDaysOfWeek)) {
        this.logger.log(`updateRecurringReservation -> daysOfWeek changed, resetting lastGeneratedDate for schedule=${recurringReservationId}`);
        athleteSchedule.lastGeneratedDate = null;
      }
    }
    
    // Normalizar tiempos si se proporcionan
    const normalizedStartTime = updateDto.startTime
      ? this.normalizeTimeString(updateDto.startTime)
      : athleteSchedule.startTime;
    
    const normalizedEndTime = updateDto.endTime 
      ? this.normalizeTimeString(updateDto.endTime)
      : athleteSchedule.endTime;

    // Preparar datos de actualización
    const updateData: any = {};

    if (updateDto.daysOfWeek && Array.isArray(updateDto.daysOfWeek)) {
      const uniqueDays = [...new Set(updateDto.daysOfWeek.map(Number).filter((n): n is number => !Number.isNaN(n) && n >= 0 && n <= 6))].sort((a: number, b: number) => a - b);
      updateData.daysOfWeek = uniqueDays.join(',');
    }

    if (updateDto.startTime) {
      updateData.startTime = normalizedStartTime;
    }

    if (updateDto.endTime) {
      updateData.endTime = normalizedEndTime;
    }

    if (updateDto.status) {
      updateData.status = updateDto.status;
    }

    if (updateDto.notes !== undefined) {
      updateData.notes = updateDto.notes;
    }

    if (updateDto.resourceId !== undefined) {
      if (updateDto.resourceId) {
        const resource = await this.scheduleResourceRepository.findOne({
          where: {
            id: updateDto.resourceId,
            companyId: athleteSchedule.company?.id,
            isActive: true,
          },
        });
        if (!resource) {
          throw new BadRequestException('El espacio o grupo no existe o no pertenece al centro');
        }
      }
      updateData.resourceId = updateDto.resourceId || null;
    }
    
    // Si se reseteó lastGeneratedDate, incluirlo en la actualización
    if (athleteSchedule.lastGeneratedDate === null) {
      updateData.lastGeneratedDate = null;
    }

    // Actualizar el horario
    await this.athleteScheduleRepository.update(recurringReservationId, updateData);

    // Recargar y retornar el horario actualizado
    const updatedSchedule = await this.athleteScheduleRepository.findOne({
      where: { id: recurringReservationId },
      relations: ['company', 'user']
    });

    this.logger.log(`updateRecurringReservation -> updated recurring reservation id=${recurringReservationId}`);

    return updatedSchedule;
  }

  /**
   * Pausar una reserva recurrente
   */
  async pauseRecurringReservation(recurringReservationId: string, userId: string): Promise<void> {
    await this.findAthleteScheduleWithPermission(recurringReservationId, userId);

    await this.athleteScheduleRepository.update(recurringReservationId, {
      status: ScheduleStatus.PAUSED
    });
  }

  /**
   * Reanudar una reserva recurrente
   */
  async resumeRecurringReservation(recurringReservationId: string, userId: string): Promise<void> {
    await this.findAthleteScheduleWithPermission(recurringReservationId, userId);

    await this.athleteScheduleRepository.update(recurringReservationId, {
      status: ScheduleStatus.ACTIVE
    });

    // Generar reservas pendientes
    await this.generateRecurringReservations(recurringReservationId);
  }

  /**
   * Obtener lista de espera del usuario
   */
  async getUserWaitlist(userId: string) {
    return await this.waitlistRepository.find({
      where: {
        user: { id: userId },
        status: WaitlistStatus.PENDING
      },
      relations: ['timeSlot', 'user'],
      order: { createdAt: 'ASC' }
    });
  }

  /**
   * Cancelar entrada de lista de espera
   */
  async cancelWaitlistEntry(waitlistId: string, userId: string) {
    const waitlistEntry = await this.waitlistRepository.findOne({
      where: { id: waitlistId },
      relations: ['user']
    });

    if (!waitlistEntry) {
      throw new BadRequestException('Entrada de lista de espera no encontrada');
    }

    if (waitlistEntry.userId !== userId) {
      throw new ForbiddenException('Solo puedes cancelar tus propias entradas de lista de espera');
    }

    waitlistEntry.status = WaitlistStatus.CANCELLED;
    await this.waitlistRepository.save(waitlistEntry);

    return { message: 'Entrada de lista de espera cancelada exitosamente' };
  }

  /**
   * Obtener lista de espera de un TimeSlot (admin)
   */
  async getTimeSlotWaitlist(timeSlotId: string) {
    return await this.waitlistRepository.find({
      where: {
        timeSlot: { id: timeSlotId },
        status: WaitlistStatus.PENDING
      },
      relations: ['user', 'timeSlot'],
      order: { createdAt: 'ASC' }
    });
  }

  /**
   * Obtener alumnos de un TimeSlot (admin)
   */
  async getTimeSlotStudents(timeSlotId: string) {
    const reservations = await this.reservationRepository.find({
      where: { timeSlotId },
      relations: ['user', 'timeSlot']
    });

    return reservations.map(reservation => ({
      id: reservation.id,
      userId: reservation.user.id,
      nombre: reservation.user.name || '',
      apellido: reservation.user.lastName || '',
      email: reservation.user.email || '',
      telefono: reservation.user.phoneNumber || '',
      attendanceStatus: reservation.attendanceStatus,
      fechaReserva: reservation.createdAt
    })).sort((a, b) => {
      // Ordenar por apellido y luego por nombre
      const apellidoA = a.apellido.toLowerCase();
      const apellidoB = b.apellido.toLowerCase();
      if (apellidoA !== apellidoB) {
        return apellidoA.localeCompare(apellidoB);
      }
      return a.nombre.toLowerCase().localeCompare(b.nombre.toLowerCase());
    });
  }

  /**
   * Obtener TimeSlots disponibles con cupo
   */
  async getAvailableTimeSlotsWithCapacity(
    companyId: string,
    startDate: string,
    endDate: string,
    minAvailableSpots: number = 1
  ) {
    const start = startOfDateOnlyLocal(startDate);
    const end = endOfDateOnlyLocal(endDate);
    if (!start || !end) {
      throw new BadRequestException('startDate y endDate son requeridos (YYYY-MM-DD)');
    }

    const timeSlots = await this.timeSlotRepository.find({
      where: {
        company: { id: companyId },
        date: Between(start, end)
      },
      relations: ['reservations', 'company']
    });

    // Filtrar solo los que tienen cupo disponible y cumplen con minAvailableSpots
    const availableSlots = timeSlots
      .map(slot => {
        const reservedCount = slot.reservedCount ?? slot.reservations?.length ?? 0;
        const availableSpots = slot.capacity - reservedCount;
        return {
          ...slot,
          reservedCount,
          availableSpots,
          attendedCount: slot.attendedCount || 0
        };
      })
      .filter(slot => slot.availableSpots >= minAvailableSpots);

    return availableSlots;
  }
}
