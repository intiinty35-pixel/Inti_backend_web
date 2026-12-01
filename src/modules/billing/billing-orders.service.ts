import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { PaymentOrderStatus, Prisma, type PaymentOrder, type User } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { PrismaService } from "../../infrastructure/persistence/prisma.service";
import { BillingQueryDto, CreateOrderDto, ReviewPaymentDto } from "./billing.dto";
import { DEFAULT_BOB_PER_USD, discountedPrice, MIN_DISCOUNTED_USD, paymentAmounts, planPrices, PlanSnapshot, subscriptionPeriod } from "./billing.rules";
import { BillingDiscountsService } from "./billing-discounts.service";
import { audit, json, lockBillingUser, movePublications, queueEmail } from "./billing.store";
import { ManualPaymentProviders } from "./manual-payment.provider";
import { IzipayPaymentProvider, type IzipayAnswer } from "./izipay-payment.provider";

/** Actor que queda registrado en la auditoría y en `reviewedBy` cuando Izipay confirma un pago. */
const IZIPAY_ACTOR = "IZIPAY";
const GATEWAY_ORDER = { methodId: null, currency: "USD" } as const;

const orderInclude = {
  user: { select: { id: true, name: true, email: true } },
  receipts: { select: { id: true, originalName: true, mimeType: true, size: true, createdAt: true }, orderBy: { createdAt: "desc" as const } },
  subscription: true,
} satisfies Prisma.PaymentOrderInclude;

@Injectable()
export class BillingOrdersService {
  private readonly logger = new Logger(BillingOrdersService.name);

  constructor(private readonly prisma: PrismaService, private readonly providers: ManualPaymentProviders, private readonly izipay: IzipayPaymentProvider, private readonly discounts: BillingDiscountsService) {}

  async create(userId: string, input: CreateOrderDto) {
    return this.prisma.$transaction(async (tx) => {
      await lockBillingUser(tx, userId);
      const plan = await tx.commercialPlan.findFirst({ where: { id: input.planId, isActive: true, archivedAt: null } });
      if (input.methodId && input.methodId !== "izipay") throw new BadRequestException("Solo se aceptan pagos con tarjeta.");
      const settings = await tx.billingSettings.findUniqueOrThrow({ where: { id: "billing" } });
      if (!plan?.priceAmount) throw new BadRequestException("Selecciona un plan activo.");
      if (plan.priceAmount.isZero()) throw new BadRequestException("Este plan es gratuito. Actívalo sin crear una orden de pago.");
      if (plan.priceCurrency !== "USD") throw new BadRequestException("El administrador debe confirmar el precio de este plan en USD.");
      if (!this.izipay.available || input.currency !== "USD") throw new BadRequestException("El pago con tarjeta no está disponible por ahora.");
      const active = await tx.subscription.findFirst({ where: { userId, source: { notIn: ["FREE", "TRIAL"] }, status: { in: ["ACTIVE", "PENDING"] }, expiresAt: { gt: new Date() } }, orderBy: { expiresAt: "desc" } });
      if (active) throw new ConflictException(`Ya tienes el plan ${active.planName} activo hasta el ${active.expiresAt.toISOString().slice(0, 10)}. Podrás contratar otro plan cuando venza.`);
      const pending = await tx.paymentOrder.findFirst({ where: { userId, OR: [{ status: "UNDER_REVIEW" }, { status: "PENDING", expiresAt: { gt: new Date() } }] } });
      if (pending) throw new ConflictException(`Ya tienes una orden pendiente: ${pending.number}. Revísala o cancélala antes de crear otra.`);
      const rate = settings.bobPerUsd ?? DEFAULT_BOB_PER_USD;
      const prices = planPrices(plan.priceAmount, plan.priceCurrency, rate);
      const amounts = paymentAmounts(prices.priceBOB!, rate, input.currency);
      if (plan.priceCurrency === "USD") { amounts.amountUSD = plan.priceAmount; amounts.amount = input.currency === "USD" ? plan.priceAmount : amounts.amountBOB; }
      // Descuento: se calcula una sola vez, aquí, y queda fijado en la orden. Izipay cobra y valida exactamente este importe.
      const discount = await this.discounts.best(tx, userId, plan.id);
      if (discount) {
        const net = discountedPrice(plan.priceAmount, discount.percent);
        if (net.lt(MIN_DISCOUNTED_USD)) throw new BadRequestException("El descuento deja el importe por debajo del mínimo que se puede cobrar.");
        amounts.amountUSD = net; amounts.amount = net; amounts.amountBOB = net.mul(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      }
      if (amounts.amount.lte(0) || amounts.amount.gt(99999)) throw new BadRequestException("El importe del plan está fuera del rango de cobro admitido.");
      const snapshot: PlanSnapshot = { id: plan.id, name: plan.name, description: plan.description, priceBOB: prices.priceBOB!.toFixed(2), priceAmount: plan.priceAmount.toFixed(2), priceCurrency: plan.priceCurrency, durationDays: plan.durationDays, maxProperties: plan.maxProperties, maxProjects: plan.maxProjects, maxPhotos: plan.maxPhotos, featuredLimit: plan.featuredLimit, benefits: plan.benefits };
      const order = await tx.paymentOrder.create({ data: {
        number: `INTI-${randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`,
        userId, planId: plan.id, methodId: null, currency: "USD",
        ...amounts,
        // `live` distingue los cobros reales (producción) de los de prueba: solo los reales cuentan como ingresos en el panel.
        planSnapshot: json(snapshot), methodSnapshot: json({ name: "Tarjeta (Izipay)", type: "IZIPAY", chargeCurrency: "USD", live: this.izipay.mode === "PRODUCTION", ...(discount ? { discount: { id: discount.id, name: discount.name, percent: discount.percent, originalAmount: plan.priceAmount.toFixed(2) } } : {}) }),
        expiresAt: new Date(Date.now() + settings.orderExpiryHours * 3600000),
      } });
      await audit(tx, userId, order.id, "ORDER_CREATED", userId, undefined, order);
      return order;
    }, { timeout: 30000 });
  }

  async list(query: BillingQueryDto, userId?: string) {
    const statusFilter: Prisma.EnumPaymentOrderStatusFilter | undefined = query.statusGroup
      ? { in: query.statusGroup === "PENDING" ? ["PENDING", "UNDER_REVIEW"] : [query.statusGroup] }
      : query.status ? { equals: query.status } : undefined;
    const where: Prisma.PaymentOrderWhereInput = {
      ...(userId || query.userId ? { userId: userId ?? query.userId } : {}),
      ...(statusFilter ? { status: statusFilter } : {}), ...(query.currency ? { currency: query.currency } : {}),
      ...(query.planId ? { planId: query.planId } : {}), ...(query.methodId ? { methodId: query.methodId } : {}),
      ...(query.search ? { number: { contains: query.search, mode: "insensitive" } } : {}),
      ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: new Date(`${query.from}T00:00:00Z`) } : {}), ...(query.to ? { lte: new Date(`${query.to}T23:59:59.999Z`) } : {}) } } : {}),
    };
    const total = await this.prisma.paymentOrder.count({ where });
    const items = await this.prisma.paymentOrder.findMany({ where, orderBy: { createdAt: "desc" }, skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: orderInclude });
    return { items, total, page: query.page, pageSize: query.pageSize };
  }

  async listForApproval(query: BillingQueryDto) {
    return this.list({ ...query, status: PaymentOrderStatus.UNDER_REVIEW, statusGroup: undefined });
  }

  async detail(id: string, userId?: string) {
    const order = await this.prisma.paymentOrder.findFirst({ where: { id, ...(userId ? { userId } : {}) }, include: orderInclude });
    if (!order) throw new NotFoundException("Orden no encontrada.");
    const history = await this.prisma.billingAudit.findMany({ where: { resourceId: id }, orderBy: { createdAt: "asc" } });
    return { ...order, history: history.map(({ id, action, reason, createdAt }) => ({ id, action, reason, createdAt })) };
  }

  async cancel(id: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockBillingUser(tx, userId);
      const changed = await tx.paymentOrder.updateMany({
        where: { id, userId, OR: [{ status: { in: ["PENDING", "REJECTED"] } }, { status: "UNDER_REVIEW", gatewayChallengeHash: { not: null } }] },
        data: { status: "CANCELLED", gatewayChallengeHash: null },
      });
      if (!changed.count) throw new ConflictException("Solo puedes cancelar órdenes pendientes o rechazadas.");
      await audit(tx, userId, id, "ORDER_CANCELLED", userId);
      return { status: "CANCELLED" };
    });
  }

  async review(id: string, actor: string, input: ReviewPaymentDto) {
    return this.prisma.$transaction(async (tx) => {
      const initial = await tx.paymentOrder.findUnique({ where: { id } });
      if (!initial) throw new NotFoundException("Orden no encontrada.");
      const user = await lockBillingUser(tx, initial.userId);
      await tx.$queryRaw`SELECT id FROM payment_orders WHERE id = ${id} FOR UPDATE`;
      const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id }, include: { subscription: true, receipts: { select: { id: true } } } });
      if (order.status === "APPROVED" && input.action === "APPROVE") return order;
      if (!order.methodId || order.status !== "UNDER_REVIEW" || !order.receipts.length) throw new ConflictException("La orden debe tener un comprobante y estar en revisión.");
      if (input.action === "REJECT") {
        if (!input.reason?.trim() || input.reason.trim().length < 3) throw new BadRequestException("Indica el motivo del rechazo.");
        const result = await tx.paymentOrder.update({ where: { id }, data: { status: "REJECTED", rejectionReason: input.reason.trim(), reviewedAt: new Date(), reviewedBy: actor } });
        await audit(tx, actor, id, "PAYMENT_REJECTED", user.id, { status: order.status }, { status: result.status }, input.reason.trim());
        await queueEmail(tx, `order:${id}:rejected:${result.updatedAt.getTime()}`, user.email, "Pago rechazado", `Orden ${order.number}: ${input.reason.trim()}. Puedes revisar y reenviar tu comprobante desde tu cuenta mientras la orden esté vigente.`);
        return result;
      }
      return this.approve(tx, order, user, actor);
    }, { timeout: 30000 });
  }

  /** Configuración pública del formulario de Izipay (sin secretos). */
  izipayConfig() {
    return this.izipay.publicConfig();
  }

  /**
   * Crea el formToken para que el usuario pague su orden. Antes de crearlo consulta a Izipay: si la orden ya figura pagada
   * (pago confirmado por IPN o desde otra pestaña), la aprueba en vez de permitir un segundo cobro.
   */
  async startIzipayPayment(id: string, userId: string) {
    if (!this.izipay.available) throw new BadRequestException("El pago con tarjeta no está disponible por ahora.");
    const { order, email } = await this.prisma.$transaction(async (tx) => {
      const user = await lockBillingUser(tx, userId);
      const found = await tx.paymentOrder.findFirst({ where: { id, userId, ...GATEWAY_ORDER } });
      if (!found) throw new NotFoundException("Orden no encontrada.");
      return { order: found, email: user.email };
    });
    if (order.status === "APPROVED") return { status: order.status as string };
    if (order.status !== "PENDING" || order.expiresAt <= new Date()) throw new ConflictException("Esta orden ya no admite pagos. Crea una nueva orden desde Planes.");
    const amountCents = this.cents(order);
    const existing = await this.izipay.getOrder(order.number);
    if (existing?.orderStatus === "PAID") {
      const result = await this.applyIzipayAnswer(existing, { orderId: id });
      return { status: result.status };
    }
    const formToken = await this.izipay.createFormToken({ orderNumber: order.number, amountCents, email, customerReference: userId });
    await this.prisma.$transaction((tx) => audit(tx, userId, id, "IZIPAY_PAYMENT_STARTED", userId));
    return { status: "PENDING" as string, formToken, ...this.izipay.publicConfig() };
  }

  /**
   * Procesa la respuesta que el navegador recibe de Izipay. No se confía en el contenido: se exige la firma criptográfica
   * y la orden debe pertenecer al usuario autenticado.
   */
  async confirmIzipayFromBrowser(id: string, userId: string, signed: { answer: string; hash: string; hashKey: string; algorithm: string }) {
    if (!this.izipay.verifySignature(signed.answer, signed.hash, signed.hashKey, signed.algorithm)) {
      this.logger.warn(`Respuesta de Izipay con firma inválida para la orden ${id}.`);
      throw new BadRequestException("No pudimos verificar la respuesta del pago.");
    }
    const owned = await this.prisma.paymentOrder.findFirst({ where: { id, userId, ...GATEWAY_ORDER }, select: { id: true } });
    if (!owned) throw new NotFoundException("Orden no encontrada.");
    return this.applyIzipayAnswer(this.parseAnswer(signed.answer), { orderId: id });
  }

  /** Notificación servidor a servidor (IPN). Devuelve false si la firma no es válida. */
  async receiveIzipayIpn(signed: { answer: unknown; hash: unknown; hashKey: unknown; algorithm: unknown }) {
    if (!this.izipay.verifySignature(signed.answer, signed.hash, signed.hashKey, signed.algorithm)) {
      this.logger.warn("IPN de Izipay rechazado: firma inválida.");
      return false;
    }
    await this.applyIzipayAnswer(this.parseAnswer(signed.answer as string), {});
    return true;
  }

  /** Recuperación: consulta a Izipay el estado real de la orden (p. ej. el IPN aún no llegó o el usuario cerró la ventana). */
  async syncIzipay(id: string, userId: string) {
    const order = await this.prisma.paymentOrder.findFirst({ where: { id, userId, ...GATEWAY_ORDER } });
    if (!order) throw new NotFoundException("Orden no encontrada.");
    if (order.status === "APPROVED") return { status: order.status as string };
    const answer = await this.izipay.getOrder(order.number);
    if (!answer) return { status: order.status as string };
    return this.applyIzipayAnswer(answer, { orderId: id });
  }

  private parseAnswer(raw: string): IzipayAnswer {
    try {
      const parsed = JSON.parse(raw) as IzipayAnswer;
      if (parsed && typeof parsed === "object") return parsed;
    } catch { /* se informa abajo */ }
    throw new BadRequestException("Respuesta de pago no válida.");
  }

  private cents(order: Pick<PaymentOrder, "amount">) {
    return order.amount.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();
  }

  /**
   * Punto único donde una respuesta autenticada de Izipay modifica una orden. Es idempotente: el navegador, el IPN y la
   * conciliación pueden llegar varias veces y en cualquier orden. La suscripción solo se activa con un pago PAID cuyo
   * importe, moneda y número de orden coinciden exactamente con la orden.
   */
  private async applyIzipayAnswer(answer: IzipayAnswer, scope: { orderId?: string }): Promise<{ status: string; refused?: string }> {
    const number = answer.orderDetails?.orderId;
    const order = number ? await this.prisma.paymentOrder.findFirst({ where: { number, ...GATEWAY_ORDER, ...(scope.orderId ? { id: scope.orderId } : {}) } }) : null;
    if (!order) {
      // Un IPN de una orden desconocida (otro comercio o pruebas) no debe provocar reintentos infinitos.
      if (scope.orderId) throw new NotFoundException("Orden no encontrada.");
      this.logger.warn(`IPN de Izipay para una orden desconocida: ${number ?? "(sin orderId)"}`);
      return { status: "UNKNOWN" };
    }
    const outcome = this.izipay.evaluate(answer, { number: order.number, amountCents: this.cents(order) });

    if (outcome.kind === "PENDING") return { status: order.status };
    if (outcome.kind === "MISMATCH") {
      this.logger.error(`Izipay: la respuesta de la orden ${order.number} no coincide. ${outcome.detail}`);
      await this.prisma.$transaction((tx) => audit(tx, IZIPAY_ACTOR, order.id, "IZIPAY_MISMATCH", order.userId, undefined, undefined, outcome.detail.slice(0, 300)));
      return { status: order.status };
    }
    if (outcome.kind === "REFUSED") return this.recordRefusal(order, outcome.transactionId, outcome.reason);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await lockBillingUser(tx, order.userId);
        await tx.$queryRaw`SELECT id FROM payment_orders WHERE id = ${order.id} FOR UPDATE`;
        const current = await tx.paymentOrder.findUniqueOrThrow({ where: { id: order.id } });
        if (current.status === "APPROVED") {
          if (current.gatewayChargeId !== outcome.transactionId) await this.recordDuplicate(tx, current, outcome.transactionId);
          return { status: current.status as string };
        }
        if (current.status === "CANCELLED") {
          await audit(tx, IZIPAY_ACTOR, current.id, "IZIPAY_PAID_ON_CLOSED_ORDER", user.id, undefined, undefined, `Pago ${outcome.transactionId} recibido en una orden cancelada. Requiere revisión manual o reembolso.`);
          return { status: current.status as string };
        }
        await audit(tx, IZIPAY_ACTOR, current.id, "IZIPAY_PAYMENT_CONFIRMED", user.id, undefined, undefined, outcome.transactionId);
        const approved = await this.approve(tx, current, user, IZIPAY_ACTOR, outcome.transactionId);
        return { status: approved.status as string };
      }, { timeout: 30000 });
    } catch (error) {
      // El cobro ya se hizo en Izipay pero la orden no puede activarse (cuenta deshabilitada o suscripción incompatible).
      // No se reintenta en bucle: queda registrado para que un administrador lo resuelva.
      // P2002: la transacción ya está asociada a otra orden (no debería ocurrir con identificadores reales de Izipay).
      const reused = error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
      if (reused || error instanceof ConflictException || error instanceof ForbiddenException) {
        const message = reused ? "La transacción ya está asociada a otra orden." : (error as Error).message;
        this.logger.error(`Pago confirmado por Izipay en la orden ${order.number} pero no se pudo activar: ${message}`);
        await this.prisma.$transaction((tx) => audit(tx, IZIPAY_ACTOR, order.id, "IZIPAY_PAID_NEEDS_REVIEW", order.userId, undefined, undefined, `${outcome.transactionId}: ${message}`.slice(0, 300))).catch(() => undefined);
        return { status: order.status as string };
      }
      throw error;
    }
  }

  /** Registra un intento rechazado una sola vez (el IPN y el navegador pueden informar el mismo rechazo). La orden sigue PENDING para reintentar. */
  private async recordRefusal(order: PaymentOrder, transactionId: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const seen = await tx.billingAudit.findFirst({ where: { resourceId: order.id, action: "PAYMENT_REJECTED", reason: { contains: transactionId } }, select: { id: true } });
      if (!seen) await audit(tx, IZIPAY_ACTOR, order.id, "PAYMENT_REJECTED", order.userId, undefined, undefined, `${reason} [${transactionId}]`);
    });
    return { status: order.status as string, refused: reason };
  }

  private async recordDuplicate(tx: Prisma.TransactionClient, order: PaymentOrder, transactionId: string) {
    const seen = await tx.billingAudit.findFirst({ where: { resourceId: order.id, action: "IZIPAY_DUPLICATE_PAYMENT", reason: { contains: transactionId } }, select: { id: true } });
    if (seen) return;
    this.logger.error(`Pago duplicado en la orden ${order.number}: transacción ${transactionId}. Requiere reembolso.`);
    await audit(tx, IZIPAY_ACTOR, order.id, "IZIPAY_DUPLICATE_PAYMENT", order.userId, undefined, undefined, `Segundo pago ${transactionId} en una orden ya aprobada. Requiere reembolso.`);
  }

  private async approve(tx: Prisma.TransactionClient, order: PaymentOrder, user: Pick<User, "id" | "email">, actor: string, chargeId?: string) {
    const { id } = order;
    const existing = await tx.subscription.findFirst({ where: { userId: user.id, status: { in: ["ACTIVE", "PENDING"] }, expiresAt: { gt: new Date() } }, orderBy: { expiresAt: "desc" } });
    const replacingFreeAccess = existing?.source === "FREE" || existing?.source === "TRIAL";
    if (existing && !replacingFreeAccess && existing.planId !== order.planId) throw new ConflictException("El usuario tiene una suscripción incompatible vigente.");
    if (replacingFreeAccess) await tx.subscription.updateMany({ where: { userId: user.id, source: { in: ["FREE", "TRIAL"] }, status: { in: ["ACTIVE", "PENDING"] } }, data: { status: "CANCELLED", cancelledAt: new Date() } });
    const snapshot = order.planSnapshot as unknown as PlanSnapshot;
    await tx.subscription.updateMany({ where: { userId: user.id, status: "ACTIVE", expiresAt: { lte: new Date() } }, data: { status: "EXPIRED" } });
    const period = subscriptionPeriod(new Date(), replacingFreeAccess ? undefined : existing?.expiresAt, snapshot.durationDays > 0 ? snapshot.durationDays : 30);
    const subscription = await tx.subscription.create({ data: {
      userId: user.id, planId: order.planId, orderId: id, source: chargeId ? "IZIPAY" : "MANUAL", ...period,
      planName: snapshot.name, maxProperties: snapshot.maxProperties, maxPhotos: snapshot.maxPhotos,
      featuredLimit: snapshot.featuredLimit, planSnapshot: json(snapshot),
      maxProjects: snapshot.maxProjects ?? 0,
    } });
    if (replacingFreeAccess) await movePublications(tx, user.id, subscription);
    const result = await tx.paymentOrder.update({ where: { id }, data: { status: "APPROVED", reviewedAt: new Date(), reviewedBy: actor, rejectionReason: null, gatewayChargeId: chargeId, gatewayChallengeHash: null } });
    await audit(tx, actor, id, "PAYMENT_APPROVED", user.id, { status: order.status }, { status: result.status, subscriptionId: subscription.id, subscriptionPeriod: period });
    await queueEmail(tx, `order:${id}:approved`, user.email, "Pago aprobado y suscripción confirmada", `Orden ${order.number}: ${snapshot.name}. Vigencia: ${period.startsAt.toISOString()} hasta ${period.expiresAt.toISOString()}. ${period.status === "PENDING" ? "La renovación comenzará al vencer tu período actual." : "Tu suscripción está activa; ya puedes solicitar la publicación de tus propiedades."}`);
    // Aviso dentro de la cuenta (campana de notificaciones), además del correo.
    await tx.notification.create({ data: {
      userId: user.id, type: "SYSTEM", title: "Pago aprobado",
      message: `Tu plan ${snapshot.name} está activo hasta el ${period.expiresAt.toISOString().slice(0, 10)}.`.slice(0, 500),
      actionUrl: "/account/plan", entityType: undefined, entityId: id, expiresAt: new Date(Date.now() + 60 * 86_400_000),
    } });
    return { ...result, subscription };
  }

  async activateFree(userId: string, planId: string) {
    return this.prisma.$transaction(async (tx) => {
      const user = await lockBillingUser(tx, userId);
      const plan = await tx.commercialPlan.findFirst({ where: { id: planId, isActive: true, archivedAt: null, priceAmount: 0 } });
      if (!plan) throw new BadRequestException("Este plan gratuito no está disponible.");
      const existing = await tx.subscription.findFirst({ where: { userId, status: { in: ["ACTIVE", "PENDING"] }, expiresAt: { gt: new Date() } } });
      if (existing) throw new ConflictException("Ya tienes un plan vigente o una renovación programada.");
      await tx.subscription.updateMany({ where: { userId, status: "ACTIVE", expiresAt: { lte: new Date() } }, data: { status: "EXPIRED" } });
      const snapshot: PlanSnapshot = { id: plan.id, name: plan.name, description: plan.description, priceBOB: "0.00", priceAmount: "0.00", priceCurrency: plan.priceCurrency, durationDays: 30, maxProperties: plan.maxProperties, maxProjects: plan.maxProjects, maxPhotos: plan.maxPhotos, featuredLimit: plan.featuredLimit, benefits: plan.benefits };
      const period = subscriptionPeriod(new Date(), undefined, plan.durationDays);
      const result = await tx.subscription.create({ data: { userId, planId, source: "FREE", ...period, planName: plan.name, maxProperties: plan.maxProperties, maxProjects: plan.maxProjects, maxPhotos: plan.maxPhotos, featuredLimit: plan.featuredLimit, planSnapshot: json(snapshot) } });
      await audit(tx, userId, result.id, "FREE_PLAN_ACTIVATED", userId, undefined, result);
      await queueEmail(tx, `subscription:${result.id}:free`, user.email, "Plan gratuito activado", `${plan.name} está activo durante 30 días, hasta ${result.expiresAt.toISOString()}. Puedes solicitar la publicación de tu propiedad para revisión.`);
      return result;
    }, { timeout: 30000 });
  }

  async dashboard(query: BillingQueryDto) {
    const where: Prisma.PaymentOrderWhereInput = {
      ...(query.userId ? { userId: query.userId } : {}), ...(query.planId ? { planId: query.planId } : {}),
      ...(query.methodId ? { methodId: query.methodId } : {}), ...(query.currency ? { currency: query.currency } : {}),
      ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: new Date(`${query.from}T00:00:00Z`) } : {}), ...(query.to ? { lte: new Date(`${query.to}T23:59:59.999Z`) } : {}) } } : {}),
    };
    const statuses = await this.prisma.paymentOrder.groupBy({ by: ["status"], where, _count: { _all: true } });
    const income = await this.prisma.paymentOrder.groupBy({ by: ["currency"], where: { ...where, status: "APPROVED", OR: [{ methodId: { not: null } }, { methodSnapshot: { path: ["live"], equals: true } }] }, _sum: { amount: true, amountBOB: true } });
    return { statuses, income };
  }
}
