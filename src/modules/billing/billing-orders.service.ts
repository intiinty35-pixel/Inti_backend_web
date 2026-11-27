import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PaymentOrderStatus, Prisma, type PaymentOrder, type User } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { PrismaService } from "../../infrastructure/persistence/prisma.service";
import { BillingQueryDto, CreateOrderDto, ReviewPaymentDto } from "./billing.dto";
import { DEFAULT_BOB_PER_USD, paymentAmounts, planPrices, PlanSnapshot, subscriptionPeriod } from "./billing.rules";
import { audit, json, lockBillingUser, movePublications, queueEmail } from "./billing.store";
import { ManualPaymentProviders } from "./manual-payment.provider";
import { CulqiPaymentProvider } from "./culqi-payment.provider";
import type { GatewayAuthentication } from "./payment-provider";

const orderInclude = {
  user: { select: { id: true, name: true, email: true } },
  receipts: { select: { id: true, originalName: true, mimeType: true, size: true, createdAt: true }, orderBy: { createdAt: "desc" as const } },
  subscription: true,
} satisfies Prisma.PaymentOrderInclude;

@Injectable()
export class BillingOrdersService {
  constructor(private readonly prisma: PrismaService, private readonly providers: ManualPaymentProviders, private readonly culqi: CulqiPaymentProvider) {}

  async create(userId: string, input: CreateOrderDto) {
    return this.prisma.$transaction(async (tx) => {
      const user = await lockBillingUser(tx, userId);
      const plan = await tx.commercialPlan.findFirst({ where: { id: input.planId, isActive: true, archivedAt: null } });
      const isCulqi = !input.methodId || input.methodId === "culqi" || input.methodId === "culqi-test";
      if (!isCulqi) throw new BadRequestException("Solo se aceptan pagos con tarjeta.");
      const settings = await tx.billingSettings.findUniqueOrThrow({ where: { id: "billing" } });
      if (!plan?.priceAmount) throw new BadRequestException("Selecciona un plan activo.");
      if (plan.priceAmount.isZero()) throw new BadRequestException("Este plan es gratuito. Actívalo sin crear una orden de pago.");
      if (plan.priceCurrency !== "USD") throw new BadRequestException("El administrador debe confirmar el precio de este plan en USD.");
      if (!this.culqi.checkoutKeyForUser(userId) || input.currency !== "USD") throw new BadRequestException("El pago con tarjeta no está disponible por ahora.");
      const active = await tx.subscription.findFirst({ where: { userId, source: { notIn: ["FREE", "TRIAL"] }, status: { in: ["ACTIVE", "PENDING"] }, expiresAt: { gt: new Date() } }, orderBy: { expiresAt: "desc" } });
      if (active) throw new ConflictException(`Ya tienes el plan ${active.planName} activo hasta el ${active.expiresAt.toISOString().slice(0, 10)}. Podrás contratar otro plan cuando venza.`);
      const pending = await tx.paymentOrder.findFirst({ where: { userId, OR: [{ status: "UNDER_REVIEW" }, { status: "PENDING", expiresAt: { gt: new Date() } }] } });
      if (pending) throw new ConflictException(`Ya tienes una orden pendiente: ${pending.number}. Revísala o cancélala antes de crear otra.`);
      const rate = settings.bobPerUsd ?? DEFAULT_BOB_PER_USD;
      const prices = planPrices(plan.priceAmount, plan.priceCurrency, rate);
      const amounts = paymentAmounts(prices.priceBOB!, rate, input.currency);
      if (plan.priceCurrency === "USD") { amounts.amountUSD = plan.priceAmount; amounts.amount = input.currency === "USD" ? plan.priceAmount : amounts.amountBOB; }
      if (isCulqi && (amounts.amount.lt(1) || amounts.amount.gt(99999))) throw new BadRequestException("El importe del plan está fuera del rango de cobro admitido por Culqi.");
      const snapshot: PlanSnapshot = { id: plan.id, name: plan.name, description: plan.description, priceBOB: prices.priceBOB!.toFixed(2), priceAmount: plan.priceAmount.toFixed(2), priceCurrency: plan.priceCurrency, durationDays: plan.durationDays, maxProperties: plan.maxProperties, maxProjects: plan.maxProjects, maxPhotos: plan.maxPhotos, featuredLimit: plan.featuredLimit, benefits: plan.benefits };
      const order = await tx.paymentOrder.create({ data: {
        number: `INTI-${randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`,
        userId, planId: plan.id, methodId: null, currency: input.currency,
        ...amounts,
        planSnapshot: json(snapshot), methodSnapshot: json({ name: "Tarjeta (Culqi)", type: "CULQI_TEST" }),
        expiresAt: new Date(Date.now() + settings.orderExpiryHours * 3600000),
      } });
      await audit(tx, userId, order.id, "ORDER_CREATED", userId, undefined, order);
      if (!isCulqi) await queueEmail(tx, `order:${order.id}:created`, user.email, "Orden de pago creada", `Orden ${order.number}: ${plan.name}. Transfiere exactamente ${order.amount} ${order.currency}. Consulta las instrucciones y adjunta el comprobante en tu cuenta.`);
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

  async chargeWithCulqi(id: string, userId: string, token: string, deviceId?: string, authentication?: GatewayAuthentication) {
    if (!this.culqi.checkoutKeyForUser(userId)) throw new BadRequestException("El pago con tarjeta no está disponible por ahora.");
    const challengeHash = createHash("sha256").update(JSON.stringify([token, deviceId])).digest("hex");
    const claim = await this.prisma.$transaction(async (tx) => {
      const user = await lockBillingUser(tx, userId);
      const order = await tx.paymentOrder.findFirst({ where: { id, userId, methodId: null, currency: "USD" } });
      if (!order) throw new NotFoundException("Orden Culqi no encontrada.");
      if (order.expiresAt <= new Date()) return { order };
      if (authentication) {
        if (!deviceId || order.status !== "UNDER_REVIEW" || order.gatewayChallengeHash !== challengeHash) return { order };
      } else if (order.status !== "PENDING") return { order };
      await tx.paymentOrder.update({ where: { id }, data: { status: "UNDER_REVIEW", gatewayChallengeHash: null } });
      await audit(tx, userId, id, authentication ? "CULQI_3DS_SUBMITTED" : "CULQI_CHARGE_STARTED", userId);
      return { order, email: user.email };
    });
    if (!claim.email) return { status: claim.order.status };

    const result = await this.culqi.charge({
      orderId: id, amount: claim.order.amount.mul(100).toNumber(), currency: "USD", email: claim.email, token, deviceId, authentication,
    });
    if (result.status === "PENDING") {
      await this.prisma.$transaction(async (tx) => {
        await audit(tx, "CULQI_TEST", id, "CULQI_CHARGE_UNCONFIRMED", userId);
      });
      const current = await this.prisma.paymentOrder.findUniqueOrThrow({ where: { id }, select: { status: true } });
      return current;
    }

    return this.prisma.$transaction(async (tx) => {
      const user = await lockBillingUser(tx, userId);
      const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id } });
      if (order.status !== "UNDER_REVIEW") return { status: order.status };
      if (result.status === "AUTHENTICATION_REQUIRED") {
        await tx.paymentOrder.update({ where: { id }, data: { gatewayChallengeHash: challengeHash, expiresAt: new Date(Math.min(order.expiresAt.getTime(), Date.now() + 600_000)) } });
        await audit(tx, "CULQI_TEST", id, "CULQI_3DS_REQUIRED", userId);
        return { status: result.status };
      }
      if (result.status === "REJECTED") {
        await tx.paymentOrder.update({ where: { id }, data: { status: "REJECTED", rejectionReason: result.reason } });
        await audit(tx, "CULQI_TEST", id, "PAYMENT_REJECTED", userId, undefined, undefined, result.reason);
        await queueEmail(tx, `order:${id}:culqi-rejected`, user.email, "Pago con tarjeta rechazado", `Orden ${order.number}. ${result.reason} Puedes consultar el estado e iniciar una nueva orden desde tu cuenta.`);
        return { status: "REJECTED" };
      }
      const approved = await this.approve(tx, order, user, "CULQI_TEST", result.chargeId);
      return { status: approved.status };
    }, { timeout: 30000 });
  }

  async reconcileCulqi(id: string, chargeId: string, actor: string) {
    const initial = await this.prisma.paymentOrder.findFirst({ where: { id, methodId: null, currency: "USD" } });
    if (!initial) throw new NotFoundException("Orden Culqi no encontrada.");
    if (initial.status === "APPROVED" && initial.gatewayChargeId === chargeId) return { status: initial.status };
    if (initial.status !== "UNDER_REVIEW" || !await this.culqi.verify(chargeId, { orderId: id, amount: initial.amount.mul(100).toNumber(), currency: "USD" })) {
      throw new ConflictException("Culqi no confirmó un cargo válido para esta orden.");
    }
    return this.prisma.$transaction(async (tx) => {
      const user = await lockBillingUser(tx, initial.userId);
      const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id } });
      if (order.status === "APPROVED" && order.gatewayChargeId === chargeId) return { status: order.status };
      if (order.status !== "UNDER_REVIEW") throw new ConflictException("La orden ya no está pendiente de verificación.");
      await audit(tx, actor, id, "CULQI_CHARGE_RECONCILED", user.id, undefined, { chargeId });
      const approved = await this.approve(tx, order, user, actor, chargeId);
      return { status: approved.status };
    }, { timeout: 30000 });
  }

  async receiveCulqiEvent(eventId: string) {
    const event = await this.culqi.approvedEvent(eventId);
    if (!event) return;
    const pending = await this.prisma.paymentOrder.findFirst({
      where: { id: event.orderId, methodId: null, currency: "USD", status: "UNDER_REVIEW" }, select: { id: true },
    });
    if (pending) await this.reconcileCulqi(pending.id, event.chargeId, "CULQI_TEST");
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
      userId: user.id, planId: order.planId, orderId: id, source: chargeId ? "CULQI_TEST" : "MANUAL", ...period,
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
    const income = await this.prisma.paymentOrder.groupBy({ by: ["currency"], where: { ...where, status: "APPROVED", NOT: { methodId: null } }, _sum: { amount: true, amountBOB: true } });
    return { statuses, income };
  }
}
