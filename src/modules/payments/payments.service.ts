import { Injectable, BadRequestException, NotFoundException, ForbiddenException, Inject, forwardRef, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Between, LessThan, LessThanOrEqual, Not, IsNull, In, Brackets } from 'typeorm';
import { Payment, PaymentStatus, PaymentMethod, PaymentConcept } from '../../entities/payment.entity';
import { PaymentPlan } from '../../entities/payment-plan.entity';
import { UserPaymentSubscription, SubscriptionStatus } from '../../entities/user-payment-subscription.entity';
import { ClassUsage, ClassUsageType } from '../../entities/class-usage.entity';
import { User } from '../../entities/user.entity';
import { Company } from '../../entities/company.entity';
import { Branch } from '../../entities/branch.entity';
import { AthleteInvitation, InvitationStatus } from '../../entities/athlete-invitation.entity';
import { SubscriptionSuspension } from '../../entities/subscription-suspension.entity';
import { Expense } from '../../entities/expense.entity';
import { ExtraIncome } from '../../entities/extra-income.entity';
import { StpPlatformCharge } from '../../entities/stp-platform-charge.entity';
import {
  StpPlatformChargeConcept,
  StpPlatformChargeStatus,
} from '../../common/enums/enums';
import {
  FixedExpenseMonthStatus,
  FixedExpenseMonthSource,
  FixedExpenseMonthStatusValue,
} from '../../entities/fixed-expense-month-status.entity';
import { FixedExpenseTemplate } from '../../entities/fixed-expense-template.entity';
import { Reservation } from '../../entities/reservation.entity';
import { STPSessionInstance } from '../../entities/stp-session-instance.entity';
import { TimeSlot } from '../../entities/timeSlot.entity';
import { AthleteSchedule, ScheduleStatus } from '../../entities/athlete-schedule.entity';
import { ScheduleConfig } from '../../entities/schedule-config.entity';
import { ScheduleException } from '../../entities/schedule-exception.entity';
import { TimeSlotGeneration } from '../../entities/time-slot-generation.entity';
import { WaitlistReservation } from '../../entities/waitlist-reservation.entity';
import { getStpOperatingCompanyId } from '../../common/constants/stp-operating-company';
import { PeriodCreditsService } from './period-credits.service';
import {
  aggregateExpensesByTemplateMonth,
  sumMonthPaidAmounts,
  templateMonthKey,
  type FixedExpenseForTotals,
} from './fixed-expense-totals.util';

export type PublicOperatingPlan = {
  id: string;
  name: string;
  description: string | null;
  amount: number;
  classesPerWeek: number;
};

export type CanBookClassReason =
  | 'NO_SUBSCRIPTION'
  | 'OUTSIDE_PERIOD'
  | 'WEEKLY_LIMIT'
  | 'PERIOD_LIMIT'
  | 'PENDING_PAYMENT';

export interface CanBookClassResult {
  canBook: boolean;
  reason?: CanBookClassReason;
  message?: string;
}

export const CAN_BOOK_CLASS_MESSAGES: Record<CanBookClassReason, string> = {
  NO_SUBSCRIPTION: 'No tienes una suscripción activa para reservar clases.',
  OUTSIDE_PERIOD: 'La fecha del turno está fuera de tu período de plan vigente. Contactá a tu centro.',
  WEEKLY_LIMIT:
    'Ya usaste tus clases de esta semana. Para reservar otro día, cancelá o modificá el turno al que no vas a asistir.',
  PERIOD_LIMIT:
    'No quedan clases libres en este período. El cupo incluye asistencias y turnos reservados que todavía no tienen asistencia.',
  PENDING_PAYMENT:
    'Tenés un pago pendiente. Contactá a tu centro para regularizar tu situación y poder reservar.',
};
import { CreatePaymentPlanDto } from './dto/create-payment-plan.dto';
import { CreateSubscriptionDto } from './dto/create-subscription.dto';
import { CompletePaymentDto } from './dto/complete-payment.dto';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { UpdatePaymentDto } from './dto/update-payment.dto';
import { CreateSuspensionDto } from './dto/create-suspension.dto';
import { UpdateSuspensionDto } from './dto/update-suspension.dto';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { UpdateExpenseDto } from './dto/update-expense.dto';
import { CreateExtraIncomeDto } from './dto/create-extra-income.dto';
import { UpdateExtraIncomeDto } from './dto/update-extra-income.dto';
import {
  CreateFixedExpenseTemplateDto,
  UpdateFixedExpenseTemplateDto,
} from './dto/fixed-expense-template.dto';
import { UpdateFixedExpenseChecklistDto } from './dto/update-fixed-expense-checklist.dto';
import { MailingService } from '../mailer/mailing.service';
import { CompanyService } from '../company/company.service';
import { UserRole } from '../../common/enums/enums';
import { CenterCurrency, normalizeMoneyCurrency, resolveCompanyCurrencies } from '../../common/center-currencies';
import {
  addCalendarDaysYmd,
  calendarDateInArgentina,
  getCalendarWeekBoundsFromYmd,
  toDateOnlyKey,
} from '../../common/utils/date-only.util';

/** Fecha calendario desde input HTML (YYYY-MM-DD), sin interpretación UTC que desplace el día. */
function parseCalendarDateInput(dateStr: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).trim());
  if (!m) return new Date(dateStr);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** Normaliza a YYYY-MM-DD usando componentes UTC (columnas `date` de PostgreSQL vía TypeORM). */
function toCalendarDateString(date: Date | string): string {
  if (typeof date === 'string') {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date).trim());
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  }
  if (date instanceof Date && !Number.isNaN(date.getTime())) {
    const y = date.getUTCFullYear();
    const mo = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    return `${y}-${mo}-${day}`;
  }
  const parsed = new Date(String(date));
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getUTCFullYear();
    const mo = String(parsed.getUTCMonth() + 1).padStart(2, '0');
    const day = String(parsed.getUTCDate()).padStart(2, '0');
    return `${y}-${mo}-${day}`;
  }
  return String(date).slice(0, 10);
}

function getYearMonthFromDate(date: Date | string): { year: number; month: number } {
  const cal = toCalendarDateString(date);
  const [year, month] = cal.split('-').map(Number);
  return { year, month };
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @InjectRepository(Payment)
    private readonly paymentRepository: Repository<Payment>,
    @InjectRepository(PaymentPlan)
    private readonly paymentPlanRepository: Repository<PaymentPlan>,
    @InjectRepository(UserPaymentSubscription)
    private readonly subscriptionRepository: Repository<UserPaymentSubscription>,
    @InjectRepository(ClassUsage)
    private readonly classUsageRepository: Repository<ClassUsage>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Company)
    private readonly companyRepository: Repository<Company>,
    @InjectRepository(Branch)
    private readonly branchRepository: Repository<Branch>,
    @InjectRepository(AthleteInvitation)
    private readonly invitationRepository: Repository<AthleteInvitation>,
    @InjectRepository(SubscriptionSuspension)
    private readonly suspensionRepository: Repository<SubscriptionSuspension>,
    @InjectRepository(Expense)
    private readonly expenseRepository: Repository<Expense>,
    @InjectRepository(ExtraIncome)
    private readonly extraIncomeRepository: Repository<ExtraIncome>,
    @InjectRepository(StpPlatformCharge)
    private readonly platformChargeRepository: Repository<StpPlatformCharge>,
    @InjectRepository(FixedExpenseTemplate)
    private readonly fixedExpenseTemplateRepository: Repository<FixedExpenseTemplate>,
    @InjectRepository(FixedExpenseMonthStatus)
    private readonly fixedExpenseMonthStatusRepository: Repository<FixedExpenseMonthStatus>,
    @InjectRepository(Reservation)
    private readonly reservationRepository: Repository<Reservation>,
    @InjectRepository(TimeSlot)
    private readonly timeSlotRepository: Repository<TimeSlot>,
    private readonly mailingService: MailingService,
    private readonly companyService: CompanyService,
    private readonly periodCreditsService: PeriodCreditsService,
  ) {}

  syncActiveSubscriptionCredits(userId: string, companyId?: string | null) {
    return this.periodCreditsService.syncActiveSubscriptionCredits(userId, companyId);
  }

  private async resolveHomeBranchId(companyId: string, userId: string): Promise<string | null> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!company?.multiBranchEnabled) return null;
    const invitation = await this.invitationRepository.findOne({
      where: {
        company: { id: companyId },
        user: { id: userId },
        status: InvitationStatus.APPROVED,
      },
    });
    if (invitation?.homeBranchId) return invitation.homeBranchId;
    const primary = await this.branchRepository.findOne({ where: { companyId, isPrimary: true } });
    return primary?.id ?? null;
  }

  private async assertBranchOfCompany(companyId: string, branchId?: string | null) {
    if (!branchId) return;
    const branch = await this.branchRepository.findOne({ where: { id: branchId, companyId } });
    if (!branch) throw new BadRequestException('La sede no pertenece a este centro');
  }

  private resolvePlanCurrency(company?: Company | null, requested?: string): CenterCurrency {
    const { enabledCurrencies, defaultCurrency } = resolveCompanyCurrencies(company ?? undefined);
    const currency = requested ? normalizeMoneyCurrency(requested, defaultCurrency) : defaultCurrency;
    if (!enabledCurrencies.includes(currency)) {
      throw new BadRequestException('La moneda del plan no está habilitada en el centro');
    }
    return currency;
  }

  private assertPlanClassLimits(
    classesPerWeek: number,
    maxClassesPerPeriod: number,
    enforceWeeklyLimit: boolean,
  ): void {
    if (enforceWeeklyLimit && classesPerWeek > 5) {
      throw new BadRequestException('Con tope semanal, las clases por semana no pueden ser más de 5');
    }
    if (maxClassesPerPeriod < classesPerWeek) {
      throw new BadRequestException(
        `maxClassesPerPeriod debe ser al menos ${classesPerWeek} para ${classesPerWeek} clases por semana`,
      );
    }
  }

  // ===== PLANES DE PAGO =====
  async createPaymentPlan(companyId: string, createPaymentPlanDto: CreatePaymentPlanDto): Promise<PaymentPlan> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!company) {
      throw new NotFoundException('Company not found');
    }

    const enforceWeeklyLimit = createPaymentPlanDto.enforceWeeklyLimit ?? true;
    this.assertPlanClassLimits(
      createPaymentPlanDto.classesPerWeek,
      createPaymentPlanDto.maxClassesPerPeriod,
      enforceWeeklyLimit,
    );

    if (company.multiBranchEnabled && !createPaymentPlanDto.branchId) {
      throw new BadRequestException('Elegí la sede del plan');
    }
    await this.assertBranchOfCompany(companyId, createPaymentPlanDto.branchId);

    const currency = this.resolvePlanCurrency(company, createPaymentPlanDto.currency);

    const paymentPlan = this.paymentPlanRepository.create({
      ...createPaymentPlanDto,
      enforceWeeklyLimit,
      currency,
      branchId: createPaymentPlanDto.branchId ?? null,
      frequencyDays: 30, // Siempre 30 días
      totalInstallments: 1, // Siempre 1 cuota
      isRecurring: true, // Siempre se renueva
      company: { id: companyId }
    });

    return await this.paymentPlanRepository.save(paymentPlan);
  }

  async getPaymentPlans(companyId: string, branchId?: string): Promise<PaymentPlan[]> {
    return await this.paymentPlanRepository.find({
      where: {
        company: { id: companyId },
        isActive: true,
        ...(branchId ? { branchId } : {}),
      },
      order: { classesPerWeek: 'ASC' }
    });
  }

  /** Planes activos del centro STP, solo campos públicos para la landing. */
  async getPublicOperatingPlans(): Promise<PublicOperatingPlan[]> {
    const companyId = getStpOperatingCompanyId();
    const plans = await this.paymentPlanRepository.find({
      where: { company: { id: companyId }, isActive: true },
      order: { classesPerWeek: 'ASC', amount: 'ASC' },
    });

    return plans.map((plan) => ({
      id: plan.id,
      name: plan.name,
      description: plan.description ?? null,
      amount: Number(plan.amount),
      classesPerWeek: plan.classesPerWeek,
    }));
  }

  async updatePaymentPlan(id: string, updateData: Partial<CreatePaymentPlanDto>): Promise<PaymentPlan> {
    const paymentPlan = await this.paymentPlanRepository.findOne({
      where: { id },
      relations: ['company'],
    });
    if (!paymentPlan) {
      throw new NotFoundException('Payment plan not found');
    }

    if (updateData.currency !== undefined) {
      updateData.currency = this.resolvePlanCurrency(paymentPlan.company, updateData.currency);
    }

    const classesPerWeek = updateData.classesPerWeek ?? paymentPlan.classesPerWeek;
    const maxClassesPerPeriod = updateData.maxClassesPerPeriod ?? paymentPlan.maxClassesPerPeriod;
    const enforceWeeklyLimit = updateData.enforceWeeklyLimit ?? paymentPlan.enforceWeeklyLimit ?? true;
    this.assertPlanClassLimits(classesPerWeek, maxClassesPerPeriod, enforceWeeklyLimit);

    Object.assign(paymentPlan, updateData);
    return await this.paymentPlanRepository.save(paymentPlan);
  }

  async deletePaymentPlan(id: string): Promise<void> {
    const paymentPlan = await this.paymentPlanRepository.findOne({ 
      where: { id },
      relations: ['userSubscriptions']
    });
    
    if (!paymentPlan) {
      throw new NotFoundException('Payment plan not found');
    }

    if (paymentPlan.userSubscriptions && paymentPlan.userSubscriptions.length > 0) {
      throw new BadRequestException('Cannot delete payment plan with active subscriptions');
    }

    await this.paymentPlanRepository.remove(paymentPlan);
  }

  // ===== SUSCRIPCIONES =====
  async createSubscription(companyId: string, createSubscriptionDto: CreateSubscriptionDto): Promise<UserPaymentSubscription> {
    const [user, paymentPlan, company] = await Promise.all([
      this.userRepository.findOne({ where: { id: createSubscriptionDto.userId } }),
      this.paymentPlanRepository.findOne({ 
        where: { id: createSubscriptionDto.paymentPlanId },
        relations: ['company']
      }),
      this.companyRepository.findOne({ where: { id: companyId } })
    ]);

    if (!user) throw new NotFoundException('User not found');
    if (!paymentPlan) throw new NotFoundException('Payment plan not found');
    if (!company) throw new NotFoundException('Company not found');

    // Verificar que el plan pertenece a la empresa
    if (paymentPlan.company.id !== companyId) {
      throw new BadRequestException('Payment plan does not belong to this company');
    }

    const startDate = new Date(createSubscriptionDto.startDate);
    const periodStartDate = startDate;
    const periodEndDate = new Date(startDate.getFullYear(), startDate.getMonth() + 1, startDate.getDate());

    const nextBillingDate = new Date(periodEndDate);

    // Calcular el inicio de la semana actual (lunes)
    const weekStartDate = this.getWeekStartDate(startDate);

    const subscription = this.subscriptionRepository.create({
      ...createSubscriptionDto,
      startDate: periodStartDate,
      endDate: null, // No tiene fecha de fin (es recurrente)
      nextBillingDate,
      totalInstallments: 1,
      pendingInstallments: 1,
      classesUsedThisPeriod: 0,
      classesRemainingThisPeriod: paymentPlan.maxClassesPerPeriod,
      weekStartDate, // Inicio de la semana actual
      classesUsedThisWeek: 0, // Clases usadas esta semana
      classesRemainingThisWeek: paymentPlan.classesPerWeek, // Clases restantes esta semana
      periodStartDate,
      periodEndDate,
      autoRenew: true, // Siempre se renueva
      company: { id: companyId },
      user: { id: createSubscriptionDto.userId },
      paymentPlan: { id: createSubscriptionDto.paymentPlanId },
      paymentPlanId: createSubscriptionDto.paymentPlanId,
    });

    const savedSubscription = await this.subscriptionRepository.save(subscription);

    // Cargar las relaciones necesarias para generar el pago
    const subscriptionWithRelations = await this.subscriptionRepository.findOne({
      where: { id: savedSubscription.id },
      relations: ['paymentPlan', 'user', 'company']
    });

    // Generar la primera cuota mensual
    await this.generateMonthlyPayment(subscriptionWithRelations);

    return savedSubscription;
  }

  async getSubscriptions(companyId: string, status?: SubscriptionStatus): Promise<UserPaymentSubscription[]> {
    const whereClause: any = { company: { id: companyId } };
    if (status) {
      whereClause.status = status;
    }

    return await this.subscriptionRepository.find({
      where: whereClause,
      relations: ['user', 'paymentPlan'],
      order: { createdAt: 'DESC' }
    });
  }

  async getUserSubscriptions(userId: string): Promise<UserPaymentSubscription[]> {
    return await this.subscriptionRepository.find({
      where: { user: { id: userId } },
      relations: ['paymentPlan', 'company'],
      order: { createdAt: 'DESC' }
    });
  }

  // ===== GENERACIÓN DE PAGOS MENSUALES =====
  async generateMonthlyPayment(subscription: UserPaymentSubscription): Promise<Payment> {
    const paymentPlan = subscription.paymentPlan;
    
    if (!paymentPlan || !paymentPlan.amount) {
      throw new BadRequestException('Payment plan or amount not found');
    }

    const dueDate = new Date(subscription.periodStartDate);
    dueDate.setDate(dueDate.getDate() + (paymentPlan.gracePeriodDays || 0));

    const branchId = await this.resolveHomeBranchId(
      subscription.company.id,
      subscription.user.id,
    );

    const payment = this.paymentRepository.create({
      amount: paymentPlan.amount,
      totalAmount: paymentPlan.amount,
      status: PaymentStatus.PENDING,
      dueDate,
      instalmentNumber: 1, // Siempre 1 por período
      concept: PaymentConcept.SUBSCRIPTION,
      user: { id: subscription.user.id },
      company: { id: subscription.company.id },
      branchId,
      paymentPlan: { id: paymentPlan.id },
      subscription: { id: subscription.id }
    });

    return await this.paymentRepository.save(payment);
  }

  // ===== HELPERS PARA LÓGICA SEMANAL =====
  /**
   * Calcula el inicio de la semana (lunes) para una fecha dada
   */
  private getWeekStartDate(date: Date): Date {
    const d = new Date(date);
    const day = d.getDay();
    const diff = d.getDate() - day + (day === 0 ? -6 : 1); // Ajustar para que lunes sea el primer día
    const monday = new Date(d.setDate(diff));
    monday.setHours(0, 0, 0, 0);
    return monday;
  }

  /**
   * Verifica si una fecha está en la misma semana que otra fecha
   */
  private isSameWeek(date1: Date, date2: Date): boolean {
    const weekStart1 = this.getWeekStartDate(date1);
    const weekStart2 = this.getWeekStartDate(date2);
    return weekStart1.getTime() === weekStart2.getTime();
  }

  private formatLocalYmd(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  private getWeekEndDate(date: Date): Date {
    const monday = this.getWeekStartDate(date);
    const sunday = new Date(monday);
    sunday.setDate(sunday.getDate() + 6);
    sunday.setHours(23, 59, 59, 999);
    return sunday;
  }

  /**
   * Reservas reales del alumno en la semana de `weekYmd` (lunes a domingo).
   * Compara el día calendario UTC del turno (igual que toDateOnlyKey / la UI),
   * no `date::date` de Postgres, que en UTC−3 mueve el lunes a la semana anterior.
   */
  private async countUserReservationsInWeek(
    userId: string,
    companyId: string | undefined,
    weekYmd: string,
  ): Promise<number> {
    const { weekStart, weekEnd } = getCalendarWeekBoundsFromYmd(weekYmd);

    const qb = this.reservationRepository
      .createQueryBuilder('reservation')
      .innerJoinAndSelect('reservation.timeSlot', 'slot')
      .where('reservation.userId = :userId', { userId })
      .andWhere('slot.date >= :from', { from: `${addCalendarDaysYmd(weekStart, -1)}T00:00:00.000Z` })
      .andWhere('slot.date < :to', { to: `${addCalendarDaysYmd(weekEnd, 2)}T00:00:00.000Z` });

    if (companyId) {
      qb.andWhere('slot.companyId = :companyId', { companyId });
    }

    const reservations = await qb.getMany();
    return reservations.filter((reservation) => {
      const key = toDateOnlyKey(reservation.timeSlot?.date);
      return !!key && key >= weekStart && key <= weekEnd;
    }).length;
  }

  /**
   * Reservas reales del alumno entre dos días calendario (inclusive).
   * Usa la misma ventana amplia y el filtro por toDateOnlyKey que el conteo semanal.
   */
  private async countUserReservationsInPeriod(
    userId: string,
    companyId: string | undefined,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<number> {
    const startKey = this.formatLocalYmd(periodStart);
    const endKey = this.formatLocalYmd(periodEnd);

    const qb = this.reservationRepository
      .createQueryBuilder('reservation')
      .innerJoinAndSelect('reservation.timeSlot', 'slot')
      .where('reservation.userId = :userId', { userId })
      .andWhere('slot.date >= :from', { from: `${addCalendarDaysYmd(startKey, -1)}T00:00:00.000Z` })
      .andWhere('slot.date < :to', { to: `${addCalendarDaysYmd(endKey, 2)}T00:00:00.000Z` });

    if (companyId) {
      qb.andWhere('slot.companyId = :companyId', { companyId });
    }

    const reservations = await qb.getMany();
    return reservations.filter((reservation) => {
      const key = toDateOnlyKey(reservation.timeSlot?.date);
      return !!key && key >= startKey && key <= endKey;
    }).length;
  }

  /**
   * Alinea el contador semanal con las reservas de la semana actual.
   */
  async refreshWeeklyClassCounters(subscriptionId: string): Promise<UserPaymentSubscription | null> {
    const subscription = await this.subscriptionRepository.findOne({
      where: { id: subscriptionId },
      relations: ['paymentPlan', 'user', 'company'],
    });
    if (!subscription) return null;
    return this.renewWeeklyCounters(subscription);
  }

  /**
   * Recalcula usadas/restantes de la semana actual a partir de reservas reales.
   */
  private async renewWeeklyCounters(subscription: UserPaymentSubscription): Promise<UserPaymentSubscription> {
    if (!subscription.paymentPlan || !subscription.user) {
      const subscriptionWithPlan = await this.subscriptionRepository.findOne({
        where: { id: subscription.id },
        relations: ['paymentPlan', 'user', 'company'],
      });
      if (!subscriptionWithPlan?.paymentPlan) {
        return subscription;
      }
      subscription.paymentPlan = subscriptionWithPlan.paymentPlan;
      subscription.user = subscription.user ?? subscriptionWithPlan.user;
      subscription.company = subscription.company ?? subscriptionWithPlan.company;
      subscription.companyId = subscription.companyId ?? subscriptionWithPlan.companyId;
    }

    const todayYmd = calendarDateInArgentina();
    const { weekStart } = getCalendarWeekBoundsFromYmd(todayYmd);
    const userId = subscription.user?.id;
    const companyId = subscription.company?.id ?? subscription.companyId;
    const allowed = this.resolveWeeklyClassAllowance(subscription.paymentPlan, subscription);
    const used = userId
      ? await this.countUserReservationsInWeek(userId, companyId, todayYmd)
      : (subscription.classesUsedThisWeek ?? 0);

    subscription.weekStartDate = this.parseDateOnlyAsNoonUTC(weekStart);
    subscription.classesUsedThisWeek = used;
    subscription.classesRemainingThisWeek = Math.max(0, allowed - used);

    await this.subscriptionRepository.update(subscription.id, {
      weekStartDate: subscription.weekStartDate,
      classesUsedThisWeek: subscription.classesUsedThisWeek,
      classesRemainingThisWeek: subscription.classesRemainingThisWeek,
    });

    return subscription;
  }

  /**
   * Obtiene las clases vencidas (semanas pasadas sin usar)
   * Optimizado: 1 sola query en lugar de 1 por semana
   */
  private async getExpiredClasses(subscription: UserPaymentSubscription): Promise<any[]> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const currentWeekStart = this.getWeekStartDate(today);

    // Asegurarse de que paymentPlan esté cargado
    if (!subscription.paymentPlan) {
      const subscriptionWithPlan = await this.subscriptionRepository.findOne({
        where: { id: subscription.id },
        relations: ['paymentPlan']
      });
      if (!subscriptionWithPlan || !subscriptionWithPlan.paymentPlan) {
        return [];
      }
      subscription.paymentPlan = subscriptionWithPlan.paymentPlan;
    }

    const periodStart = new Date(subscription.periodStartDate);
    periodStart.setHours(0, 0, 0, 0);
    const periodStartWeek = this.getWeekStartDate(periodStart);

    // Una sola query: obtener TODOS los usos de clases desde el inicio del período hasta la semana actual
    const rangeEnd = new Date(currentWeekStart);
    rangeEnd.setDate(rangeEnd.getDate() - 1); // Último día antes de la semana actual
    rangeEnd.setHours(23, 59, 59, 999);

    const allClassUsages = await this.classUsageRepository.find({
      where: {
        subscription: { id: subscription.id },
        usageDate: Between(periodStartWeek, rangeEnd)
      },
      select: ['usageDate']
    });

    // Agrupar por semana en memoria
    const usageByWeek = new Map<string, number>();
    for (const usage of allClassUsages) {
      const usageDate = new Date(usage.usageDate);
      const weekKey = this.getWeekStartDate(usageDate).toISOString().split('T')[0];
      usageByWeek.set(weekKey, (usageByWeek.get(weekKey) || 0) + 1);
    }

    // Iterar semanas y calcular clases vencidas
    const expiredClasses = [];
    let weekStart = new Date(periodStartWeek);
    const classesAllowed = subscription.paymentPlan.classesPerWeek;

    while (weekStart < currentWeekStart) {
      const weekKey = weekStart.toISOString().split('T')[0];
      const classesUsed = usageByWeek.get(weekKey) || 0;
      const classesExpired = Math.max(0, classesAllowed - classesUsed);

      if (classesExpired > 0) {
        const weekEndDate = new Date(weekStart);
        weekEndDate.setDate(weekEndDate.getDate() + 6);
        expiredClasses.push({
          weekStart: weekKey,
          weekEnd: weekEndDate.toISOString().split('T')[0],
          classesAllowed,
          classesUsed,
          classesExpired
        });
      }

      weekStart.setDate(weekStart.getDate() + 7);
    }

    return expiredClasses;
  }

  // ===== GESTIÓN DE CLASES =====
  /**
   * Suscripción accesible del atleta según último pago PAID y período vigente.
   * Reemplaza la búsqueda por status === 'active' como único criterio.
   */
  async getAccessibleSubscriptionForUser(
    userId: string,
    companyId?: string,
    referenceDate: Date = new Date(),
  ): Promise<UserPaymentSubscription | null> {
    const paymentWhere: { user: { id: string }; company?: { id: string } } = {
      user: { id: userId },
    };
    if (companyId) {
      paymentWhere.company = { id: companyId };
    }

    const directPayments = await this.paymentRepository.find({
      where: paymentWhere,
      relations: ['paymentPlan', 'subscription'],
      order: { dueDate: 'DESC' },
    });

    const lastPaidPayment = this.findLastPaidSubscriptionPayment(directPayments);
    const lastPaidSubscriptionId = lastPaidPayment?.subscription?.id ?? null;

    let subscription: UserPaymentSubscription | null = null;
    if (lastPaidSubscriptionId) {
      subscription = await this.subscriptionRepository.findOne({
        where: { id: lastPaidSubscriptionId },
        relations: ['paymentPlan', 'company', 'payments'],
      });
    }

    if (!subscription && companyId) {
      subscription = await this.subscriptionRepository.findOne({
        where: { user: { id: userId }, company: { id: companyId } },
        relations: ['paymentPlan', 'company', 'payments'],
        order: { startDate: 'DESC' },
      });
    }

    if (!subscription) {
      subscription = await this.subscriptionRepository.findOne({
        where: { user: { id: userId } },
        relations: ['paymentPlan', 'company', 'payments'],
        order: { startDate: 'DESC' },
      });
    }

    if (!subscription) {
      return null;
    }

    const subscriptionPayments = companyId
      ? directPayments
      : await this.paymentRepository.find({
          where: {
            user: { id: userId },
            company: { id: subscription.company?.id ?? subscription.companyId },
          },
          relations: ['paymentPlan', 'subscription'],
          order: { dueDate: 'DESC' },
        });

    const paidPeriodAccess = this.resolvePaidPeriodAccess(
      subscription,
      subscriptionPayments,
      referenceDate,
    );

    return paidPeriodAccess.hasActiveSubscription ? subscription : null;
  }

  async canUserBookClass(subscriptionId: string, reservationDate?: Date): Promise<CanBookClassResult> {
    const subscription = await this.subscriptionRepository.findOne({
      where: { id: subscriptionId },
      relations: ['paymentPlan', 'payments', 'user', 'company'],
    });

    if (!subscription) {
      throw new NotFoundException('Suscripción no encontrada');
    }

    const companyId = subscription.company?.id ?? subscription.companyId;
    const userId = subscription.user?.id;
    const directPayments = userId && companyId
      ? await this.paymentRepository.find({
          where: { user: { id: userId }, company: { id: companyId } },
          relations: ['paymentPlan'],
          order: { dueDate: 'DESC' },
        })
      : (subscription.payments ?? []);

    const paidPeriodAccess = this.resolvePaidPeriodAccess(
      subscription,
      directPayments,
      reservationDate ?? new Date(),
    );

    if (!paidPeriodAccess.hasActiveSubscription) {
      return {
        canBook: false,
        reason: 'NO_SUBSCRIPTION',
        message: CAN_BOOK_CLASS_MESSAGES.NO_SUBSCRIPTION,
      };
    }

    if (reservationDate) {
      const reservationDateOnly = this.toCalendarDate(reservationDate);
      const periodStart = paidPeriodAccess.periodStartDate;
      const periodEnd = paidPeriodAccess.periodEndDate;
      if (!reservationDateOnly || !periodStart || !periodEnd) {
        return {
          canBook: false,
          reason: 'OUTSIDE_PERIOD',
          message: CAN_BOOK_CLASS_MESSAGES.OUTSIDE_PERIOD,
        };
      }

      if (
        reservationDateOnly.getTime() < periodStart.getTime()
        || reservationDateOnly.getTime() > periodEnd.getTime()
      ) {
        return {
          canBook: false,
          reason: 'OUTSIDE_PERIOD',
          message: CAN_BOOK_CLASS_MESSAGES.OUTSIDE_PERIOD,
        };
      }
    }

    await this.syncSubscriptionPlanFromPaidAccess(subscription, paidPeriodAccess.plan);

    const plan = paidPeriodAccess.plan;
    const maxClassesPerPeriod = plan?.maxClassesPerPeriod ?? 0;
    const periodStart = paidPeriodAccess.periodStartDate;
    const periodEnd = paidPeriodAccess.periodEndDate;
    if (userId && companyId && maxClassesPerPeriod > 0 && periodStart && periodEnd) {
      const credits = await this.periodCreditsService.compute({
        userId,
        companyId,
        periodStart: this.formatLocalYmd(periodStart),
        periodEnd: this.formatLocalYmd(periodEnd),
        cupo: maxClassesPerPeriod,
      });
      if (credits.libres <= 0) {
        return {
          canBook: false,
          reason: 'PERIOD_LIMIT',
          message: CAN_BOOK_CLASS_MESSAGES.PERIOD_LIMIT,
        };
      }
    }

    const enforceWeeklyLimit = plan?.enforceWeeklyLimit !== false;
    if (enforceWeeklyLimit) {
      const allowedThisWeek = this.resolveWeeklyClassAllowance(plan, subscription);
      const targetYmd = reservationDate
        ? (toDateOnlyKey(reservationDate) ?? calendarDateInArgentina())
        : calendarDateInArgentina();
      const usedInTargetWeek = userId
        ? await this.countUserReservationsInWeek(userId, companyId, targetYmd)
        : 0;

      if (allowedThisWeek <= 0 || usedInTargetWeek >= allowedThisWeek) {
        return {
          canBook: false,
          reason: 'WEEKLY_LIMIT',
          message: CAN_BOOK_CLASS_MESSAGES.WEEKLY_LIMIT,
        };
      }
    }

    await this.renewWeeklyCounters(subscription);

    const pendingPayment = await this.paymentRepository.findOne({
      where: {
        subscription: { id: subscriptionId },
        status: PaymentStatus.PENDING,
      },
    });

    if (pendingPayment) {
      return {
        canBook: false,
        reason: 'PENDING_PAYMENT',
        message: CAN_BOOK_CLASS_MESSAGES.PENDING_PAYMENT,
      };
    }

    return { canBook: true };
  }

  async registerClassUsage(subscriptionId: string, usageData: {
    type: ClassUsageType;
    usageDate: Date;
    notes?: string;
  }): Promise<ClassUsage> {
    const subscription = await this.subscriptionRepository.findOne({
      where: { id: subscriptionId },
      relations: ['user', 'company', 'paymentPlan']
    });

    if (!subscription) {
      throw new NotFoundException('Suscripción no encontrada');
    }

    const usageDate = usageData.usageDate ? new Date(usageData.usageDate) : new Date();
    usageDate.setHours(0, 0, 0, 0);

    // Renovar contadores semanales si es necesario
    await this.renewWeeklyCounters(subscription);

    // Recargar la suscripción para obtener los valores actualizados
    const updatedSubscription = await this.subscriptionRepository.findOne({
      where: { id: subscriptionId },
      relations: ['user', 'company', 'paymentPlan']
    });

    // Crear registro de uso de clase
    const classUsage = this.classUsageRepository.create({
      ...usageData,
      usageDate,
      user: { id: updatedSubscription.user.id },
      company: { id: updatedSubscription.company.id },
      subscription: { id: subscriptionId }
    });

    const savedClassUsage = await this.classUsageRepository.save(classUsage);

    await this.subscriptionRepository.increment(
      { id: subscriptionId },
      'classesUsedThisPeriod',
      1,
    );
    await this.subscriptionRepository.decrement(
      { id: subscriptionId },
      'classesRemainingThisPeriod',
      1,
    );
    await this.renewWeeklyCounters(updatedSubscription);

    return savedClassUsage;
  }

  /**
   * Presente sin reserva: un solo walk-in por atleta y fecha.
   * Si ya existe, no vuelve a descontar.
   */
  async ensureWalkInUsage(
    userId: string,
    usageDate: Date | string,
  ): Promise<'consumed' | 'unchanged' | 'unavailable'> {
    const dateKey = toCalendarDateString(usageDate);
    const existing = await this.findWalkInUsages(userId, dateKey);
    if (existing.length > 0) return 'unchanged';

    const subscription = await this.getAccessibleSubscriptionForUser(
      userId,
      undefined,
      new Date(`${dateKey}T12:00:00.000Z`),
    );
    if (!subscription) return 'unavailable';

    await this.registerClassUsage(subscription.id, {
      type: ClassUsageType.WALK_IN,
      usageDate: new Date(`${dateKey}T12:00:00.000Z`),
      notes: 'Asistencia sin reserva',
    });
    return 'consumed';
  }

  /**
   * Devuelve el crédito del walk-in de ese día, si existe.
   */
  async revertWalkInUsage(
    userId: string,
    usageDate: Date | string,
  ): Promise<'restored' | 'unchanged'> {
    const dateKey = toCalendarDateString(usageDate);
    const existing = await this.findWalkInUsages(userId, dateKey);
    if (existing.length === 0) return 'unchanged';

    const countBySubscription = new Map<string, number>();
    for (const usage of existing) {
      const subscriptionId = usage.subscription?.id;
      if (!subscriptionId) continue;
      countBySubscription.set(subscriptionId, (countBySubscription.get(subscriptionId) ?? 0) + 1);
    }

    await this.classUsageRepository.remove(existing);

    for (const [subscriptionId, count] of countBySubscription) {
      await this.restorePeriodClassCredits(subscriptionId, count);
    }

    return 'restored';
  }

  async hasWalkInUsageOnDate(userId: string, usageDate: Date | string): Promise<boolean> {
    const dateKey = toCalendarDateString(usageDate);
    const existing = await this.findWalkInUsages(userId, dateKey);
    return existing.length > 0;
  }

  private async findWalkInUsages(userId: string, dateKey: string): Promise<ClassUsage[]> {
    return this.classUsageRepository
      .createQueryBuilder('usage')
      .innerJoinAndSelect('usage.user', 'user')
      .leftJoinAndSelect('usage.subscription', 'subscription')
      .where('user.id = :userId', { userId })
      .andWhere('usage.type = :type', { type: ClassUsageType.WALK_IN })
      .andWhere('usage.usageDate = :dateKey', { dateKey })
      .getMany();
  }

  private async restorePeriodClassCredits(subscriptionId: string, count: number): Promise<void> {
    if (count <= 0) return;
    const subscription = await this.subscriptionRepository.findOne({
      where: { id: subscriptionId },
      relations: ['paymentPlan'],
    });
    if (!subscription) return;

    const maxClasses = subscription.paymentPlan?.maxClassesPerPeriod ?? 0;
    const previousUsed = subscription.classesUsedThisPeriod ?? 0;
    const previousRemaining = subscription.classesRemainingThisPeriod ?? 0;
    subscription.classesUsedThisPeriod = Math.max(0, previousUsed - count);
    subscription.classesRemainingThisPeriod = maxClasses > 0
      ? Math.min(maxClasses, previousRemaining + count)
      : previousRemaining + count;
    await this.subscriptionRepository.save(subscription);
    await this.refreshWeeklyClassCounters(subscriptionId);
  }

  async getClassStatus(subscriptionId: string): Promise<any> {
    const subscription = await this.subscriptionRepository.findOne({
      where: { id: subscriptionId },
      relations: ['user', 'paymentPlan']
    });

    if (!subscription) {
      throw new NotFoundException('Suscripción no encontrada');
    }

    const pendingPayment = await this.paymentRepository.findOne({
      where: {
        subscription: { id: subscriptionId },
        status: PaymentStatus.PENDING
      }
    });

    const bookCheck = await this.canUserBookClass(subscriptionId);

    return {
      subscriptionId: subscription.id,
      userName: `${subscription.user.name} ${subscription.user.lastName}`,
      planName: subscription.paymentPlan.name,
      classesPerWeek: subscription.paymentPlan.classesPerWeek,
      maxClassesPerPeriod: subscription.paymentPlan.maxClassesPerPeriod,
      classesUsedThisPeriod: subscription.classesUsedThisPeriod,
      classesRemainingThisPeriod: subscription.classesRemainingThisPeriod,
      periodStartDate: subscription.periodStartDate,
      periodEndDate: subscription.periodEndDate,
      canBookClass: bookCheck.canBook,
      canBookReason: bookCheck.reason,
      canBookMessage: bookCheck.message,
      hasPendingPayment: !!pendingPayment,
      paymentAmount: pendingPayment?.amount || 0
    };
  }


  // ===== RENOVACIÓN DEL PERÍODO =====
  async renewPeriodSubscription(subscriptionId: string): Promise<UserPaymentSubscription> {
    const subscription = await this.subscriptionRepository.findOne({
      where: { id: subscriptionId },
      relations: ['paymentPlan']
    });

    if (!subscription) {
      throw new NotFoundException('Subscription not found');
    }

    // Calcular fechas del nuevo período (mes calendario)
    const newPeriodStart = new Date(subscription.periodEndDate);
    const newPeriodEnd = new Date(newPeriodStart.getFullYear(), newPeriodStart.getMonth() + 1, newPeriodStart.getDate());

    const nextBillingDate = new Date(newPeriodEnd);

    // Calcular clases que pasan al siguiente período
    let rolloverClasses = 0;
    if (subscription.paymentPlan.allowClassRollover) {
      rolloverClasses = Math.min(
        subscription.classesRemainingThisPeriod,
        subscription.paymentPlan.maxRolloverClasses || 0
      );
    }

    // Actualizar suscripción para el nuevo período
    subscription.periodStartDate = newPeriodStart;
    subscription.periodEndDate = newPeriodEnd;
    subscription.nextBillingDate = nextBillingDate;
    subscription.classesUsedThisPeriod = 0;
    subscription.classesRemainingThisPeriod = subscription.paymentPlan.maxClassesPerPeriod + rolloverClasses;
    subscription.paidInstallments = 0;
    subscription.pendingInstallments = 1;

    const updatedSubscription = await this.subscriptionRepository.save(subscription);

    // Generar nueva cuota
    await this.generateMonthlyPayment(updatedSubscription);

    return updatedSubscription;
  }

  // ===== REPORTES =====
  async getPeriodReport(companyId: string, startDate: string, endDate: string): Promise<any> {
    const start = new Date(startDate);
    const end = new Date(endDate);

    const subscriptions = await this.subscriptionRepository.find({
      where: {
        company: { id: companyId },
        periodStartDate: Between(start, end)
      },
      relations: ['user', 'paymentPlan', 'payments']
    });

    const totalSubscriptions = subscriptions.length;
    const activeSubscriptions = subscriptions.filter(s => s.status === SubscriptionStatus.ACTIVE).length;
    const totalRevenue = subscriptions.reduce((sum, s) => {
      const payment = s.payments.find(p => p.status === PaymentStatus.PAID);
      return sum + (payment ? Number(payment.totalAmount) : 0);
    }, 0);

    const classUsageStats = subscriptions.reduce((stats, s) => {
      stats.totalClasses += s.paymentPlan.maxClassesPerPeriod;
      stats.usedClasses += s.classesUsedThisPeriod;
      stats.remainingClasses += s.classesRemainingThisPeriod;
      return stats;
    }, { totalClasses: 0, usedClasses: 0, remainingClasses: 0 });

    return {
      startDate: startDate,
      endDate: endDate,
      totalSubscriptions,
      activeSubscriptions,
      totalRevenue,
      classUsageStats,
      subscriptions: subscriptions.map(s => ({
        id: s.id,
        userName: `${s.user.name} ${s.user.lastName}`,
        planName: s.paymentPlan.name,
        classesUsed: s.classesUsedThisPeriod,
        classesRemaining: s.classesRemainingThisPeriod,
        status: s.status,
        hasPaid: s.payments.some(p => p.status === PaymentStatus.PAID)
      }))
    };
  }

  // ===== INGRESOS, GASTOS Y BALANCE MENSUAL =====
  async getMonthIncome(companyId: string, year: number, month: number): Promise<{ total: number; payments: any[] }> {
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0, 23, 59, 59, 999);

    const [payments, company] = await Promise.all([
      this.paymentRepository.find({
        where: {
          company: { id: companyId },
          status: PaymentStatus.PAID,
          paidDate: Between(startDate, endDate)
        },
        relations: ['user', 'paymentPlan']
      }),
      this.companyRepository.findOne({ where: { id: companyId } }),
    ]);

    const { defaultCurrency } = resolveCompanyCurrencies(company ?? undefined);
    const total = payments.reduce((sum, p) => sum + Number(p.totalAmount || 0), 0);

    return {
      total,
      payments: payments.map(p => ({
        id: p.id,
        amount: Number(p.totalAmount),
        date: p.paidDate,
        user: p.user ? `${p.user.name} ${p.user.lastName}` : null,
        planName: p.paymentPlan?.name || null,
        concept: p.concept,
        type: 'cuota' as const,
        currency: normalizeMoneyCurrency(p.paymentPlan?.currency, defaultCurrency),
        branchId: p.branchId ?? null,
      }))
    };
  }

  async getMonthExtraIncome(companyId: string, year: number, month: number): Promise<{ total: number; items: any[] }> {
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0, 23, 59, 59, 999);

    const items = await this.extraIncomeRepository.find({
      where: {
        company: { id: companyId },
        date: Between(startDate, endDate)
      },
      order: { date: 'DESC' }
    });

    const total = items.reduce((sum, i) => sum + Number(i.amount || 0), 0);

    return {
      total,
      items: items.map(i => ({
        id: i.id,
        amount: Number(i.amount),
        date: i.date,
        description: i.description,
        category: i.category,
        concept: i.concept,
        type: 'extraordinario' as const,
        currency: normalizeMoneyCurrency(i.currency)
      }))
    };
  }

  async getMonthExpenses(companyId: string, year: number, month: number): Promise<{ total: number; expenses: any[] }> {
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0, 23, 59, 59, 999);

    const expenses = await this.expenseRepository.find({
      where: {
        company: { id: companyId },
        date: Between(startDate, endDate)
      },
      relations: ['fixedExpenseTemplate'],
      order: { date: 'DESC' }
    });

    const total = expenses.reduce((sum, e) => sum + Number(e.amount || 0), 0);

    return {
      total,
      expenses: expenses.map(e => ({
        id: e.id,
        amount: Number(e.amount),
        date: e.date,
        description: e.description,
        category: e.category,
        currency: normalizeMoneyCurrency(e.currency),
        fixedExpenseTemplateId: e.fixedExpenseTemplate?.id ?? null,
        branchId: e.branchId ?? null,
        isShared: e.isShared === true,
      }))
    };
  }

  private buildIncomeSummary(
    payments: Array<{
      amount: number;
      concept?: string | null;
      planName?: string | null;
      currency?: string;
    }>,
    extraItems: Array<{ amount: number; currency?: string }>,
    platformItems: Array<{
      amount: number;
      concept: StpPlatformChargeConcept;
      currency?: string;
    }> = [],
  ): Array<{
    key: string;
    kind: string;
    label: string;
    count: number;
    amount: number;
    currency: string;
  }> {
    type Acc = {
      key: string;
      kind: string;
      label: string;
      count: number;
      amount: number;
      currency: string;
    };
    const map = new Map<string, Acc>();

    const bump = (
      key: string,
      kind: string,
      label: string,
      currency: string,
      amount: number,
    ) => {
      const cur = normalizeMoneyCurrency(currency);
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
        existing.amount += amount;
        return;
      }
      map.set(key, { key, kind, label, count: 1, amount, currency: cur });
    };

    for (const p of payments) {
      const amount = Number(p.amount || 0);
      const currency = normalizeMoneyCurrency(p.currency);
      if (!p.concept || p.concept === PaymentConcept.SUBSCRIPTION) {
        const planName = (p.planName || 'Sin plan').trim() || 'Sin plan';
        bump(`plan:${planName}:${currency}`, 'plan', planName, currency, amount);
      } else {
        const key = String(p.concept);
        const labels: Record<string, string> = {
          matricula: 'Matrícula',
          nutricionista: 'Nutricionista',
        };
        bump(`${key}:${currency}`, key, labels[key] ?? key, currency, amount);
      }
    }

    for (const item of extraItems) {
      const currency = normalizeMoneyCurrency(item.currency);
      bump(
        `extraordinario:${currency}`,
        'extraordinario',
        'Ingresos extraordinarios',
        currency,
        Number(item.amount || 0),
      );
    }

    for (const item of platformItems) {
      const currency = normalizeMoneyCurrency(item.currency);
      const amount = Number(item.amount || 0);
      if (item.concept === StpPlatformChargeConcept.ONBOARDING) {
        bump(
          `platform_onboarding:${currency}`,
          'platform_onboarding',
          'Capacitación inicial (plataforma)',
          currency,
          amount,
        );
      } else {
        bump(
          `platform_subscription:${currency}`,
          'platform_subscription',
          'Suscripción plataforma',
          currency,
          amount,
        );
      }
    }

    const kindOrder: Record<string, number> = {
      plan: 1,
      matricula: 2,
      nutricionista: 3,
      extraordinario: 4,
      platform_subscription: 5,
      platform_onboarding: 6,
    };

    return Array.from(map.values()).sort((a, b) => {
      const ka = kindOrder[a.kind] ?? 99;
      const kb = kindOrder[b.kind] ?? 99;
      if (ka !== kb) return ka - kb;
      if (a.currency !== b.currency) return a.currency.localeCompare(b.currency);
      return a.label.localeCompare(b.label, 'es');
    });
  }

  private buildExpenseSummary(
    expenses: Array<{
      amount: number;
      category?: string | null;
      description?: string | null;
      currency?: string;
    }>,
  ): Array<{
    key: string;
    kind: string;
    label: string;
    count: number;
    amount: number;
    currency: string;
  }> {
    type Acc = {
      key: string;
      kind: string;
      label: string;
      count: number;
      amount: number;
      currency: string;
    };
    const map = new Map<string, Acc>();

    for (const e of expenses) {
      const currency = normalizeMoneyCurrency(e.currency);
      const category = (e.category ?? '').toString().trim();
      const description = (e.description ?? '').toString().trim();
      const label = category || description || 'Sin categoría';
      const kind = category ? 'category' : 'expense';
      const key = `${kind}:${label}:${currency}`;
      const amount = Number(e.amount || 0);
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
        existing.amount += amount;
      } else {
        map.set(key, { key, kind, label, count: 1, amount, currency });
      }
    }

    return Array.from(map.values()).sort((a, b) => {
      if (a.currency !== b.currency) return a.currency.localeCompare(b.currency);
      return a.label.localeCompare(b.label, 'es');
    });
  }

  private async getPaidPlatformChargesInRange(
    startDate: Date,
    endDate: Date,
  ): Promise<
    Array<{
      id: string;
      amount: number;
      date: Date;
      concept: StpPlatformChargeConcept;
      currency: string;
      type: 'platform';
      companyId: string;
    }>
  > {
    const charges = await this.platformChargeRepository.find({
      where: {
        status: StpPlatformChargeStatus.PAID,
        paidAt: Between(startDate, endDate),
      },
      order: { paidAt: 'DESC' },
    });

    return charges.map((c) => ({
      id: c.id,
      amount: Number(c.amount),
      date: c.paidAt ?? c.createdAt,
      concept: c.concept,
      currency: normalizeMoneyCurrency(c.currency),
      type: 'platform' as const,
      companyId: c.companyId,
    }));
  }

  async getMonthBalance(companyId: string, year: number, month: number, branchId?: string): Promise<{
    income: number;
    expenses: number;
    balance: number;
    incomeByCurrency: Record<CenterCurrency, number>;
    expensesByCurrency: Record<CenterCurrency, number>;
    balanceByCurrency: Record<CenterCurrency, number>;
    incomeDetail: any[];
    incomeSummary: Array<{
      key: string;
      kind: string;
      label: string;
      count: number;
      amount: number;
      currency: string;
    }>;
    expensesSummary: Array<{
      key: string;
      kind: string;
      label: string;
      count: number;
      amount: number;
      currency: string;
    }>;
    expensesDetail: any[];
    includesPlatformIncome: boolean;
    byBranch: Array<{
      branchId: string | null;
      income: number;
      expenses: number;
      balance: number;
    }>;
  }> {
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0, 23, 59, 59, 999);
    const isOperatingCenter = companyId === getStpOperatingCompanyId();

    const [incomeResultRaw, extraIncomeResult, expensesResultRaw, platformItems] =
      await Promise.all([
        this.getMonthIncome(companyId, year, month),
        this.getMonthExtraIncome(companyId, year, month),
        this.getMonthExpenses(companyId, year, month),
        isOperatingCenter
          ? this.getPaidPlatformChargesInRange(startDate, endDate)
          : Promise.resolve([]),
      ]);

    const branchTotals = new Map<string, { income: number; expenses: number }>();
    const bumpBranch = (id: string | null, field: 'income' | 'expenses', amount: number) => {
      const key = id ?? 'none';
      const row = branchTotals.get(key) ?? { income: 0, expenses: 0 };
      row[field] += amount;
      branchTotals.set(key, row);
    };
    for (const payment of incomeResultRaw.payments) {
      bumpBranch(payment.branchId ?? null, 'income', Number(payment.amount || 0));
    }
    for (const expense of expensesResultRaw.expenses) {
      bumpBranch(expense.branchId ?? null, 'expenses', Number(expense.amount || 0));
    }
    const byBranch = [...branchTotals.entries()].map(([key, row]) => ({
      branchId: key === 'none' ? null : key,
      income: row.income,
      expenses: row.expenses,
      balance: row.income - row.expenses,
    }));

    const incomeResult = branchId
      ? {
          total: incomeResultRaw.payments
            .filter((payment) => payment.branchId === branchId)
            .reduce((sum, payment) => sum + Number(payment.amount || 0), 0),
          payments: incomeResultRaw.payments.filter((payment) => payment.branchId === branchId),
        }
      : incomeResultRaw;
    const expensesResult = branchId
      ? {
          total: expensesResultRaw.expenses
            .filter((expense) => expense.branchId === branchId)
            .reduce((sum, expense) => sum + Number(expense.amount || 0), 0),
          expenses: expensesResultRaw.expenses.filter((expense) => expense.branchId === branchId),
        }
      : expensesResultRaw;

    const platformTotal = branchId
      ? 0
      : platformItems.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const extraForTotal = branchId ? { total: 0, items: [] as typeof extraIncomeResult.items } : extraIncomeResult;
    const totalIncome = incomeResult.total + extraForTotal.total + platformTotal;

    // Detalle editable: solo extraordinarios (los pagos de alumno van agrupados).
    const incomeDetail = [...extraForTotal.items].sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
    );

    const incomeSummary = this.buildIncomeSummary(
      incomeResult.payments,
      extraForTotal.items,
      branchId ? [] : platformItems,
    );
    const expensesSummary = this.buildExpenseSummary(expensesResult.expenses);

    const incomeByCurrency: Record<CenterCurrency, number> = {
      ARS: 0,
      USD: 0,
      EUR: 0,
    };
    const expensesByCurrency: Record<CenterCurrency, number> = {
      ARS: 0,
      USD: 0,
      EUR: 0,
    };

    for (const row of incomeSummary) {
      incomeByCurrency[normalizeMoneyCurrency(row.currency)] += Number(
        row.amount || 0,
      );
    }
    for (const row of expensesSummary) {
      expensesByCurrency[normalizeMoneyCurrency(row.currency)] += Number(
        row.amount || 0,
      );
    }
    const balanceByCurrency: Record<CenterCurrency, number> = {
      ARS: incomeByCurrency.ARS - expensesByCurrency.ARS,
      USD: incomeByCurrency.USD - expensesByCurrency.USD,
      EUR: incomeByCurrency.EUR - expensesByCurrency.EUR,
    };

    return {
      income: totalIncome,
      expenses: expensesResult.total,
      balance: totalIncome - expensesResult.total,
      incomeByCurrency,
      expensesByCurrency,
      balanceByCurrency,
      incomeDetail,
      incomeSummary,
      expensesSummary,
      expensesDetail: expensesResult.expenses,
      includesPlatformIncome: isOperatingCenter && !branchId,
      byBranch,
    };
  }

  private static readonly TURNOS_STAFF_ROLES: UserRole[] = [
    UserRole.STP_ADMIN,
    UserRole.DIRECTOR,
    UserRole.TRAINER,
    UserRole.SUB_TRAINER,
    UserRole.SECRETARIA,
  ];

  /** Solo directores asociados a la empresa (mismo criterio estricto que estadísticas). */
  async assertDirectorOfCompany(
    userId: string,
    companyId: string,
    role?: UserRole,
  ): Promise<void> {
    if (role === UserRole.STP_ADMIN) {
      return;
    }
    if (role === UserRole.STP_SALES) {
      if (companyId !== getStpOperatingCompanyId()) {
        throw new ForbiddenException('Ventas solo puede ver las estadísticas del centro STP.');
      }
      return;
    }
    const company = await this.companyRepository.findOne({
      where: { id: companyId },
      relations: ['users'],
    });
    if (!company) {
      throw new NotFoundException('Company not found');
    }
    const ok = company.users.some(
      (u) =>
        u.id === userId &&
        (u.role === UserRole.DIRECTOR || u.role === UserRole.STP_ADMIN),
    );
    if (!ok) {
      throw new ForbiddenException(
        'Only company directors or STP administrators can view gym statistics',
      );
    }
  }

  /** Staff de turnos del centro (incluye SECRETARIA). */
  async assertTurnosStaffOfCompany(callerId: string, companyId: string, role?: UserRole): Promise<void> {
    if (role === UserRole.STP_ADMIN) return;
    const company = await this.companyRepository.findOne({
      where: { id: companyId },
      relations: ['users'],
    });
    if (!company) {
      throw new NotFoundException('Company not found');
    }
    const ok = company.users.some(
      (u) => u.id === callerId && PaymentsService.TURNOS_STAFF_ROLES.includes(u.role),
    );
    if (!ok) {
      throw new ForbiddenException('Solo el staff del centro puede ver el cupo del período');
    }
  }

  /**
   * Detalle de créditos del período para staff (secretaria): KPIs + reservas pendientes
   * (incluye pasadas) con flag overlapsPlanillaDay.
   */
  async getStudentPeriodCredits(userId: string, companyId: string) {
    const detail = await this.periodCreditsService.getDetailForStaff(userId, companyId);
    let canBook = true;
    let canBookReason: CanBookClassReason | undefined;
    let canBookMessage: string | undefined;
    if (detail.subscriptionId) {
      const bookCheck = await this.canUserBookClass(detail.subscriptionId);
      canBook = bookCheck.canBook;
      canBookReason = bookCheck.reason;
      canBookMessage = bookCheck.message;
    } else if (detail.libres <= 0) {
      canBook = false;
      canBookReason = 'PERIOD_LIMIT';
      canBookMessage = CAN_BOOK_CLASS_MESSAGES.PERIOD_LIMIT;
    }
    return {
      ...detail,
      canBook,
      canBookReason,
      canBookMessage,
    };
  }

  /**
   * Métricas mensuales del año:
   * - Alumnos activos: alumnos distintos que tienen >= 1 pago de suscripción con `status=PAID`
   *   y `paidDate` dentro del mes calendario. Deduplicación: 1 alumno cuenta 1 vez por mes.
   * - Suspensiones: no cuenta el alumno en el mes si alguna suspensión activa solapa cualquier día
   *   del mes.
   * - Ingresos: suma de `totalAmount` de pagos `subscription` con `status=PAID` por mes (según paidDate).
   */
  async getMonthlyGymStats(
    companyId: string,
    year: number,
    branchId?: string,
  ): Promise<{
    year: number;
      months: {
      month: number;
      activeStudents: number;
      subscriptionRevenue: number; // cuotas (PaymentConcept.SUBSCRIPTION)
      matriculaRevenue: number; // matrículas (PaymentConcept.MATRICULA)
      totalRevenue: number; // cuotas + matrículas
    }[];
    byBranch: Array<{ branchId: string | null; totalRevenue: number }>;
  }> {
    const yearStart = new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0));
    const yearEnd = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));

    const monthBounds = Array.from({ length: 12 }, (_, monthIdx) => ({
      start: new Date(Date.UTC(year, monthIdx, 1, 0, 0, 0, 0)),
      end: new Date(Date.UTC(year, monthIdx + 1, 0, 23, 59, 59, 999)),
    }));

    type SuspensionRange = { start: Date; end: Date };

    const toUtcDayStart = (d: Date): Date =>
      new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
    const toUtcDayEnd = (d: Date): Date =>
      new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 999));
    const intervalsOverlap = (aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean =>
      aStart.getTime() <= bEnd.getTime() && aEnd.getTime() >= bStart.getTime();

    const payments = await this.paymentRepository
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.user', 'user')
      .where('p.companyId = :companyId', { companyId })
      .andWhere(branchId ? 'p.branchId = :branchId' : '1=1', { branchId })
      .andWhere('p.concept = :concept', { concept: PaymentConcept.SUBSCRIPTION })
      .andWhere('p.status = :status', { status: PaymentStatus.PAID })
      .andWhere('p.paidDate IS NOT NULL')
      .andWhere('p.paidDate >= :yearStart AND p.paidDate <= :yearEnd', { yearStart, yearEnd })
      .getMany();

    const subscriptionRevenueByMonth = Array.from({ length: 12 }, () => 0);
    const matriculaRevenueByMonth = Array.from({ length: 12 }, () => 0);
    const activeSets: Set<string>[] = Array.from({ length: 12 }, () => new Set<string>());

    const userIds = Array.from(
      new Set(payments.map((p) => p.user?.id).filter((id): id is string => Boolean(id))),
    );

    const suspRangesByUserId = new Map<string, SuspensionRange[]>();
    if (userIds.length > 0) {
      const suspensions = await this.suspensionRepository.find({
        where: {
          company: { id: companyId },
          isActive: true,
          user: { id: In(userIds) },
        },
        relations: ['user'],
      });

      for (const s of suspensions) {
        const uid = s.userId ?? s.user?.id;
        if (!uid) continue;

        const sd = new Date(s.startDate);
        const ed = new Date(s.endDate);
        const start = toUtcDayStart(sd);
        const end = toUtcDayEnd(ed);

        const arr = suspRangesByUserId.get(uid) ?? [];
        arr.push({ start, end });
        suspRangesByUserId.set(uid, arr);
      }
    }

    const blockedCacheByUserId = new Map<string, boolean[]>(); // boolean[12]
    const isBlockedInMonth = (userId: string, monthIdx: number): boolean => {
      const cached = blockedCacheByUserId.get(userId);
      if (cached) return cached[monthIdx] ?? false;

      const blocked = Array.from({ length: 12 }, () => false);
      const ranges = suspRangesByUserId.get(userId) ?? [];

      if (ranges.length === 0) {
        blockedCacheByUserId.set(userId, blocked);
        return false;
      }

      for (let mi = 0; mi < 12; mi++) {
        const { start, end } = monthBounds[mi];
        blocked[mi] = ranges.some((r) => intervalsOverlap(start, end, r.start, r.end));
      }

      blockedCacheByUserId.set(userId, blocked);
      return blocked[monthIdx] ?? false;
    };

    for (const p of payments) {
      const userId = p.user?.id;
      if (!userId) continue;
      if (!p.paidDate) continue;

      const pd = new Date(p.paidDate);
      const monthIdx = pd.getUTCMonth();
      if (monthIdx < 0 || monthIdx > 11) continue;

      subscriptionRevenueByMonth[monthIdx] += Number(p.totalAmount || 0);

      if (isBlockedInMonth(userId, monthIdx)) continue;
      activeSets[monthIdx].add(userId);
    }

    // Revenue por matrículas pagadas en el año.
    const matriculaPayments = await this.paymentRepository
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.user', 'user')
      .where('p.companyId = :companyId', { companyId })
      .andWhere(branchId ? 'p.branchId = :branchId' : '1=1', { branchId })
      .andWhere('p.concept = :concept', { concept: PaymentConcept.MATRICULA })
      .andWhere('p.status = :status', { status: PaymentStatus.PAID })
      .andWhere('p.paidDate IS NOT NULL')
      .andWhere('p.paidDate >= :yearStart AND p.paidDate <= :yearEnd', { yearStart, yearEnd })
      .getMany();

    for (const p of matriculaPayments) {
      if (!p.paidDate) continue;
      const monthIdx = new Date(p.paidDate).getUTCMonth();
      if (monthIdx < 0 || monthIdx > 11) continue;
      matriculaRevenueByMonth[monthIdx] += Number(p.totalAmount || 0);
    }

    const months = Array.from({ length: 12 }, (_, i) => {
      const subscriptionRevenue = Math.round(subscriptionRevenueByMonth[i] * 100) / 100;
      const matriculaRevenue = Math.round(matriculaRevenueByMonth[i] * 100) / 100;
      const totalRevenue = Math.round((subscriptionRevenueByMonth[i] + matriculaRevenueByMonth[i]) * 100) / 100;

      return {
        month: i + 1,
        activeStudents: activeSets[i].size,
        subscriptionRevenue,
        matriculaRevenue,
        totalRevenue,
      };
    });

    const revenueByBranch = new Map<string, number>();
    for (const payment of [...payments, ...matriculaPayments]) {
      const key = payment.branchId ?? 'none';
      revenueByBranch.set(key, (revenueByBranch.get(key) ?? 0) + Number(payment.totalAmount || 0));
    }

    return {
      year,
      months,
      byBranch: [...revenueByBranch.entries()].map(([key, totalRevenue]) => ({
        branchId: key === 'none' ? null : key,
        totalRevenue: Math.round(totalRevenue * 100) / 100,
      })),
    };
  }

  async createExpense(companyId: string, createExpenseDto: CreateExpenseDto): Promise<Expense> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!company) {
      throw new NotFoundException('Company not found');
    }

    if (createExpenseDto.fixedExpenseTemplateId) {
      await this.assertFixedExpenseTemplateBelongsToCompany(
        createExpenseDto.fixedExpenseTemplateId,
        companyId,
      );
    }

    if (company.multiBranchEnabled && !createExpenseDto.branchId) {
      throw new BadRequestException('Elegí la sede del gasto');
    }
    await this.assertBranchOfCompany(companyId, createExpenseDto.branchId);

    const expense = this.expenseRepository.create({
      amount: createExpenseDto.amount,
      date: parseCalendarDateInput(createExpenseDto.date),
      description: createExpenseDto.description,
      category: createExpenseDto.category,
      currency: createExpenseDto.currency || resolveCompanyCurrencies(company).defaultCurrency,
      isShared: createExpenseDto.isShared === true,
      branchId: createExpenseDto.branchId ?? null,
      company: { id: companyId },
      ...(createExpenseDto.fixedExpenseTemplateId
        ? { fixedExpenseTemplate: { id: createExpenseDto.fixedExpenseTemplateId } }
        : {}),
    });

    const saved = await this.expenseRepository.save(expense);

    if (createExpenseDto.fixedExpenseTemplateId) {
      await this.syncExpenseToChecklist(
        saved,
        companyId,
        createExpenseDto.fixedExpenseTemplateId,
        createExpenseDto.date,
      );
    }

    return saved;
  }

  async updateExpense(expenseId: string, companyId: string, updateExpenseDto: UpdateExpenseDto): Promise<Expense> {
    const expense = await this.expenseRepository.findOne({
      where: { id: expenseId, company: { id: companyId } },
      relations: ['fixedExpenseTemplate'],
    });
    if (!expense) {
      throw new NotFoundException('Expense not found');
    }

    const previousTemplateId = expense.fixedExpenseTemplate?.id ?? null;
    const previousYearMonth = getYearMonthFromDate(toCalendarDateString(expense.date));

    if (updateExpenseDto.fixedExpenseTemplateId) {
      await this.assertFixedExpenseTemplateBelongsToCompany(
        updateExpenseDto.fixedExpenseTemplateId,
        companyId,
      );
    }

    expense.amount = updateExpenseDto.amount ?? expense.amount;
    expense.date = updateExpenseDto.date ? parseCalendarDateInput(updateExpenseDto.date) : expense.date;
    expense.description = updateExpenseDto.description ?? expense.description;
    expense.category = updateExpenseDto.category ?? expense.category;
    if (updateExpenseDto.currency) expense.currency = updateExpenseDto.currency;

    if (updateExpenseDto.fixedExpenseTemplateId !== undefined) {
      expense.fixedExpenseTemplate = updateExpenseDto.fixedExpenseTemplateId
        ? ({ id: updateExpenseDto.fixedExpenseTemplateId } as FixedExpenseTemplate)
        : null;
    }

    const saved = await this.expenseRepository.save(expense);

    const newTemplateId =
      updateExpenseDto.fixedExpenseTemplateId !== undefined
        ? updateExpenseDto.fixedExpenseTemplateId
        : previousTemplateId;
    const newYearMonth = updateExpenseDto.date
      ? getYearMonthFromDate(updateExpenseDto.date)
      : getYearMonthFromDate(toCalendarDateString(saved.date));

    if (
      previousTemplateId &&
      (previousTemplateId !== newTemplateId ||
        previousYearMonth.year !== newYearMonth.year ||
        previousYearMonth.month !== newYearMonth.month)
    ) {
      await this.clearExpenseChecklistSlot(
        companyId,
        previousTemplateId,
        previousYearMonth.year,
        previousYearMonth.month,
        expenseId,
      );
    }

    if (newTemplateId) {
      await this.syncExpenseToChecklist(
        saved,
        companyId,
        newTemplateId,
        updateExpenseDto.date ?? toCalendarDateString(saved.date),
      );
    }

    return saved;
  }

  async deleteExpense(expenseId: string, companyId: string): Promise<void> {
    const expense = await this.expenseRepository.findOne({
      where: { id: expenseId, company: { id: companyId } },
      relations: ['fixedExpenseTemplate'],
    });
    if (!expense) {
      throw new NotFoundException('Expense not found');
    }

    const templateId = expense.fixedExpenseTemplate?.id;
    const { year, month } = getYearMonthFromDate(toCalendarDateString(expense.date));

    await this.expenseRepository.remove(expense);

    if (templateId) {
      await this.clearExpenseChecklistSlot(companyId, templateId, year, month, expenseId);
    }
  }

  async createExtraIncome(companyId: string, dto: CreateExtraIncomeDto): Promise<ExtraIncome> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!company) {
      throw new NotFoundException('Company not found');
    }
    const extraIncome = this.extraIncomeRepository.create({
      ...dto,
      date: parseCalendarDateInput(dto.date),
      currency: dto.currency || resolveCompanyCurrencies(company).defaultCurrency,
      company: { id: companyId }
    });
    return await this.extraIncomeRepository.save(extraIncome);
  }

  async updateExtraIncome(id: string, companyId: string, dto: UpdateExtraIncomeDto): Promise<ExtraIncome> {
    const extraIncome = await this.extraIncomeRepository.findOne({
      where: { id, company: { id: companyId } }
    });
    if (!extraIncome) {
      throw new NotFoundException('Extra income not found');
    }
    if (dto.amount != null) extraIncome.amount = dto.amount;
    if (dto.date) extraIncome.date = parseCalendarDateInput(dto.date);
    if (dto.description != null) extraIncome.description = dto.description;
    if (dto.category != null) extraIncome.category = dto.category;
    if (dto.concept != null) extraIncome.concept = dto.concept;
    if (dto.currency) extraIncome.currency = dto.currency;
    return await this.extraIncomeRepository.save(extraIncome);
  }

  async deleteExtraIncome(id: string, companyId: string): Promise<void> {
    const extraIncome = await this.extraIncomeRepository.findOne({
      where: { id, company: { id: companyId } }
    });
    if (!extraIncome) {
      throw new NotFoundException('Extra income not found');
    }
    await this.extraIncomeRepository.remove(extraIncome);
  }

  async getYearBalance(companyId: string, year: number): Promise<{
    income: number;
    expenses: number;
    balance: number;
    incomeDetail: any[];
    expensesDetail: any[];
  }> {
    const startDate = new Date(year, 0, 1);
    const endDate = new Date(year, 11, 31, 23, 59, 59, 999);

    const [payments, extraIncomes, expenses] = await Promise.all([
      this.paymentRepository.find({
        where: {
          company: { id: companyId },
          status: PaymentStatus.PAID,
          paidDate: Between(startDate, endDate)
        },
        relations: ['user', 'paymentPlan']
      }),
      this.extraIncomeRepository.find({
        where: {
          company: { id: companyId },
          date: Between(startDate, endDate)
        },
        order: { date: 'DESC' }
      }),
      this.expenseRepository.find({
        where: {
          company: { id: companyId },
          date: Between(startDate, endDate)
        },
        order: { date: 'DESC' }
      })
    ]);

    const incomeFromPayments = payments.reduce((sum, p) => sum + Number(p.totalAmount || 0), 0);
    const incomeFromExtra = extraIncomes.reduce((sum, i) => sum + Number(i.amount || 0), 0);
    const totalIncome = incomeFromPayments + incomeFromExtra;
    const totalExpenses = expenses.reduce((sum, e) => sum + Number(e.amount || 0), 0);
    const { defaultCurrency } = resolveCompanyCurrencies(
      (await this.companyRepository.findOne({ where: { id: companyId } })) ?? undefined,
    );

    const incomeDetail = [
      ...payments.map(p => ({
        id: p.id,
        amount: Number(p.totalAmount),
        date: p.paidDate,
        user: p.user ? `${p.user.name} ${p.user.lastName}` : null,
        planName: p.paymentPlan?.name || null,
        concept: p.concept,
        type: 'cuota' as const,
        currency: normalizeMoneyCurrency(p.paymentPlan?.currency, defaultCurrency)
      })),
      ...extraIncomes.map(i => ({
        id: i.id,
        amount: Number(i.amount),
        date: i.date,
        description: i.description,
        category: i.category,
        concept: i.concept,
        type: 'extraordinario' as const,
        currency: normalizeMoneyCurrency(i.currency)
      }))
    ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    const expensesDetail = expenses.map(e => ({
      id: e.id,
      amount: Number(e.amount),
      date: e.date,
      description: e.description,
      category: e.category,
      currency: normalizeMoneyCurrency(e.currency)
    }));

    return {
      income: totalIncome,
      expenses: totalExpenses,
      balance: totalIncome - totalExpenses,
      incomeDetail,
      expensesDetail
    };
  }

  /**
   * Saldo caja ARS/USD = ingresos - gastos en el rango.
   * Sin año: histórico completo (compatibilidad). Con año: anual; con año+mes: mensual (mismos rangos que balance).
   */
  async getCajaBalances(
    companyId: string,
    year?: number,
    month?: number
  ): Promise<{
    cajaArs: number;
    cajaUsd: number;
    defaultCurrency: CenterCurrency;
    enabledCurrencies: CenterCurrency[];
    byCurrency: Record<CenterCurrency, number>;
  }> {
    let startDate: Date | undefined;
    let endDate: Date | undefined;
    if (year != null && month != null) {
      startDate = new Date(year, month - 1, 1);
      endDate = new Date(year, month, 0, 23, 59, 59, 999);
    } else if (year != null) {
      startDate = new Date(year, 0, 1);
      endDate = new Date(year, 11, 31, 23, 59, 59, 999);
    }

    const paymentWhere: any = {
      company: { id: companyId },
      status: PaymentStatus.PAID
    };
    if (startDate && endDate) {
      paymentWhere.paidDate = Between(startDate, endDate);
    }

    const extraWhere: any = { company: { id: companyId } };
    if (startDate && endDate) {
      extraWhere.date = Between(startDate, endDate);
    }

    const expenseWhere: any = { company: { id: companyId } };
    if (startDate && endDate) {
      expenseWhere.date = Between(startDate, endDate);
    }

    const isOperatingCenter = companyId === getStpOperatingCompanyId();

    const [payments, extraIncomes, expenses, company, platformCharges] =
      await Promise.all([
        this.paymentRepository.find({
          where: paymentWhere,
          relations: ['paymentPlan'],
        }),
        this.extraIncomeRepository.find({ where: extraWhere }),
        this.expenseRepository.find({ where: expenseWhere }),
        this.companyRepository.findOne({ where: { id: companyId } }),
        isOperatingCenter && startDate && endDate
          ? this.getPaidPlatformChargesInRange(startDate, endDate)
          : isOperatingCenter
            ? this.platformChargeRepository.find({
                where: { status: StpPlatformChargeStatus.PAID },
              })
            : Promise.resolve([]),
      ]);

    const { enabledCurrencies, defaultCurrency } = resolveCompanyCurrencies(company ?? undefined);
    const income: Record<CenterCurrency, number> = { ARS: 0, USD: 0, EUR: 0 };
    const expense: Record<CenterCurrency, number> = { ARS: 0, USD: 0, EUR: 0 };

    for (const payment of payments) {
      const currency = normalizeMoneyCurrency(payment.paymentPlan?.currency, defaultCurrency);
      income[currency] += Number(payment.totalAmount || 0);
    }
    for (const item of extraIncomes) {
      income[normalizeMoneyCurrency(item.currency)] += Number(item.amount || 0);
    }
    for (const item of platformCharges) {
      income[normalizeMoneyCurrency(item.currency)] += Number(item.amount || 0);
    }
    for (const item of expenses) {
      expense[normalizeMoneyCurrency(item.currency)] += Number(item.amount || 0);
    }

    const byCurrency: Record<CenterCurrency, number> = {
      ARS: income.ARS - expense.ARS,
      USD: income.USD - expense.USD,
      EUR: income.EUR - expense.EUR,
    };

    return {
      cajaArs: byCurrency.ARS,
      cajaUsd: byCurrency.USD,
      defaultCurrency,
      enabledCurrencies,
      byCurrency,
    };
  }

  // ===== UTILIDADES =====
  async calculateLateFees(): Promise<void> {
    const today = new Date();
    const overduePayments = await this.paymentRepository.find({
      where: {
        status: PaymentStatus.PENDING,
        dueDate: LessThanOrEqual(today)
      },
      relations: ['subscription', 'subscription.paymentPlan']
    });

    for (const payment of overduePayments) {
      const daysLate = Math.floor((today.getTime() - payment.dueDate.getTime()) / (1000 * 60 * 60 * 24));
      const gracePeriod = payment.subscription.paymentPlan.gracePeriodDays || 0;
      
      if (daysLate > gracePeriod) {
        payment.status = PaymentStatus.OVERDUE;
        await this.paymentRepository.save(payment);
      }
    }
  }

  /**
   * Obtiene las cuotas vencidas del centro.
   * 1) Pagos con deuda (pending/overdue, o paid con pendingBalance > 0) cuya dueDate ya pasó.
   * 2) Suscriptores activos sin cuota pendiente: si el fin del período (o el dueDate
   *    posterior del último pago de mensualidad) ya pasó, también figuran.
   */
  async getOverduePayments(companyId: string): Promise<any[]> {
    const toDateOnlyUTC = (date: Date | string): Date => {
      if (typeof date === 'string') {
        const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(date.trim());
        if (match) {
          return new Date(
            Date.UTC(
              Number(match[1]),
              Number(match[2]) - 1,
              Number(match[3]),
            ),
          );
        }
      }
      const d = date instanceof Date ? date : new Date(date);
      return new Date(
        Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
      );
    };

    const addOneMonthUTC = (date: Date): Date => {
      return new Date(
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()),
      );
    };

    const hasOutstandingBalance = (payment: Payment): boolean => {
      if (
        payment.status === PaymentStatus.PENDING ||
        payment.status === PaymentStatus.OVERDUE
      ) {
        return true;
      }
      if (payment.status === PaymentStatus.PAID) {
        return Number(payment.pendingBalance ?? 0) > 0;
      }
      return false;
    };

    /**
     * Fallback si no hay fin de período: un mes después de la fecha de pago.
     * No usa dueDate de esa cuota (puede ser el día de la cuota, no el del plan).
     */
    const inferNextDueFromPaid = (payment: Payment): Date => {
      if (payment.paidDate) {
        return addOneMonthUTC(toDateOnlyUTC(payment.paidDate));
      }
      return addOneMonthUTC(toDateOnlyUTC(payment.dueDate));
    };

    const now = new Date();
    const todayUTC = new Date(
      Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()),
    );

    const [allPayments, activeSubscriptions] = await Promise.all([
      this.paymentRepository.find({
        where: {
          companyId,
        },
        relations: ['user', 'paymentPlan', 'subscription'],
      }),
      this.subscriptionRepository.find({
        where: {
          company: { id: companyId },
          status: SubscriptionStatus.ACTIVE,
        },
        relations: ['user', 'paymentPlan'],
      }),
    ]);

    const latestOutstandingByUser = new Map<string, Payment>();
    const latestPaidByUser = new Map<string, Payment>();

    for (const payment of allPayments) {
      if (!payment.user || !payment.dueDate) continue;
      if (!this.isMonthlySubscriptionConcept(payment.concept)) continue;
      const userId = payment.user.id;

      if (hasOutstandingBalance(payment)) {
        const existing = latestOutstandingByUser.get(userId);
        const paymentDue = toDateOnlyUTC(payment.dueDate);
        if (!existing || paymentDue > toDateOnlyUTC(existing.dueDate)) {
          latestOutstandingByUser.set(userId, payment);
        }
        continue;
      }

      if (payment.status === PaymentStatus.PAID) {
        const existing = latestPaidByUser.get(userId);
        if (!existing) {
          latestPaidByUser.set(userId, payment);
          continue;
        }
        const existingRef = existing.paidDate
          ? toDateOnlyUTC(existing.paidDate)
          : toDateOnlyUTC(existing.dueDate);
        const paymentRef = payment.paidDate
          ? toDateOnlyUTC(payment.paidDate)
          : toDateOnlyUTC(payment.dueDate);
        if (paymentRef >= existingRef) {
          latestPaidByUser.set(userId, payment);
        }
      }
    }

    const candidateUserIds = new Set<string>([
      ...latestOutstandingByUser.keys(),
      ...activeSubscriptions.map((s) => s.user?.id).filter(Boolean) as string[],
    ]);

    const allSuspensions =
      candidateUserIds.size > 0
        ? await this.suspensionRepository.find({
            where: {
              companyId,
              isActive: true,
              userId: In([...candidateUserIds]),
            },
          })
        : [];

    const suspensionsByUserId = new Map<string, SubscriptionSuspension[]>();
    for (const s of allSuspensions) {
      if (!s.userId) continue;
      const list = suspensionsByUserId.get(s.userId) || [];
      list.push(s);
      suspensionsByUserId.set(s.userId, list);
    }

    const isCoveredBySuspension = (userId: string, dueDate: Date): boolean => {
      const userSuspensions = suspensionsByUserId.get(userId) || [];
      return userSuspensions.some((s) => toDateOnlyUTC(s.endDate) >= dueDate);
    };

    const results: any[] = [];
    const usersAlreadyListed = new Set<string>();

    // 1) Cuotas con registro de deuda vencidas
    for (const [userId, payment] of latestOutstandingByUser) {
      const dueDate = toDateOnlyUTC(payment.dueDate);
      if (dueDate >= todayUTC) continue;
      if (isCoveredBySuspension(userId, dueDate)) continue;

      usersAlreadyListed.add(userId);
      results.push({
        id: payment.id,
        amount: payment.amount,
        totalAmount: payment.totalAmount,
        lateFee: payment.lateFee,
        dueDate: payment.dueDate,
        status: payment.status,
        pendingBalance: payment.pendingBalance,
        instalmentNumber: payment.instalmentNumber,
        studentId: userId,
        studentName: `${payment.user.name || ''} ${payment.user.lastName || ''}`.trim(),
        paymentPlanName: payment.paymentPlan?.name,
        subscriptionId: payment.subscription?.id,
        missingInstallment: false,
      });
    }

    // 2) Activos sin cuota pending: vencimiento = fin de período (misma fecha que Atletas).
    // Si el último pago de mensualidad tiene un dueDate posterior (extensión no sincronizada), usar ese.
    for (const subscription of activeSubscriptions) {
      const user = subscription.user;
      if (!user?.id) continue;
      const userId = user.id;
      if (usersAlreadyListed.has(userId)) continue;
      // Si todavía tiene un outstanding futuro (no vencido), no listar como vencido.
      if (latestOutstandingByUser.has(userId)) continue;

      let nextDue: Date | null = null;
      const lastPaid = latestPaidByUser.get(userId);
      if (subscription.periodEndDate) {
        nextDue = toDateOnlyUTC(subscription.periodEndDate);
        if (lastPaid?.dueDate) {
          const paidDue = toDateOnlyUTC(lastPaid.dueDate);
          if (paidDue > nextDue) {
            nextDue = paidDue;
          }
        }
      } else if (lastPaid) {
        nextDue = inferNextDueFromPaid(lastPaid);
      } else if (subscription.periodStartDate) {
        nextDue = addOneMonthUTC(toDateOnlyUTC(subscription.periodStartDate));
      }

      if (!nextDue || nextDue >= todayUTC) continue;
      if (isCoveredBySuspension(userId, nextDue)) continue;

      const planAmount = Number(subscription.paymentPlan?.amount ?? lastPaid?.amount ?? 0);
      usersAlreadyListed.add(userId);
      results.push({
        id: `inferred-${subscription.id}`,
        amount: planAmount,
        totalAmount: planAmount,
        lateFee: 0,
        dueDate: nextDue.toISOString().slice(0, 10),
        status: PaymentStatus.PENDING,
        pendingBalance: null,
        instalmentNumber: null,
        studentId: userId,
        studentName: `${user.name || ''} ${user.lastName || ''}`.trim(),
        paymentPlanName: subscription.paymentPlan?.name,
        subscriptionId: subscription.id,
        missingInstallment: true,
      });
    }

    return results.sort((a, b) => {
      const dateA = new Date(a.dueDate).getTime();
      const dateB = new Date(b.dueDate).getTime();
      return dateA - dateB;
    });
  }

  async getStudentsWithPayments(companyId: string): Promise<any[]> {
    const [subscriptions, allCompanyPayments, company] = await Promise.all([
      this.subscriptionRepository.find({
        where: { company: { id: companyId } },
        relations: [
          'user',
          'paymentPlan',
          'payments',
          'payments.paymentPlan',
        ],
        order: {
          user: { name: 'ASC' }
        }
      }),
      this.paymentRepository.find({
        where: { company: { id: companyId } },
        relations: ['user', 'paymentPlan'],
      }),
      this.companyRepository.findOne({ where: { id: companyId } }),
    ]);
    const { defaultCurrency } = resolveCompanyCurrencies(company ?? undefined);

    const paymentsByUserId = new Map<string, Payment[]>();
    for (const payment of allCompanyPayments) {
      const userId = payment.user?.id;
      if (!userId) continue;
      const list = paymentsByUserId.get(userId);
      if (list) list.push(payment);
      else paymentsByUserId.set(userId, [payment]);
    }

    // Pre-cargar TODAS las suspensiones activas del centro en una sola query
    const allActiveSuspensions = await this.suspensionRepository.find({
      where: { companyId, isActive: true },
    });
    const suspensionsByUserId = new Map<string, typeof allActiveSuspensions>();
    for (const s of allActiveSuspensions) {
      if (!s.userId) continue;
      const list = suspensionsByUserId.get(s.userId);
      if (list) list.push(s);
      else suspensionsByUserId.set(s.userId, [s]);
    }

    const studentsResult = subscriptions.map((subscription) => {
      const subscriptionPayments = subscription.payments ?? [];
      const userAllPayments = subscription.user
        ? paymentsByUserId.get(subscription.user.id) ?? []
        : [];
      const mergedPayments = this.mergePaymentsById(subscriptionPayments, userAllPayments);

      const pendingPayment = subscriptionPayments.find(
        p =>
          (p.status === PaymentStatus.PENDING || p.status === PaymentStatus.OVERDUE)
          && this.isMonthlySubscriptionConcept(p.concept),
      );
      
      const allPayments = mergedPayments
        .map(payment => ({
          id: payment.id,
          amount: payment.amount,
          totalAmount: payment.totalAmount,
          status: payment.status,
          paymentMethod: payment.paymentMethod,
          dueDate: payment.dueDate,
          paidDate: payment.paidDate,
          lateFee: payment.lateFee,
          discount: payment.discount,
          transactionId: payment.transactionId,
          notes: payment.notes,
          instalmentNumber: payment.instalmentNumber,
          concept: payment.concept,
          planName: payment.paymentPlan?.name ?? null,
          currency: normalizeMoneyCurrency(payment.paymentPlan?.currency, defaultCurrency),
          pendingBalance: payment.pendingBalance != null ? Number(payment.pendingBalance) : null,
          sortDate: payment.paidDate || payment.dueDate
        }))
        .sort((a, b) => {
          const dateA = a.sortDate ? new Date(a.sortDate).getTime() : 0;
          const dateB = b.sortDate ? new Date(b.sortDate).getTime() : 0;
          return dateB - dateA;
        });

      const activeSuspensions = subscription.user
        ? (suspensionsByUserId.get(subscription.user.id) || [])
        : [];

      const paymentsWithSuspension = allPayments.map(payment => {
        let isSuspended = false;
        const paymentDate = payment.paidDate || payment.dueDate;
        
        if (paymentDate && activeSuspensions.length > 0) {
          const date = new Date(paymentDate);
          isSuspended = activeSuspensions.some(suspension => {
            const startDate = new Date(suspension.startDate);
            const endDate = new Date(suspension.endDate);
            return date >= startDate && date <= endDate;
          });
        }

        return {
          id: payment.id,
          amount: payment.amount,
          totalAmount: payment.totalAmount,
          status: payment.status,
          paymentMethod: payment.paymentMethod,
          dueDate: payment.dueDate,
          paidDate: payment.paidDate,
          lateFee: payment.lateFee,
          discount: payment.discount,
          transactionId: payment.transactionId,
          notes: payment.notes,
          instalmentNumber: payment.instalmentNumber,
          concept: payment.concept,
          planName: payment.planName,
          currency: payment.currency,
          pendingBalance: payment.pendingBalance != null ? Number(payment.pendingBalance) : null,
          isOverdue: payment.dueDate
            ? new Date(payment.dueDate) < new Date()
              && (payment.status === PaymentStatus.PENDING || payment.status === PaymentStatus.OVERDUE)
              && !isSuspended
            : false,
          isSuspended: isSuspended
        };
      });

      return {
        studentId: subscription.user.id,
        studentName: `${subscription.user.name} ${subscription.user.lastName}`,
        studentEmail: subscription.user.email,
        studentPhone: subscription.user.phoneNumber,
        subscriptionId: subscription.id,
        planName: subscription.paymentPlan.name,
        planPrice: subscription.paymentPlan.amount,
        subscriptionStatus: subscription.status,
        periodStartDate: subscription.periodStartDate,
        periodEndDate: subscription.periodEndDate,
        classesUsed: subscription.classesUsedThisPeriod,
        classesRemaining: subscription.classesRemainingThisPeriod,
        maxClasses: subscription.paymentPlan.maxClassesPerPeriod,
        pendingPayment: (() => {
          if (!pendingPayment) return null;
          const isSuspended = paymentsWithSuspension.find(p => p.id === pendingPayment.id)?.isSuspended || false;
          const isOverdue = pendingPayment.dueDate
            ? new Date(pendingPayment.dueDate) < new Date() && !isSuspended
            : false;
          return {
            id: pendingPayment.id,
            amount: pendingPayment.amount,
            dueDate: pendingPayment.dueDate,
            lateFee: pendingPayment.lateFee,
            isOverdue,
            isSuspended,
          };
        })(),
        payments: paymentsWithSuspension,
        activeSuspensions: activeSuspensions.map(suspension => ({
          id: suspension.id,
          startDate: suspension.startDate,
          endDate: suspension.endDate,
          reason: suspension.reason,
          notes: suspension.notes
        })),
        totalPayments: subscription.payments.length,
        paidPayments: subscription.payments.filter(p => p.status === PaymentStatus.PAID).length
      };
    });

    const standaloneMatriculas = await this.paymentRepository.find({
      where: {
        company: { id: companyId },
        subscription: IsNull(),
      },
      relations: ['user', 'paymentPlan']
    });

    const studentById = new Map<string, any>(studentsResult.map(s => [s.studentId, s]));

    for (const payment of standaloneMatriculas) {
      const user = payment.user;
      if (!user) continue;

      const paymentItem = {
        id: payment.id,
        amount: payment.amount,
        totalAmount: payment.totalAmount,
        status: payment.status,
        paymentMethod: payment.paymentMethod,
        dueDate: payment.dueDate,
        paidDate: payment.paidDate,
        lateFee: payment.lateFee,
        discount: payment.discount,
        transactionId: payment.transactionId,
        notes: payment.notes,
        instalmentNumber: payment.instalmentNumber,
        concept: payment.concept,
        planName: payment.paymentPlan?.name ?? 'Matrícula',
        currency: normalizeMoneyCurrency(payment.paymentPlan?.currency, defaultCurrency),
        pendingBalance: payment.pendingBalance != null ? Number(payment.pendingBalance) : null,
        isOverdue: payment.dueDate ? new Date(payment.dueDate) < new Date() && payment.status === PaymentStatus.PENDING : false,
        isSuspended: false
      };

      const existing = studentById.get(user.id);
      if (existing) {
        const alreadyListed = (existing.payments ?? []).some(
          (p: { id: string }) => p.id === payment.id,
        );
        if (alreadyListed) {
          continue;
        }
        existing.payments.push(paymentItem);
        existing.payments.sort((a: any, b: any) => {
          const dateA = (a.paidDate || a.dueDate) ? new Date(a.paidDate || a.dueDate).getTime() : 0;
          const dateB = (b.paidDate || b.dueDate) ? new Date(b.paidDate || b.dueDate).getTime() : 0;
          return dateB - dateA;
        });
        existing.totalPayments = (existing.totalPayments ?? 0) + 1;
        if (payment.status === PaymentStatus.PAID) {
          existing.paidPayments = (existing.paidPayments ?? 0) + 1;
        }
      } else {
        const pendingPayment = payment.status === PaymentStatus.PENDING ? payment : null;
        const newStudent = {
          studentId: user.id,
          studentName: `${user.name ?? ''} ${user.lastName ?? ''}`.trim() || '—',
          studentEmail: user.email ?? null,
          studentPhone: user.phoneNumber ?? null,
          subscriptionId: null,
          planName: payment.paymentPlan?.name ?? 'Matrícula',
          planPrice: null,
          subscriptionStatus: null,
          periodStartDate: null,
          periodEndDate: null,
          classesUsed: null,
          classesRemaining: null,
          maxClasses: null,
          pendingPayment: pendingPayment ? {
            id: pendingPayment.id,
            amount: pendingPayment.amount,
            dueDate: pendingPayment.dueDate,
            lateFee: pendingPayment.lateFee,
            isOverdue: pendingPayment.dueDate ? new Date(pendingPayment.dueDate) < new Date() : false,
            isSuspended: false
          } : null,
          payments: [paymentItem],
          activeSuspensions: [],
          totalPayments: 1,
          paidPayments: payment.status === PaymentStatus.PAID ? 1 : 0
        };
        studentsResult.push(newStudent);
        studentById.set(user.id, newStudent);
      }
    }

    return studentsResult;
  }

  private applyPaymentPlanToSubscription(
    subscription: UserPaymentSubscription,
    plan: PaymentPlan,
  ): void {
    subscription.paymentPlan = plan;
    subscription.paymentPlanId = plan.id;
  }

  private resolveWeeklyClassAllowance(
    paidPlan: PaymentPlan | null | undefined,
    subscription: UserPaymentSubscription | null | undefined,
  ): number {
    return paidPlan?.classesPerWeek ?? subscription?.paymentPlan?.classesPerWeek ?? 0;
  }

  /**
   * Si el último pago PAID tiene otro plan que la suscripción, alinea el FK y los cupos.
   * Cubre desfasajes viejos (pago 3x / suscripción 2x).
   */
  private async syncSubscriptionPlanFromPaidAccess(
    subscription: UserPaymentSubscription,
    paidPlan: PaymentPlan | null | undefined,
  ): Promise<UserPaymentSubscription> {
    if (!paidPlan?.id) return subscription;
    const currentPlanId = subscription.paymentPlanId ?? subscription.paymentPlan?.id;
    if (currentPlanId === paidPlan.id) return subscription;

    this.applyPaymentPlanToSubscription(subscription, paidPlan);
    const usedWeek = subscription.classesUsedThisWeek ?? 0;
    const usedPeriod = subscription.classesUsedThisPeriod ?? 0;
    subscription.classesRemainingThisWeek = Math.max(0, (paidPlan.classesPerWeek ?? 0) - usedWeek);
    subscription.classesRemainingThisPeriod = Math.max(0, (paidPlan.maxClassesPerPeriod ?? 0) - usedPeriod);
    await this.subscriptionRepository.update(subscription.id, {
      paymentPlanId: paidPlan.id,
      classesRemainingThisWeek: subscription.classesRemainingThisWeek,
      classesRemainingThisPeriod: subscription.classesRemainingThisPeriod,
    });
    this.logger.log(
      `syncSubscriptionPlanFromPaidAccess -> subscription=${subscription.id} plan ${currentPlanId} -> ${paidPlan.id}`,
    );
    return subscription;
  }

  /**
   * Reinicia los períodos y contadores mensuales de una suscripción
   * @param paymentDate Fecha del pago (opcional, por defecto hoy)
   */
  private async resetMonthlyPeriod(subscription: UserPaymentSubscription, newPaymentPlan?: PaymentPlan, paymentDate?: Date): Promise<UserPaymentSubscription> {
    // Usar la fecha del pago si se proporciona, sino usar hoy
    const today = paymentDate ? new Date(paymentDate) : new Date();
    today.setHours(0, 0, 0, 0);
    this.logger.log(`resetMonthlyPeriod -> using paymentDate=${today.toISOString()}`);

    // Si se proporciona un nuevo plan, actualizarlo
    let paymentPlanToUse = subscription.paymentPlan;
    if (newPaymentPlan) {
      paymentPlanToUse = newPaymentPlan;
      this.applyPaymentPlanToSubscription(subscription, newPaymentPlan);
    }

    // Asegurarse de que paymentPlan esté cargado
    if (!paymentPlanToUse) {
      const subscriptionWithPlan = await this.subscriptionRepository.findOne({
        where: { id: subscription.id },
        relations: ['paymentPlan']
      });
      if (subscriptionWithPlan && subscriptionWithPlan.paymentPlan) {
        paymentPlanToUse = subscriptionWithPlan.paymentPlan;
        subscription.paymentPlan = subscriptionWithPlan.paymentPlan;
      } else {
        throw new BadRequestException('Payment plan not found for subscription');
      }
    }

    // Período desde la fecha del pago: el período empieza ese día y vence el mismo día del mes siguiente.
    // Ej: pago 23 feb → vencimiento 23 mar, 12 clases en ese rango.
    const newPeriodStartDate = new Date(today);
    const newPeriodEndDate = new Date(today.getFullYear(), today.getMonth() + 1, today.getDate());

    // Actualizar períodos
    subscription.periodStartDate = newPeriodStartDate;
    subscription.periodEndDate = newPeriodEndDate;
    subscription.nextBillingDate = newPeriodEndDate;

    // Reiniciar contadores mensuales
    subscription.classesUsedThisPeriod = 0;
    subscription.classesRemainingThisPeriod = paymentPlanToUse.maxClassesPerPeriod;

    // Actualizar contadores semanales según reservas reales de esta semana
    const saved = await this.subscriptionRepository.save(subscription);
    if (paymentPlanToUse?.id) {
      await this.subscriptionRepository.update(saved.id, { paymentPlanId: paymentPlanToUse.id });
      saved.paymentPlanId = paymentPlanToUse.id;
      saved.paymentPlan = paymentPlanToUse;
    }
    const refreshed = await this.renewWeeklyCounters(saved);
    return refreshed ?? saved;
  }

  /**
   * Verifica si una suscripción necesita reiniciar su período mensual
   */
  private needsMonthlyReset(subscription: UserPaymentSubscription): boolean {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const periodEnd = new Date(subscription.periodEndDate);
    periodEnd.setHours(0, 0, 0, 0);

    // Si el período ya terminó, necesita reiniciar
    return today > periodEnd;
  }

  // ===== PAGO COMPLETO (SUSCRIPCIÓN + PAGO) =====
  async completePayment(completePaymentDto: CompletePaymentDto): Promise<{ subscription: UserPaymentSubscription; payment: Payment; reservationsGenerated?: boolean }> {
    const { paymentId: completedPaymentId, userId, paymentPlanId, companyId, amount, paymentMethod, discount, transactionId, notes, startDate, paidDate, keepPending, pendingBalance: dtoPendingBalance, applyLateFee } = completePaymentDto;

    // Completar un pago específico por ID (ej. matrícula u otro pago ya creado)
    if (completedPaymentId) {
      return this.completePaymentById(completePaymentDto, completedPaymentId);
    }

    // Usar la fecha del pago proporcionada (parseada como día en UTC para evitar desfase) o la fecha actual
    const paymentDate = paidDate ? this.parseDateOnlyAsNoonUTC(paidDate) : new Date();
    this.logger.log(`completePayment -> paymentDate=${paymentDate.toISOString()}, paidDate from DTO=${paidDate || 'not provided'}`);

    // 1. Obtener el nuevo plan de pago
    const newPaymentPlan = await this.paymentPlanRepository.findOne({
      where: { id: paymentPlanId },
      relations: ['company']
    });

    if (!newPaymentPlan) {
      throw new NotFoundException('Payment plan not found');
    }

    // Verificar que el plan pertenece a la empresa
    if (newPaymentPlan.company.id !== companyId) {
      throw new BadRequestException('Payment plan does not belong to this company');
    }

    // 2. Buscar cualquier suscripción activa del usuario en esta empresa
    let existingSubscription = await this.subscriptionRepository.findOne({
      where: {
        user: { id: userId },
        company: { id: companyId },
        status: SubscriptionStatus.ACTIVE
      },
      relations: ['user', 'paymentPlan', 'company', 'payments']
    });

    let subscription: UserPaymentSubscription;
    let planChanged = false;
    let needsReset = false;

    if (existingSubscription) {
      // Verificar si el plan cambió
      planChanged = existingSubscription.paymentPlan.id !== paymentPlanId;

      // Verificar si necesita reiniciar el período mensual
      needsReset = this.needsMonthlyReset(existingSubscription);

      // Siempre reiniciar el período cuando se paga una nueva cuota mensual
      // Esto asegura que cada pago mensual reinicie los contadores
      // Pasar la fecha del pago para calcular el período correctamente
      subscription = await this.resetMonthlyPeriod(
        existingSubscription,
        planChanged ? newPaymentPlan : undefined,
        paymentDate,
      );
    } else {
      // Si no existe suscripción activa, crear una nueva
      // Usar la fecha del pago como startDate si no se proporciona otra fecha
      const subscriptionStartDate = startDate || paymentDate.toISOString().split('T')[0];
      const createSubscriptionDto: CreateSubscriptionDto = {
        userId,
        paymentPlanId,
        startDate: subscriptionStartDate,
        autoRenew: true
      };

      subscription = await this.createSubscription(companyId, createSubscriptionDto);
    }

    // 3. Recargar la suscripción para obtener los valores actualizados después del reinicio
    subscription = await this.subscriptionRepository.findOne({
      where: { id: subscription.id },
      relations: ['user', 'paymentPlan', 'company']
    });
    if (!subscription) {
      throw new NotFoundException('Subscription not found');
    }

    // 4. Completar una cuota mensual (crear una si no hay pendiente de suscripción).
    // Nunca reutilizar un pendiente de matrícula u otro concepto.
    let pendingPayment = await this.findPendingMonthlyPayment(subscription.id);
    if (!pendingPayment) {
      pendingPayment = await this.generateMonthlyPayment(subscription);
    }

    if (!pendingPayment) {
      throw new BadRequestException('No pending payments found for this subscription');
    }

    const planForPayment = subscription.paymentPlan ?? newPaymentPlan;
    if (planForPayment?.id) {
      pendingPayment.paymentPlan = { id: planForPayment.id } as PaymentPlan;
    }

    const lateFee = this.resolveAppliedLateFee({
      applyLateFee,
      amount: Number(amount),
      concept: pendingPayment.concept,
      lateFeePercentage: subscription.paymentPlan?.lateFeePercentage,
    });

    // Actualizar el pago — si keepPending=true se deja como PENDING (el alumno viene pero paga después)
    if (!keepPending) {
      // Usar el monto enviado en el DTO (permite editar manualmente en el formulario)
      pendingPayment.amount = Number(amount);
      pendingPayment.status = PaymentStatus.PAID;
      pendingPayment.paymentMethod = paymentMethod;
      pendingPayment.paidDate = paymentDate;
      // Vencimiento = mismo día del mes siguiente al pago (ej: 19/2 → 19/3)
      pendingPayment.dueDate = new Date(
        paymentDate.getFullYear(),
        paymentDate.getMonth() + 1,
        paymentDate.getDate()
      );
      pendingPayment.lateFee = lateFee;
      pendingPayment.discount = discount || 0;
      pendingPayment.totalAmount = pendingPayment.amount + pendingPayment.lateFee - (discount || 0);
      pendingPayment.transactionId = transactionId;
      pendingPayment.notes = notes;
      const pb = dtoPendingBalance != null ? Number(dtoPendingBalance) : 0;
      pendingPayment.pendingBalance = pb > 0 ? pb : null;
    } else {
      // Solo guardar notas y monto actualizado; dejar estado PENDING
      if (notes) pendingPayment.notes = notes;
    }

    const payment = await this.paymentRepository.save(pendingPayment);

    // Solo la mensualidad activa la suscripción y genera clases.
    if (!this.isMonthlySubscriptionConcept(payment.concept)) {
      return { subscription, payment };
    }

    // Marcar cuota como pagada
    subscription.paidInstallments = 1;
    subscription.pendingInstallments = 0;
    subscription.status = SubscriptionStatus.ACTIVE;
    await this.subscriptionRepository.save(subscription);

    // Generar reservas automáticamente basadas en reservas recurrentes activas
    // Implementar la lógica directamente aquí para evitar dependencia circular
    try {
      this.logger.log(`completePayment -> starting reservation generation for userId=${userId}, companyId=${companyId}, subscriptionId=${subscription.id}`);
      
      // Obtener repositorio de reservas recurrentes usando el manager de la suscripción
      const athleteScheduleRepository = this.subscriptionRepository.manager.getRepository(AthleteSchedule);
      const reservationRepository = this.subscriptionRepository.manager.getRepository(Reservation);

      // Buscar todas las reservas recurrentes activas del usuario para esa empresa
      const activeAthleteSchedules = await athleteScheduleRepository.find({
        where: {
          user: { id: userId },
          company: { id: companyId },
          status: ScheduleStatus.ACTIVE
        },
        relations: ['user', 'company']
      });

      this.logger.log(`completePayment -> found ${activeAthleteSchedules.length} active athlete schedules for user=${userId}`);

      if (activeAthleteSchedules.length === 0) {
        this.logger.log(`completePayment -> no active recurring reservations for user=${userId}, companyId=${companyId}`);
        return {
          subscription,
          payment,
          reservationsGenerated: false
        };
      }

      // Obtener todos los repositorios necesarios usando el manager
      const timeSlotRepository = this.subscriptionRepository.manager.getRepository(TimeSlot);
      const classUsageRepository = this.subscriptionRepository.manager.getRepository(ClassUsage);
      const scheduleConfigRepository = this.subscriptionRepository.manager.getRepository(ScheduleConfig);
      const { ScheduleResource } = await import('../../entities/schedule-resource.entity');
      const scheduleResourceRepository = this.subscriptionRepository.manager.getRepository(ScheduleResource);
      const scheduleExceptionRepository = this.subscriptionRepository.manager.getRepository(ScheduleException);
      const timeSlotGenerationRepository = this.subscriptionRepository.manager.getRepository(TimeSlotGeneration);
      const waitlistRepository = this.subscriptionRepository.manager.getRepository(WaitlistReservation);
      
      // Obtener AvailableClass y su repositorio
      const { AvailableClass } = await import('../../entities/available-class.entity');
      const availableClassRepository = this.subscriptionRepository.manager.getRepository(AvailableClass);
      
      // Obtener AthleteInvitation y su repositorio
      const { AthleteInvitation } = await import('../../entities/athlete-invitation.entity');
      const athleteInvitationRepository = this.subscriptionRepository.manager.getRepository(AthleteInvitation);
      const sessionRepository = this.subscriptionRepository.manager.getRepository(STPSessionInstance);
      
      // Obtener ReservationsService usando import dinámico
      const { ReservationsService } = await import('../reservation/reservation.service');
      
      // Crear instancia del servicio con todas las dependencias necesarias
      const reservationsService = new ReservationsService(
        reservationRepository,
        timeSlotRepository,
        this.companyRepository,
        scheduleConfigRepository,
        scheduleResourceRepository,
        scheduleExceptionRepository,
        timeSlotGenerationRepository,
        athleteScheduleRepository,
        this.subscriptionRepository,
        classUsageRepository,
        this.paymentRepository,
        waitlistRepository,
        availableClassRepository,
        athleteInvitationRepository,
        sessionRepository,
        this // paymentsService - pasar this como referencia
      );
      
      this.logger.log(`completePayment -> calling generateReservationsFromRecurringOnPayment for ${activeAthleteSchedules.length} athlete schedules`);
      
      // Usar periodStartDate de la suscripción como inicio (no la fecha de pago)
      // Esto asegura que si el alumno se atrasó en pagar, su fecha de inicio no se corra
      const periodStartDate = new Date(subscription.periodStartDate);
      periodStartDate.setHours(0, 0, 0, 0);
      const periodEndDate = new Date(subscription.periodEndDate);
      periodEndDate.setHours(23, 59, 59, 999);
      
      this.logger.log(`completePayment -> periodStartDate=${periodStartDate.toISOString()}, periodEndDate=${periodEndDate.toISOString()}`);
      
      const result = await reservationsService.generateReservationsFromRecurringOnPayment(
        userId,
        companyId,
        subscription.id,
        periodStartDate,
        periodEndDate,
        payment.id
      );
      
      this.logger.log(`completePayment -> reservations generated: ${result.createdReservations} created, ${result.skippedDates.length} skipped, ${result.errors.length} errors for subscription=${subscription.id}`);
      
      if (result.errors.length > 0) {
        this.logger.warn(`completePayment -> errors during reservation generation: ${result.errors.join('; ')}`);
      }
      return {
        subscription,
        payment,
        reservationsGenerated: (result.createdReservations ?? 0) > 0
      };
      // Notificación por email a profesores (clases disponibles) desactivada
    } catch (error) {
      // No fallar el pago si hay error en generación de reservas (solo loggear)
      this.logger.error(`completePayment -> error generating reservations: ${error?.message}`, error?.stack);
      this.logger.error(`completePayment -> error stack: ${error?.stack}`);
    }

    return {
      subscription,
      payment,
      reservationsGenerated: false
    };
  }

  /**
   * Completa un pago específico por ID (ej. matrícula). Si el concepto es MATRICULA no activa suscripción ni genera clases.
   * Si el pago no tiene suscripción (matrícula de alumno nuevo), solo se marca como pagado.
   */
  private async completePaymentById(dto: CompletePaymentDto, paymentId: string): Promise<{ subscription: UserPaymentSubscription | null; payment: Payment; reservationsGenerated?: boolean }> {
    const payment = await this.paymentRepository.findOne({
      where: { id: paymentId },
      relations: ['subscription', 'subscription.user', 'subscription.company', 'subscription.paymentPlan', 'paymentPlan', 'user', 'company']
    });
    if (!payment) throw new NotFoundException('Payment not found');
    // Validar por user/company del pago (funciona con o sin suscripción)
    const paymentUserId = payment.subscription ? payment.subscription.user.id : (payment as any).user?.id;
    const paymentCompanyId = payment.subscription ? payment.subscription.company.id : (payment as any).company?.id;
    if (!paymentUserId || !paymentCompanyId || paymentUserId !== dto.userId || paymentCompanyId !== dto.companyId) {
      throw new BadRequestException('Payment does not belong to this user and company');
    }
    if (payment.status !== PaymentStatus.PENDING && payment.status !== PaymentStatus.OVERDUE) {
      throw new BadRequestException('Payment is not pending');
    }

    const paymentDate = dto.paidDate ? this.parseDateOnlyAsNoonUTC(dto.paidDate) : new Date();
    // Usar el monto enviado en el DTO (permite editar manualmente en el formulario)
    const amountToUse = dto.amount !== undefined && dto.amount !== null ? Number(dto.amount) : Number(payment.amount);
    payment.amount = amountToUse;

    const lateFee = this.resolveAppliedLateFee({
      applyLateFee: dto.applyLateFee,
      amount: amountToUse,
      concept: payment.concept,
      lateFeePercentage: payment.subscription?.paymentPlan?.lateFeePercentage,
    });
    payment.status = PaymentStatus.PAID;
    payment.paymentMethod = dto.paymentMethod;
    payment.paidDate = paymentDate;
    // Vencimiento = mismo día del mes siguiente al pago (solo para pagos de suscripción)
    if (payment.subscription) {
      payment.dueDate = new Date(
        paymentDate.getFullYear(),
        paymentDate.getMonth() + 1,
        paymentDate.getDate()
      );
    }
    payment.lateFee = lateFee;
    payment.discount = dto.discount ?? 0;
    payment.totalAmount = Number(payment.amount) + payment.lateFee - (dto.discount ?? 0);
    payment.transactionId = dto.transactionId ?? payment.transactionId;
    payment.notes = dto.notes ?? payment.notes;
    const pbById = dto.pendingBalance != null ? Number(dto.pendingBalance) : 0;
    payment.pendingBalance = pbById > 0 ? pbById : null;
    const savedPayment = await this.paymentRepository.save(payment);

    // Solo la mensualidad cambia el plan, reinicia créditos y regenera turnos.
    if (!this.isMonthlySubscriptionConcept(savedPayment.concept) || !payment.subscription) {
      return { subscription: payment.subscription ?? null, payment: savedPayment, reservationsGenerated: false };
    }

    let subscription = payment.subscription;
    const userId = subscription.user.id;
    const companyId = subscription.company.id;

    let planForReset: PaymentPlan | undefined;
    if (dto.paymentPlanId && dto.paymentPlanId !== subscription.paymentPlan?.id) {
      const dtoPlan = await this.paymentPlanRepository.findOne({
        where: { id: dto.paymentPlanId },
        relations: ['company'],
      });
      if (dtoPlan && dtoPlan.company?.id === companyId) {
        planForReset = dtoPlan;
        payment.paymentPlan = dtoPlan;
        await this.paymentRepository
          .createQueryBuilder()
          .update(Payment)
          .set({ paymentPlan: { id: dtoPlan.id } })
          .where('id = :id', { id: savedPayment.id })
          .execute();
      }
    } else if (
      payment.paymentPlan?.id
      && payment.paymentPlan.id !== (subscription.paymentPlanId ?? subscription.paymentPlan?.id)
    ) {
      planForReset = payment.paymentPlan;
    }

    // Reiniciar el período mensual con la fecha del pago (igual que completePayment)
    subscription = await this.resetMonthlyPeriod(subscription, planForReset, paymentDate);

    subscription.paidInstallments = 1;
    subscription.pendingInstallments = 0;
    subscription.status = SubscriptionStatus.ACTIVE;
    await this.subscriptionRepository.save(subscription);

    try {
      this.logger.log(`completePaymentById -> starting reservation generation for paymentId=${paymentId}`);
      const athleteScheduleRepository = this.subscriptionRepository.manager.getRepository(AthleteSchedule);
      const reservationRepository = this.subscriptionRepository.manager.getRepository(Reservation);
      const activeAthleteSchedules = await athleteScheduleRepository.find({
        where: { user: { id: userId }, company: { id: companyId }, status: ScheduleStatus.ACTIVE },
        relations: ['user', 'company']
      });
      if (activeAthleteSchedules.length === 0) {
        return { subscription, payment: savedPayment, reservationsGenerated: false };
      }
      const timeSlotRepository = this.subscriptionRepository.manager.getRepository(TimeSlot);
      const classUsageRepository = this.subscriptionRepository.manager.getRepository(ClassUsage);
      const scheduleConfigRepository = this.subscriptionRepository.manager.getRepository(ScheduleConfig);
      const { ScheduleResource } = await import('../../entities/schedule-resource.entity');
      const scheduleResourceRepository = this.subscriptionRepository.manager.getRepository(ScheduleResource);
      const scheduleExceptionRepository = this.subscriptionRepository.manager.getRepository(ScheduleException);
      const timeSlotGenerationRepository = this.subscriptionRepository.manager.getRepository(TimeSlotGeneration);
      const waitlistRepository = this.subscriptionRepository.manager.getRepository(WaitlistReservation);
      const { AvailableClass } = await import('../../entities/available-class.entity');
      const availableClassRepository = this.subscriptionRepository.manager.getRepository(AvailableClass);
      const { AthleteInvitation } = await import('../../entities/athlete-invitation.entity');
      const athleteInvitationRepository = this.subscriptionRepository.manager.getRepository(AthleteInvitation);
      const sessionRepository = this.subscriptionRepository.manager.getRepository(STPSessionInstance);
      const { ReservationsService } = await import('../reservation/reservation.service');
      const reservationsService = new ReservationsService(
        reservationRepository, timeSlotRepository, this.companyRepository,
        scheduleConfigRepository, scheduleResourceRepository, scheduleExceptionRepository, timeSlotGenerationRepository,
        athleteScheduleRepository, this.subscriptionRepository, classUsageRepository,
        this.paymentRepository, waitlistRepository, availableClassRepository, athleteInvitationRepository,
        sessionRepository, this
      );
      const periodStartDate = new Date(subscription.periodStartDate);
      periodStartDate.setHours(0, 0, 0, 0);
      const periodEndDate = new Date(subscription.periodEndDate);
      periodEndDate.setHours(23, 59, 59, 999);
      const result = await reservationsService.generateReservationsFromRecurringOnPayment(
        userId, companyId, subscription.id, periodStartDate, periodEndDate, savedPayment.id
      );
      return { subscription, payment: savedPayment, reservationsGenerated: (result.createdReservations ?? 0) > 0 };
      // Notificación por email a profesores (clases disponibles) desactivada
    } catch (error) {
      this.logger.error(`completePaymentById -> error generating reservations: ${error?.message}`);
    }
    return { subscription, payment: savedPayment, reservationsGenerated: false };
  }

  // ===== GESTIÓN DE PAGOS INDIVIDUALES =====
  /**
   * Crea un pago manual. Solo el concepto mensualidad cambia el plan y genera clases.
   * Para un alumno nuevo puede no haber subscriptionId.
   */
  async createPayment(companyId: string, createPaymentDto: CreatePaymentDto): Promise<Payment> {
    const [user, company] = await Promise.all([
      this.userRepository.findOne({ where: { id: createPaymentDto.userId } }),
      this.companyRepository.findOne({ where: { id: companyId } })
    ]);
    if (!user) throw new NotFoundException('User not found');
    if (!company || company.id !== companyId) throw new NotFoundException('Company not found');

    const dueDate = createPaymentDto.dueDate ? this.parseDateOnlyAsNoonUTC(createPaymentDto.dueDate) : new Date();
    const amount = Number(createPaymentDto.amount);
    const concept = createPaymentDto.concept ?? PaymentConcept.SUBSCRIPTION;
    const ledgerOnly = !this.isMonthlySubscriptionConcept(concept);

    let paymentPlanId: string;
    let subscriptionId: string | null = null;
    let subscriptionPlanId: string | null = null;

    if (createPaymentDto.subscriptionId) {
      const subscription = await this.subscriptionRepository.findOne({
        where: { id: createPaymentDto.subscriptionId },
        relations: ['paymentPlan', 'user', 'company']
      });
      if (!subscription) throw new NotFoundException('Subscription not found');
      if (subscription.user.id !== createPaymentDto.userId || subscription.company.id !== companyId) {
        throw new BadRequestException('Subscription does not belong to this user and company');
      }
      subscriptionId = subscription.id;
      subscriptionPlanId = subscription.paymentPlan?.id ?? null;
    }

    // Cualquier concepto que no sea mensualidad guarda el plan elegido en el pago, sin reemplazar el de la suscripción.
    const requestedPlanId = ledgerOnly
      ? (createPaymentDto.paymentPlanId ?? subscriptionPlanId)
      : (subscriptionId ? subscriptionPlanId : createPaymentDto.paymentPlanId);

    if (!requestedPlanId) {
      throw new BadRequestException('paymentPlanId is required when there is no subscription (e.g. enrollment fee for new student)');
    }

    if (ledgerOnly || !subscriptionId) {
      const plan = await this.paymentPlanRepository.findOne({
        where: { id: requestedPlanId },
        relations: ['company']
      });
      if (!plan || plan.company.id !== companyId) {
        throw new BadRequestException('Payment plan not found or does not belong to this company');
      }
      paymentPlanId = plan.id;
    } else {
      paymentPlanId = requestedPlanId;
    }

    const branchId = await this.resolveHomeBranchId(companyId, createPaymentDto.userId);

    const payment = this.paymentRepository.create({
      amount,
      totalAmount: amount,
      lateFee: 0,
      discount: 0,
      status: PaymentStatus.PENDING,
      dueDate,
      instalmentNumber: 1,
      concept,
      notes: createPaymentDto.notes ?? null,
      user: { id: createPaymentDto.userId },
      company: { id: companyId },
      branchId,
      paymentPlan: { id: paymentPlanId },
      ...(subscriptionId ? { subscription: { id: subscriptionId } } : { subscription: null })
    });

    return await this.paymentRepository.save(payment);
  }

  async updatePayment(paymentId: string, updatePaymentDto: UpdatePaymentDto): Promise<Payment> {
    const payment = await this.paymentRepository.findOne({
      where: { id: paymentId },
      relations: ['subscription', 'user', 'company', 'paymentPlan']
    });

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    const dueDateExplicit = updatePaymentDto.dueDate !== undefined;
    const paidDateExplicit = updatePaymentDto.paidDate !== undefined;
    const becamePaid =
      updatePaymentDto.status === PaymentStatus.PAID
      && payment.status !== PaymentStatus.PAID;

    // Actualizar campos si se proporcionan
    if (updatePaymentDto.amount !== undefined) {
      // Asegurar que amount sea un número
      payment.amount = Number(updatePaymentDto.amount);
    }
    if (updatePaymentDto.lateFee !== undefined) {
      // Asegurar que lateFee sea un número
      payment.lateFee = Number(updatePaymentDto.lateFee);
    }
    if (updatePaymentDto.discount !== undefined) {
      // Asegurar que discount sea un número
      payment.discount = Number(updatePaymentDto.discount);
    }
    if (updatePaymentDto.status !== undefined) {
      payment.status = updatePaymentDto.status;
    }
    if (updatePaymentDto.paymentMethod !== undefined) {
      payment.paymentMethod = updatePaymentDto.paymentMethod;
    }
    if (updatePaymentDto.concept !== undefined) {
      payment.concept = updatePaymentDto.concept;
    }
    if (updatePaymentDto.transactionId !== undefined) {
      payment.transactionId = updatePaymentDto.transactionId;
    }
    if (updatePaymentDto.notes !== undefined) {
      payment.notes = updatePaymentDto.notes;
    }
    if (dueDateExplicit) {
      payment.dueDate = this.parseDateOnlyAsNoonUTC(String(updatePaymentDto.dueDate));
    }
    if (paidDateExplicit) {
      payment.paidDate = this.parseDateOnlyAsNoonUTC(updatePaymentDto.paidDate);
    }
    if (updatePaymentDto.pendingBalance !== undefined) {
      const pb = updatePaymentDto.pendingBalance != null ? Number(updatePaymentDto.pendingBalance) : 0;
      payment.pendingBalance = pb > 0 ? pb : null;
    }

    // Recalcular totalAmount si se modificó amount, lateFee o discount
    if (updatePaymentDto.amount !== undefined || 
        updatePaymentDto.lateFee !== undefined || 
        updatePaymentDto.discount !== undefined) {
      // Convertir explícitamente a números para evitar problemas con decimales
      // Asegurar que todos los valores sean números, incluso los existentes de la BD
      const amount = parseFloat(String(payment.amount || 0)) || 0;
      const lateFee = parseFloat(String(payment.lateFee || 0)) || 0;
      const discount = parseFloat(String(payment.discount || 0)) || 0;
      
      // Calcular totalAmount como suma de números
      payment.totalAmount = parseFloat((amount + lateFee - discount).toFixed(2));
    }

    const isPaid = payment.status === PaymentStatus.PAID;
    const isSubscriptionConcept =
      payment.concept === PaymentConcept.SUBSCRIPTION || !payment.concept;

    // Mensualidad pagada: vencimiento del plan = dueDate.
    // Si no lo mandan explícito y cambió la fecha de pago (o pasó a pagado), recalcular +1 mes.
    if (
      isPaid
      && isSubscriptionConcept
      && payment.paidDate
      && !dueDateExplicit
      && (paidDateExplicit || becamePaid)
    ) {
      const nextDue = this.addOneCalendarMonth(payment.paidDate);
      if (nextDue) {
        payment.dueDate = this.parseDateOnlyAsNoonUTC(this.formatLocalYmd(nextDue));
      }
    }

    const saved = await this.paymentRepository.save(payment);

    // Alinear período de la suscripción con el último pago PAID de mensualidad.
    if (isPaid && isSubscriptionConcept && payment.subscription?.id && payment.dueDate) {
      await this.syncSubscriptionPeriodFromPayment(payment);
    }

    return saved;
  }

  /**
   * Si este pago es el último PAID de suscripción, actualiza periodStart/End de la suscripción.
   */
  private async syncSubscriptionPeriodFromPayment(payment: Payment): Promise<void> {
    const subscriptionId = payment.subscription?.id;
    if (!subscriptionId || !payment.dueDate) return;

    const subscription = await this.subscriptionRepository.findOne({
      where: { id: subscriptionId },
      relations: ['payments'],
    });
    if (!subscription) return;

    const lastPaid = this.findLastPaidSubscriptionPayment(subscription.payments ?? [payment]);
    if (!lastPaid || lastPaid.id !== payment.id) return;

    const periodStart = this.toCalendarDate(payment.paidDate) ?? this.toCalendarDate(subscription.periodStartDate);
    const periodEnd = this.toCalendarEndOfDay(payment.dueDate);
    if (!periodStart || !periodEnd) return;

    subscription.periodStartDate = periodStart;
    subscription.periodEndDate = periodEnd;
    subscription.nextBillingDate = periodEnd;
    await this.subscriptionRepository.save(subscription);
  }

  async deletePayment(paymentId: string): Promise<{ message: string; cancelledReservations?: number; subscriptionCancelled?: boolean }> {
    // Validar que paymentId sea un UUID válido
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(paymentId)) {
      throw new BadRequestException('Invalid payment ID format');
    }

    // Obtener el payment con solo los campos necesarios usando query builder
    const payment = await this.paymentRepository
      .createQueryBuilder('payment')
      .select(['payment.id', 'payment.status', 'payment.paidDate', 'payment.subscriptionId'])
      .where('payment.id = :id', { id: paymentId })
      .getOne();

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    // Obtener subscriptionId directamente del campo subscriptionId
    const subscriptionId = (payment as any).subscriptionId;
    let cancelledReservationsCount = 0;
    let subscriptionCancelled = false;

    // Si el pago está pagado, cancelar todas las reservas del período correspondiente
    if (payment.status === PaymentStatus.PAID && payment.paidDate && subscriptionId && uuidRegex.test(subscriptionId)) {
      // Recargar la suscripción con todas las relaciones necesarias
      const subscription = await this.subscriptionRepository.findOne({
        where: { id: subscriptionId },
        relations: ['user', 'company']
      });

      if (!subscription || !subscription.user || !subscription.user.id) {
        throw new BadRequestException('Subscription or user not found');
      }
      
      // Calcular el período del pago (30 días desde paidDate)
      const paymentDate = new Date(payment.paidDate);
      paymentDate.setHours(0, 0, 0, 0);
      
      const periodStart = new Date(paymentDate);
      const periodEnd = new Date(paymentDate);
      periodEnd.setDate(periodEnd.getDate() + 30);
      periodEnd.setHours(23, 59, 59, 999);

      // Buscar todas las reservas del usuario en este período
      const reservations = await this.reservationRepository.find({
        where: {
          user: { id: subscription.user.id },
        },
        relations: ['timeSlot', 'user']
      });

      // Filtrar reservas que estén dentro del período del pago eliminado
      const reservationsInPeriod = reservations.filter(reservation => {
        const reservationDate = new Date(reservation.timeSlot.date);
        reservationDate.setHours(0, 0, 0, 0);
        return reservationDate >= periodStart && reservationDate <= periodEnd;
      });

      // Eliminar las reservas y actualizar contadores de timeSlots
      for (const reservation of reservationsInPeriod) {
        // Decrementar contador del timeSlot
        const timeSlot = await this.timeSlotRepository.findOne({
          where: { id: reservation.timeSlot.id }
        });
        
        if (timeSlot) {
          timeSlot.reservedCount = Math.max(0, timeSlot.reservedCount - 1);
          await this.timeSlotRepository.save(timeSlot);
        }

        // Eliminar la reserva
        await this.reservationRepository.remove(reservation);
        cancelledReservationsCount++;
      }
    }

    // Si la suscripción existe, verificar si tiene otros pagos pagados ANTES de eliminar
    if (subscriptionId && uuidRegex.test(subscriptionId)) {
      // Buscar otros pagos pagados de esta suscripción (excluyendo el que vamos a eliminar)
      const otherPaidPayments = await this.paymentRepository.find({
        where: {
          subscription: { id: subscriptionId },
          status: PaymentStatus.PAID
        }
      });

      // Filtrar el payment que vamos a eliminar
      const hasOtherPaidPayments = otherPaidPayments.some(
        p => p.id !== paymentId
      );

      // Si no hay otros pagos pagados, cancelar la suscripción
      if (!hasOtherPaidPayments) {
        const subscription = await this.subscriptionRepository.findOne({
          where: { id: subscriptionId }
        });

        if (subscription) {
          subscription.status = SubscriptionStatus.CANCELLED;
          await this.subscriptionRepository.save(subscription);
          subscriptionCancelled = true;
        }
      }
    }

    // Desvincular available_classes que referencian este pago (evita violación de FK al borrar)
    const { AvailableClass } = await import('../../entities/available-class.entity');
    const availableClassRepository = this.paymentRepository.manager.getRepository(AvailableClass);
    await availableClassRepository
      .createQueryBuilder()
      .update(AvailableClass)
      .set({ payment: null as any })
      .where('paymentId = :paymentId', { paymentId })
      .execute();

    // Eliminar el pago usando el ID
    await this.paymentRepository.delete(paymentId);

    return { 
      message: 'Payment deleted successfully',
      cancelledReservations: cancelledReservationsCount,
      subscriptionCancelled: subscriptionCancelled
    };
  }

  /** Solo la cuota mensual reinicia plan, créditos y turnos. Pagos viejos sin concept cuentan como cuota. */
  private isMonthlySubscriptionConcept(concept?: PaymentConcept | string | null): boolean {
    return concept == null || concept === PaymentConcept.SUBSCRIPTION;
  }

  /** Recargo por mora: solo si el entrenador lo confirma. Nunca se aplica a matrícula ni otros conceptos. */
  private resolveAppliedLateFee(options: {
    applyLateFee?: boolean;
    amount: number;
    concept?: PaymentConcept | string | null;
    lateFeePercentage?: number | string | null;
  }): number {
    if (!options.applyLateFee) return 0;
    if (!this.isMonthlySubscriptionConcept(options.concept)) return 0;
    const amount = Number(options.amount);
    const percentage = Number(options.lateFeePercentage);
    if (!(amount > 0) || !(percentage > 0)) return 0;
    return parseFloat(((amount * percentage) / 100).toFixed(2));
  }

  private async findPendingMonthlyPayment(subscriptionId: string): Promise<Payment | null> {
    const pendingPayments = await this.paymentRepository.find({
      where: {
        subscription: { id: subscriptionId },
        status: In([PaymentStatus.PENDING, PaymentStatus.OVERDUE]),
      },
      order: { dueDate: 'DESC' },
    });
    return pendingPayments.find((p) => this.isMonthlySubscriptionConcept(p.concept)) ?? null;
  }

  /** Une pagos de suscripción con pagos directos (p. ej. matrícula sin subscriptionId), sin duplicar por id. */
  private mergePaymentsById(primary: Payment[], secondary: Payment[]): Payment[] {
    const byId = new Map<string, Payment>();
    for (const payment of primary) {
      byId.set(payment.id, payment);
    }
    for (const payment of secondary) {
      if (!byId.has(payment.id)) {
        byId.set(payment.id, payment);
      }
    }
    return Array.from(byId.values());
  }

  /** Normaliza a fecha calendario local (YYYY-MM-DD) sin desfase de zona horaria. */
  private toCalendarDate(value: Date | string | null | undefined): Date | null {
    if (!value) return null;
    if (value instanceof Date) {
      return new Date(value.getFullYear(), value.getMonth(), value.getDate(), 0, 0, 0, 0);
    }
    const datePart = String(value).split('T')[0];
    const parts = datePart.split('-').map(Number);
    if (parts.length !== 3 || parts.some(n => Number.isNaN(n))) return null;
    return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0);
  }

  private toCalendarEndOfDay(value: Date | string | null | undefined): Date | null {
    const date = this.toCalendarDate(value);
    if (!date) return null;
    date.setHours(23, 59, 59, 999);
    return date;
  }

  /** Día calendario local YYYY-MM-DD, sin hora (evita que 23:59 AR se serialice como el día siguiente en UTC). */
  private toApiCalendarDate(value: Date | string | null | undefined): string | null {
    const date = this.toCalendarDate(value);
    return date ? this.formatLocalYmd(date) : null;
  }

  private addOneCalendarMonth(value: Date | string): Date | null {
    const start = this.toCalendarDate(value);
    if (!start) return null;
    return new Date(start.getFullYear(), start.getMonth() + 1, start.getDate(), 23, 59, 59, 999);
  }

  /** Último pago PAID de suscripción (excluye matrícula y otros conceptos). */
  private findLastPaidSubscriptionPayment(payments: Payment[]): Payment | null {
    return [...payments]
      .filter(
        p =>
          p.status === PaymentStatus.PAID
          && p.paidDate
          && (p.concept === PaymentConcept.SUBSCRIPTION || !p.concept),
      )
      .sort(
        (a, b) => new Date(b.paidDate!).getTime() - new Date(a.paidDate!).getTime(),
      )[0] ?? null;
  }

  /**
   * Determina si el atleta tiene acceso por período pagado vigente,
   * basado en el último pago PAID y la fecha de vencimiento.
   */
  private resolvePaidPeriodAccess(
    subscription: UserPaymentSubscription | null,
    payments: Payment[],
    referenceDate: Date = new Date(),
  ): {
    hasActiveSubscription: boolean;
    lastPaidPayment: Payment | null;
    periodStartDate: Date | null;
    periodEndDate: Date | null;
    plan: PaymentPlan | null;
  } {
    const today = this.toCalendarDate(referenceDate);

    const lastPaidPayment = this.findLastPaidSubscriptionPayment(payments);
    if (!lastPaidPayment) {
      return {
        hasActiveSubscription: false,
        lastPaidPayment: null,
        periodStartDate: null,
        periodEndDate: null,
        plan: subscription?.paymentPlan ?? null,
      };
    }

    const periodStartDate =
      this.toCalendarDate(lastPaidPayment.paidDate)
      ?? this.toCalendarDate(subscription?.periodStartDate);

    // El último pago PAID manda sobre subscription.periodEndDate (puede estar desactualizado).
    const periodEndDate =
      this.toCalendarEndOfDay(lastPaidPayment.dueDate)
      ?? this.toCalendarEndOfDay(subscription?.periodEndDate)
      ?? (lastPaidPayment.paidDate ? this.addOneCalendarMonth(lastPaidPayment.paidDate) : null);

    const hasActiveSubscription =
      today !== null && periodEndDate !== null && today.getTime() <= periodEndDate.getTime();
    const plan = lastPaidPayment.paymentPlan ?? subscription?.paymentPlan ?? null;

    return {
      hasActiveSubscription,
      lastPaidPayment,
      periodStartDate,
      periodEndDate,
      plan,
    };
  }

  /**
   * Parsea una fecha solo-día (YYYY-MM-DD) como mediodía UTC para que el día no cambie al guardar/recuperar en ninguna zona horaria.
   */
  private parseDateOnlyAsNoonUTC(dateString: string): Date {
    const datePart = typeof dateString === 'string' ? dateString.split('T')[0] : '';
    const parts = datePart.split('-');
    if (parts.length === 3) {
      const y = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10) - 1;
      const d = parseInt(parts[2], 10);
      if (!Number.isNaN(y) && !Number.isNaN(m) && !Number.isNaN(d)) {
        return new Date(Date.UTC(y, m, d, 12, 0, 0, 0));
      }
    }
    return new Date(dateString);
  }

  // ===== GESTIÓN DE SUSPENSIONES TEMPORALES =====
  // Función auxiliar para parsear fechas sin problemas de zona horaria
  private parseDateWithoutTimeZone(dateString: string): Date {
    // Si viene en formato YYYY-MM-DD, parsearlo directamente sin zona horaria
    const parts = dateString.split('-');
    if (parts.length === 3) {
      const year = parseInt(parts[0], 10);
      const month = parseInt(parts[1], 10) - 1; // Los meses en JS son 0-indexed
      const day = parseInt(parts[2], 10);
      return new Date(year, month, day);
    }
    // Si viene en otro formato, usar el constructor normal
    return new Date(dateString);
  }

  async createSuspension(createSuspensionDto: CreateSuspensionDto): Promise<SubscriptionSuspension> {
    const [user, company] = await Promise.all([
      this.userRepository.findOne({ where: { id: createSuspensionDto.userId } }),
      this.companyRepository.findOne({ where: { id: createSuspensionDto.companyId } })
    ]);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!company) {
      throw new NotFoundException('Company not found');
    }

    const startDate = this.parseDateWithoutTimeZone(createSuspensionDto.startDate);
    const endDate = this.parseDateWithoutTimeZone(createSuspensionDto.endDate);

    if (startDate >= endDate) {
      throw new BadRequestException('End date must be after start date');
    }

    // Verificar que no haya otra suspensión activa en el mismo período para este alumno en este centro
    const existingSuspensions = await this.suspensionRepository.find({
      where: {
        user: { id: createSuspensionDto.userId },
        company: { id: createSuspensionDto.companyId },
        isActive: true,
      }
    });

    // Verificar si hay solapamiento de fechas
    const hasOverlap = existingSuspensions.some(existingSuspension => {
      // Las fechas de la BD ya vienen como Date, solo necesitamos compararlas
      const existingStart = existingSuspension.startDate instanceof Date 
        ? existingSuspension.startDate 
        : new Date(existingSuspension.startDate);
      const existingEnd = existingSuspension.endDate instanceof Date 
        ? existingSuspension.endDate 
        : new Date(existingSuspension.endDate);
      return !(endDate < existingStart || startDate > existingEnd);
    });

    if (hasOverlap) {
      throw new BadRequestException('There is already an active suspension for this period');
    }

    // Obtener la suscripción activa del alumno (si existe)
    const activeSubscription = await this.subscriptionRepository.findOne({
      where: {
        user: { id: createSuspensionDto.userId },
        company: { id: createSuspensionDto.companyId },
        status: SubscriptionStatus.ACTIVE
      }
    });

    const suspension = this.suspensionRepository.create({
      startDate,
      endDate,
      reason: createSuspensionDto.reason,
      notes: createSuspensionDto.notes,
      subscription: activeSubscription ? { id: activeSubscription.id } : null,
      user: { id: createSuspensionDto.userId },
      company: { id: createSuspensionDto.companyId },
      isActive: true
    });

    return await this.suspensionRepository.save(suspension);
  }

  async getSuspensions(userId: string, companyId: string): Promise<SubscriptionSuspension[]> {
    return await this.suspensionRepository.find({
      where: { 
        user: { id: userId },
        company: { id: companyId }
      },
      relations: ['user', 'company', 'subscription'],
      order: { startDate: 'DESC' }
    });
  }

  async getSuspensionsByCompany(companyId: string): Promise<SubscriptionSuspension[]> {
    return await this.suspensionRepository.find({
      where: { company: { id: companyId } },
      relations: ['user', 'company'],
      order: { startDate: 'DESC' }
    });
  }

  async getActiveSuspension(subscriptionId: string, date?: Date): Promise<SubscriptionSuspension | null> {
    const checkDate = date || new Date();
    
    return await this.suspensionRepository.findOne({
      where: {
        subscription: { id: subscriptionId },
        isActive: true,
      }
    });

    // Verificar si la fecha está dentro del rango de suspensión
    // (esto se puede hacer en la consulta, pero por ahora lo hacemos manualmente)
  }

  async updateSuspension(suspensionId: string, updateSuspensionDto: UpdateSuspensionDto): Promise<SubscriptionSuspension> {
    const suspension = await this.suspensionRepository.findOne({
      where: { id: suspensionId },
      relations: ['user', 'company']
    });

    if (!suspension) {
      throw new NotFoundException('Suspension not found');
    }

    // Actualizar campos si se proporcionan
    if (updateSuspensionDto.startDate !== undefined) {
      const startDate = this.parseDateWithoutTimeZone(updateSuspensionDto.startDate);
      suspension.startDate = startDate;
    }

    if (updateSuspensionDto.endDate !== undefined) {
      const endDate = this.parseDateWithoutTimeZone(updateSuspensionDto.endDate);
      suspension.endDate = endDate;
    }

    if (updateSuspensionDto.reason !== undefined) {
      suspension.reason = updateSuspensionDto.reason;
    }

    if (updateSuspensionDto.notes !== undefined) {
      suspension.notes = updateSuspensionDto.notes;
    }

    if (updateSuspensionDto.isActive !== undefined) {
      suspension.isActive = updateSuspensionDto.isActive;
    }

    // Validar fechas si ambas fueron actualizadas
    if (updateSuspensionDto.startDate !== undefined || updateSuspensionDto.endDate !== undefined) {
      if (suspension.startDate >= suspension.endDate) {
        throw new BadRequestException('End date must be after start date');
      }
    }

    return await this.suspensionRepository.save(suspension);
  }

  async deleteSuspension(suspensionId: string): Promise<{ message: string }> {
    const suspension = await this.suspensionRepository.findOne({
      where: { id: suspensionId }
    });

    if (!suspension) {
      throw new NotFoundException('Suspension not found');
    }

    await this.suspensionRepository.remove(suspension);

    return { message: 'Suspension deleted successfully' };
  }

  // ===== OBTENER PLAN Y PAGOS DEL ALUMNO =====
  async getStudentPlanAndPayments(userId: string, companyId: string): Promise<any> {
    const [allSuspensions, directPayments] = await Promise.all([
      this.suspensionRepository.find({
        where: { userId, companyId },
        order: { startDate: 'DESC' },
      }),
      this.paymentRepository.find({
        where: { user: { id: userId }, company: { id: companyId } },
        relations: ['paymentPlan', 'subscription'],
        order: { dueDate: 'DESC' },
      }),
    ]);

    const lastPaidPayment = this.findLastPaidSubscriptionPayment(directPayments);
    const lastPaidSubscriptionId = lastPaidPayment?.subscription?.id ?? null;

    let subscription: UserPaymentSubscription | null = null;
    if (lastPaidSubscriptionId) {
      subscription = await this.subscriptionRepository.findOne({
        where: { id: lastPaidSubscriptionId },
        relations: ['user', 'paymentPlan', 'company', 'payments'],
      });
    }

    if (!subscription) {
      subscription = await this.subscriptionRepository.findOne({
        where: { user: { id: userId }, company: { id: companyId } },
        relations: ['user', 'paymentPlan', 'company', 'payments'],
        order: { startDate: 'DESC' },
      });
    }

    const paidPeriodAccess = this.resolvePaidPeriodAccess(subscription, directPayments);
    const hasActiveSubscription = paidPeriodAccess.hasActiveSubscription;

    let updatedSubscription = subscription;
    let expiredClasses: any[] = [];
    if (hasActiveSubscription && subscription) {
      updatedSubscription = await this.syncSubscriptionPlanFromPaidAccess(
        subscription,
        paidPeriodAccess.plan,
      );
      const credits = await this.syncActiveSubscriptionCredits(userId, companyId);
      if (credits) {
        updatedSubscription.classesUsedThisPeriod = credits.consumidas;
        updatedSubscription.classesRemainingThisPeriod = credits.libres;
      }
      updatedSubscription = await this.renewWeeklyCounters(updatedSubscription);
      expiredClasses = await this.getExpiredClasses(updatedSubscription);
    }

    const subscriptionPaymentList =
      hasActiveSubscription && updatedSubscription ? updatedSubscription.payments ?? [] : [];

    // Incluir matrículas (y otros pagos sin subscriptionId) aunque haya suscripción activa
    const rawPayments =
      hasActiveSubscription && updatedSubscription
        ? this.mergePaymentsById(subscriptionPaymentList, directPayments)
        : directPayments;

    const allPayments = (rawPayments || [])
      .map(payment => ({
        id: payment.id,
        amount: payment.amount,
        totalAmount: payment.totalAmount,
        status: payment.status,
        paymentMethod: payment.paymentMethod,
        dueDate: payment.dueDate,
        paidDate: payment.paidDate,
        lateFee: payment.lateFee,
        discount: payment.discount,
        transactionId: payment.transactionId,
        notes: payment.notes,
        instalmentNumber: payment.instalmentNumber,
        concept: payment.concept,
        planName: payment.paymentPlan?.name ?? null,
        sortDate: payment.paidDate || payment.dueDate,
      }))
      .sort((a, b) => {
        const dateA = a.sortDate ? new Date(a.sortDate).getTime() : 0;
        const dateB = b.sortDate ? new Date(b.sortDate).getTime() : 0;
        return dateB - dateA;
      });

    const paymentsWithSuspensionRaw = allPayments.map(payment => {
      let isSuspended = false;
      const paymentDate = payment.paidDate || payment.dueDate;

      if (paymentDate && allSuspensions.length > 0) {
        const date = new Date(paymentDate);
        isSuspended = allSuspensions.some(suspension => {
          if (!suspension.isActive) return false;
          const startDate = new Date(suspension.startDate);
          const endDate = new Date(suspension.endDate);
          return date >= startDate && date <= endDate;
        });
      }

      return {
        ...payment,
        isOverdue: payment.dueDate
          ? new Date(payment.dueDate) < new Date()
            && (payment.status === PaymentStatus.PENDING || payment.status === PaymentStatus.OVERDUE)
            && !isSuspended
          : false,
        isSuspended,
      };
    });

    const paymentsWithSuspension = Array.from(
      paymentsWithSuspensionRaw.reduce((byId, payment) => {
        if (payment.id && !byId.has(payment.id)) {
          byId.set(payment.id, payment);
        }
        return byId;
      }, new Map<string, typeof paymentsWithSuspensionRaw[0]>()).values(),
    );

    const pendingPaymentSource = hasActiveSubscription ? subscriptionPaymentList : directPayments;
    const pendingPayment = pendingPaymentSource?.find(
      p =>
        (p.status === PaymentStatus.PENDING || p.status === PaymentStatus.OVERDUE)
        && this.isMonthlySubscriptionConcept(p.concept),
    ) ?? null;

    const plan = paidPeriodAccess.plan ?? updatedSubscription?.paymentPlan ?? null;

    const subscriptionInfo = hasActiveSubscription && updatedSubscription ? (() => {
      const currentWeekEnd = new Date(updatedSubscription.weekStartDate);
      currentWeekEnd.setDate(currentWeekEnd.getDate() + 6);
      return {
        id: updatedSubscription.id,
        status: updatedSubscription.status,
        periodStartDate: this.toApiCalendarDate(paidPeriodAccess.periodStartDate ?? updatedSubscription.periodStartDate),
        periodEndDate: this.toApiCalendarDate(paidPeriodAccess.periodEndDate ?? updatedSubscription.periodEndDate),
        nextBillingDate: updatedSubscription.nextBillingDate,
        classesUsedThisPeriod: updatedSubscription.classesUsedThisPeriod,
        classesRemainingThisPeriod: updatedSubscription.classesRemainingThisPeriod,
        autoRenew: updatedSubscription.autoRenew,
        weekStartDate: updatedSubscription.weekStartDate,
        weekEndDate: currentWeekEnd.toISOString().split('T')[0],
        classesUsedThisWeek: updatedSubscription.classesUsedThisWeek,
        classesRemainingThisWeek: updatedSubscription.classesRemainingThisWeek,
        classesAllowedPerWeek: this.resolveWeeklyClassAllowance(plan, updatedSubscription),
      };
    })() : (subscription || paidPeriodAccess.lastPaidPayment ? {
      id: subscription?.id ?? null,
      status: subscription?.status ?? null,
      periodStartDate: this.toApiCalendarDate(paidPeriodAccess.periodStartDate ?? subscription?.periodStartDate),
      periodEndDate: this.toApiCalendarDate(paidPeriodAccess.periodEndDate ?? subscription?.periodEndDate),
      nextBillingDate: subscription?.nextBillingDate ?? null,
    } : null);

    return {
      subscription: subscriptionInfo,
      plan: plan ? {
        id: plan.id,
        name: plan.name,
        description: plan.description,
        amount: plan.amount,
        classesPerWeek: plan.classesPerWeek,
        enforceWeeklyLimit: plan.enforceWeeklyLimit !== false,
        maxClassesPerPeriod: plan.maxClassesPerPeriod,
        frequencyDays: plan.frequencyDays,
        gracePeriodDays: plan.gracePeriodDays,
        lateFeePercentage: plan.lateFeePercentage,
        allowClassRollover: plan.allowClassRollover,
        maxRolloverClasses: plan.maxRolloverClasses,
      } : null,
      payments: paymentsWithSuspension,
      pendingPayment: (() => {
        if (!pendingPayment) return null;
        const isSuspended = paymentsWithSuspension.find(p => p.id === pendingPayment.id)?.isSuspended || false;
        const isOverdue = pendingPayment.dueDate
          ? new Date(pendingPayment.dueDate) < new Date() && !isSuspended
          : false;
        return {
          id: pendingPayment.id,
          amount: pendingPayment.amount,
          totalAmount: pendingPayment.totalAmount,
          dueDate: pendingPayment.dueDate,
          lateFee: pendingPayment.lateFee,
          discount: pendingPayment.discount,
          concept: pendingPayment.concept,
          pendingBalance: pendingPayment.pendingBalance != null ? Number(pendingPayment.pendingBalance) : null,
          isOverdue,
          isSuspended,
        };
      })(),
      suspensions: allSuspensions.map(suspension => ({
        id: suspension.id,
        startDate: suspension.startDate,
        endDate: suspension.endDate,
        reason: suspension.reason,
        notes: suspension.notes,
        isActive: suspension.isActive,
      })),
      expiredClasses,
      statistics: {
        totalPayments: paymentsWithSuspension.length,
        paidPayments: paymentsWithSuspension.filter(p => p.status === PaymentStatus.PAID).length,
        pendingPayments: paymentsWithSuspension.filter(p => p.status === PaymentStatus.PENDING).length,
        overduePayments: paymentsWithSuspension.filter(p =>
          (p.status === PaymentStatus.PENDING || p.status === PaymentStatus.OVERDUE)
          && p.dueDate && new Date(p.dueDate) < new Date()
        ).length,
        totalExpiredClasses: expiredClasses.reduce((sum, week) => sum + week.classesExpired, 0),
      },
      hasActiveSubscription,
    };
  }

  // Verificar si un pago está en un período de suspensión
  private async isPaymentInSuspension(payment: Payment): Promise<boolean> {
    if (!payment.dueDate || !payment.user || !payment.company) {
      return false;
    }

    const suspensions = await this.suspensionRepository.find({
      where: {
        user: { id: payment.user.id },
        company: { id: payment.company.id },
        isActive: true
      }
    });

    const paymentDate = new Date(payment.dueDate);
    
    return suspensions.some(suspension => {
      const startDate = new Date(suspension.startDate);
      const endDate = new Date(suspension.endDate);
      return paymentDate >= startDate && paymentDate <= endDate;
    });
  }

  // ===== GASTOS FIJOS =====

  private async assertFixedExpenseTemplateBelongsToCompany(
    templateId: string,
    companyId: string,
  ): Promise<FixedExpenseTemplate> {
    const template = await this.fixedExpenseTemplateRepository.findOne({
      where: { id: templateId, company: { id: companyId }, isActive: true },
    });
    if (!template) {
      throw new NotFoundException('Fixed expense template not found');
    }
    return template;
  }

  private async syncExpenseToChecklist(
    expense: Expense,
    companyId: string,
    templateId: string,
    calendarDate?: string,
  ): Promise<void> {
    const { year, month } = getYearMonthFromDate(
      calendarDate ?? toCalendarDateString(expense.date),
    );
    let statusRow = await this.fixedExpenseMonthStatusRepository.findOne({
      where: {
        company: { id: companyId },
        template: { id: templateId },
        year,
        month,
      },
    });

    if (!statusRow) {
      statusRow = this.fixedExpenseMonthStatusRepository.create({
        company: { id: companyId },
        template: { id: templateId },
        year,
        month,
      });
    }

    statusRow.status = FixedExpenseMonthStatusValue.PAID;
    statusRow.source = FixedExpenseMonthSource.EXPENSE;
    statusRow.expense = expense;
    statusRow.note = null;
    await this.fixedExpenseMonthStatusRepository.save(statusRow);
  }

  private async clearExpenseChecklistSlot(
    companyId: string,
    templateId: string,
    year: number,
    month: number,
    expenseId: string,
  ): Promise<void> {
    const monthStart = new Date(year, month - 1, 1);
    const monthEnd = new Date(year, month, 0, 23, 59, 59, 999);
    const remaining = await this.expenseRepository.find({
      where: {
        company: { id: companyId },
        fixedExpenseTemplate: { id: templateId },
        date: Between(monthStart, monthEnd),
        id: Not(expenseId),
      },
      order: { date: 'DESC' },
    });

    const statusRow = await this.fixedExpenseMonthStatusRepository.findOne({
      where: {
        company: { id: companyId },
        template: { id: templateId },
        year,
        month,
      },
      relations: ['expense'],
    });

    if (remaining.length > 0) {
      if (!statusRow) {
        await this.syncExpenseToChecklist(remaining[0], companyId, templateId);
        return;
      }
      statusRow.status = FixedExpenseMonthStatusValue.PAID;
      statusRow.source = FixedExpenseMonthSource.EXPENSE;
      statusRow.expense = remaining[0];
      statusRow.note = null;
      await this.fixedExpenseMonthStatusRepository.save(statusRow);
      return;
    }

    if (!statusRow) return;

    if (statusRow.source === FixedExpenseMonthSource.EXPENSE && statusRow.expense?.id === expenseId) {
      await this.fixedExpenseMonthStatusRepository.remove(statusRow);
      return;
    }

    if (statusRow.expense?.id === expenseId) {
      statusRow.expense = null;
      if (statusRow.source === FixedExpenseMonthSource.EXPENSE) {
        statusRow.status = FixedExpenseMonthStatusValue.PENDING;
        statusRow.source = null;
      }
      await this.fixedExpenseMonthStatusRepository.save(statusRow);
    }
  }

  async getFixedExpenseTemplates(companyId: string): Promise<FixedExpenseTemplate[]> {
    return this.fixedExpenseTemplateRepository.find({
      where: { company: { id: companyId }, isActive: true },
      order: { sortOrder: 'ASC', name: 'ASC' },
    });
  }

  async createFixedExpenseTemplate(
    companyId: string,
    dto: CreateFixedExpenseTemplateDto,
  ): Promise<FixedExpenseTemplate> {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!company) throw new NotFoundException('Company not found');

    const maxSort = await this.fixedExpenseTemplateRepository
      .createQueryBuilder('t')
      .select('MAX(t.sortOrder)', 'max')
      .where('t.companyId = :companyId', { companyId })
      .getRawOne();

    if (company.multiBranchEnabled && !dto.branchId) {
      throw new BadRequestException('Elegí la sede del gasto fijo');
    }
    await this.assertBranchOfCompany(companyId, dto.branchId);

    const template = this.fixedExpenseTemplateRepository.create({
      name: dto.name.trim(),
      sortOrder: dto.sortOrder ?? (Number(maxSort?.max ?? -1) + 1),
      defaultCategory: dto.defaultCategory?.trim() || null,
      defaultCurrency: dto.defaultCurrency || 'ARS',
      branchId: dto.branchId ?? null,
      isShared: dto.isShared === true,
      company: { id: companyId },
    });
    return this.fixedExpenseTemplateRepository.save(template);
  }

  async updateFixedExpenseTemplate(
    companyId: string,
    templateId: string,
    dto: UpdateFixedExpenseTemplateDto,
  ): Promise<FixedExpenseTemplate> {
    const template = await this.fixedExpenseTemplateRepository.findOne({
      where: { id: templateId, company: { id: companyId } },
    });
    if (!template) throw new NotFoundException('Fixed expense template not found');

    if (dto.name != null) template.name = dto.name.trim();
    if (dto.sortOrder != null) template.sortOrder = dto.sortOrder;
    if (dto.defaultCategory !== undefined) template.defaultCategory = dto.defaultCategory?.trim() || null;
    if (dto.defaultCurrency != null) template.defaultCurrency = dto.defaultCurrency;
    if (dto.isActive != null) template.isActive = dto.isActive;

    return this.fixedExpenseTemplateRepository.save(template);
  }

  async deleteFixedExpenseTemplate(companyId: string, templateId: string): Promise<void> {
    await this.updateFixedExpenseTemplate(companyId, templateId, { isActive: false });
  }

  async getFixedExpenseChecklist(companyId: string, year: number) {
    const templates = await this.getFixedExpenseTemplates(companyId);
    const yearStart = new Date(year, 0, 1);
    const yearEnd = new Date(year, 11, 31, 23, 59, 59, 999);

    const [statuses, yearExpenses] = await Promise.all([
      this.fixedExpenseMonthStatusRepository.find({
        where: { company: { id: companyId }, year },
        relations: ['expense', 'template'],
      }),
      this.expenseRepository.find({
        where: {
          company: { id: companyId },
          date: Between(yearStart, yearEnd),
          fixedExpenseTemplate: Not(IsNull()),
        },
        relations: ['fixedExpenseTemplate'],
        order: { date: 'DESC' },
      }),
    ]);

    const statusMap = new Map<string, FixedExpenseMonthStatus>();
    for (const s of statuses) {
      const templateId = s.template?.id;
      if (!templateId) continue;
      statusMap.set(`${templateId}-${s.month}`, s);
    }

    const expensesForTotals: FixedExpenseForTotals[] = yearExpenses.flatMap((expense) => {
      const templateId = expense.fixedExpenseTemplate?.id;
      if (!templateId) return [];
      return [{
        id: expense.id,
        amount: expense.amount,
        currency: expense.currency,
        date: expense.date,
        templateId,
      }];
    });
    const defaultCurrencyByTemplate = new Map(
      templates.map((template) => [template.id, template.defaultCurrency || 'ARS']),
    );
    const aggregatedByTemplateMonth = aggregateExpensesByTemplateMonth(
      expensesForTotals,
      defaultCurrencyByTemplate,
    );

    const rows = templates.map((template) => {
      const months: Record<number, {
        status: string;
        source?: string;
        note?: string;
        expenseId?: string;
        expenseAmount?: number;
        expenseCurrency?: string;
        expenseDate?: string;
        expenseCount?: number;
        amountsByCurrency?: { currency: string; amount: number }[];
      }> = {};

      for (let month = 1; month <= 12; month++) {
        const s = statusMap.get(`${template.id}-${month}`);
        const aggregated = aggregatedByTemplateMonth.get(templateMonthKey(template.id, month));
        const amountFields = aggregated
          ? {
              expenseId: aggregated.expenseId,
              expenseAmount: aggregated.expenseAmount,
              expenseCurrency: aggregated.expenseCurrency,
              expenseDate: aggregated.expenseDate,
              expenseCount: aggregated.expenseCount,
              ...(aggregated.amountsByCurrency.length > 1
                ? { amountsByCurrency: aggregated.amountsByCurrency }
                : {}),
            }
          : {};
        if (!s) {
          months[month] = {
            status: FixedExpenseMonthStatusValue.PENDING,
            ...amountFields,
          };
        } else {
          months[month] = {
            status: s.status,
            source: s.source ?? undefined,
            note: s.note ?? undefined,
            ...amountFields,
          };
        }
      }

      return {
        template: {
          id: template.id,
          name: template.name,
          sortOrder: template.sortOrder,
          defaultCategory: template.defaultCategory,
          defaultCurrency: template.defaultCurrency,
        },
        months,
      };
    });

    return { year, rows };
  }

  async getFixedExpenseMonthSummary(companyId: string, year: number, month: number) {
    const templates = await this.getFixedExpenseTemplates(companyId);
    if (templates.length === 0) {
      return { year, month, paid: 0, total: 0, paidAmount: 0, paidCurrency: 'ARS' };
    }

    const monthStart = new Date(year, month - 1, 1);
    const monthEnd = new Date(year, month, 0, 23, 59, 59, 999);
    const activeTemplateIds = new Set(templates.map((template) => template.id));

    const [statuses, monthExpenses] = await Promise.all([
      this.fixedExpenseMonthStatusRepository.find({
        where: {
          company: { id: companyId },
          year,
          month,
          status: FixedExpenseMonthStatusValue.PAID,
        },
      }),
      this.expenseRepository.find({
        where: {
          company: { id: companyId },
          date: Between(monthStart, monthEnd),
          fixedExpenseTemplate: Not(IsNull()),
        },
        relations: ['fixedExpenseTemplate'],
      }),
    ]);

    const totals = sumMonthPaidAmounts(
      monthExpenses.flatMap((expense) => {
        const templateId = expense.fixedExpenseTemplate?.id;
        if (!templateId || !activeTemplateIds.has(templateId)) return [];
        return [{
          id: expense.id,
          amount: expense.amount,
          currency: expense.currency,
          date: expense.date,
          templateId,
        }];
      }),
      year,
      month,
    );

    return {
      year,
      month,
      paid: statuses.length,
      total: templates.length,
      paidAmount: totals.paidAmount,
      paidCurrency: totals.paidCurrency,
      ...(totals.paidAmountArs != null ? { paidAmountArs: totals.paidAmountArs } : {}),
      ...(totals.paidAmountUsd != null ? { paidAmountUsd: totals.paidAmountUsd } : {}),
    };
  }

  async updateFixedExpenseChecklist(
    companyId: string,
    dto: UpdateFixedExpenseChecklistDto,
  ): Promise<FixedExpenseMonthStatus> {
    await this.assertFixedExpenseTemplateBelongsToCompany(dto.templateId, companyId);

    let statusRow = await this.fixedExpenseMonthStatusRepository.findOne({
      where: {
        company: { id: companyId },
        template: { id: dto.templateId },
        year: dto.year,
        month: dto.month,
      },
      relations: ['expense'],
    });

    if (dto.status === FixedExpenseMonthStatusValue.PENDING) {
      if (statusRow?.source === FixedExpenseMonthSource.EXPENSE && statusRow.expense) {
        throw new BadRequestException(
          'Este mes tiene un gasto registrado vinculado. Editá o eliminá el gasto desde el balance.',
        );
      }
      if (statusRow) {
        await this.fixedExpenseMonthStatusRepository.remove(statusRow);
      }
      return null as unknown as FixedExpenseMonthStatus;
    }

    if (!statusRow) {
      statusRow = this.fixedExpenseMonthStatusRepository.create({
        company: { id: companyId },
        template: { id: dto.templateId },
        year: dto.year,
        month: dto.month,
      });
    }

    statusRow.status = dto.status as FixedExpenseMonthStatusValue;
    statusRow.note = dto.note?.trim() || null;

    if (dto.status === FixedExpenseMonthStatusValue.PAID) {
      statusRow.source = FixedExpenseMonthSource.MANUAL;
      statusRow.expense = null;
    } else {
      statusRow.source = FixedExpenseMonthSource.MANUAL;
      statusRow.expense = null;
    }

    return this.fixedExpenseMonthStatusRepository.save(statusRow);
  }
}
