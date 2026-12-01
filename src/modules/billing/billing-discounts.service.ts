import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type Discount } from "@prisma/client";
import { PrismaService } from "../../infrastructure/persistence/prisma.service";
import { DiscountDto } from "./billing.dto";
import { discountWindow, pickDiscount } from "./billing.rules";
import { audit } from "./billing.store";

type Db = Prisma.TransactionClient | PrismaService;

export type DiscountState = "ACTIVE" | "SCHEDULED" | "EXPIRED" | "PAUSED";

export function discountState(discount: Pick<Discount, "isActive" | "startsAt" | "endsAt">, now = new Date()): DiscountState {
  if (!discount.isActive) return "PAUSED";
  if (discount.endsAt <= now) return "EXPIRED";
  return discount.startsAt > now ? "SCHEDULED" : "ACTIVE";
}

@Injectable()
export class BillingDiscountsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Descuentos vigentes ahora que le corresponden a la persona (generales y personales). Un plan nulo significa «todos». */
  private applicable(db: Db, userId: string, now = new Date()) {
    return db.discount.findMany({
      where: { isActive: true, startsAt: { lte: now }, endsAt: { gt: now }, OR: [{ userId: null }, { userId }] },
      orderBy: { percent: "desc" },
    });
  }

  /** El mejor descuento para esta persona y este plan, o null. */
  async best(db: Db, userId: string, planId: string) {
    return pickDiscount((await this.applicable(db, userId)).filter((item) => !item.planId || item.planId === planId));
  }

  /** Lo que ve la persona en el catálogo: sus descuentos vigentes. */
  async mine(userId: string) {
    const items = await this.applicable(this.prisma, userId);
    return items.map((item) => ({ id: item.id, name: item.name, percent: item.percent, planId: item.planId, endsAt: item.endsAt.toISOString(), personal: !!item.userId }));
  }

  async list() {
    const items = await this.prisma.discount.findMany({ orderBy: { createdAt: "desc" }, take: 200 });
    const [users, plans] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: items.flatMap((item) => (item.userId ? [item.userId] : [])) } }, select: { id: true, name: true, email: true, role: true } }),
      this.prisma.commercialPlan.findMany({ select: { id: true, name: true } }),
    ]);
    const now = new Date();
    return items.map((item) => ({
      ...item, state: discountState(item, now),
      user: users.find((user) => user.id === item.userId) ?? null,
      planName: plans.find((plan) => plan.id === item.planId)?.name ?? null,
    }));
  }

  /** Personas a las que se puede dar un descuento personal (usuarios y agentes), buscadas por nombre o correo. */
  candidates(search: string) {
    const term = search.trim().slice(0, 80);
    return this.prisma.user.findMany({
      where: { role: { not: "ADMINISTRATOR" }, isActive: true, ...(term ? { OR: [{ email: { contains: term, mode: "insensitive" } }, { name: { contains: term, mode: "insensitive" } }] } : {}) },
      select: { id: true, name: true, email: true, role: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
  }

  async create(input: DiscountDto, actor: string) {
    const personal = input.scope === "USER";
    if (personal && !input.userId) throw new BadRequestException("Elige el usuario o agente que recibirá el descuento.");
    const startsAt = input.startsAt ? new Date(input.startsAt) : new Date();
    if (Number.isNaN(startsAt.getTime())) throw new BadRequestException("La fecha de inicio no es válida.");
    const { endsAt } = discountWindow(startsAt, input.duration, input.unit);
    if (endsAt.getTime() - startsAt.getTime() > 366 * 86_400_000) throw new BadRequestException("Un descuento no puede durar más de un año.");
    return this.prisma.$transaction(async (tx) => {
      if (personal) {
        const user = await tx.user.findUnique({ where: { id: input.userId }, select: { role: true } });
        if (!user) throw new NotFoundException("No encontramos a ese usuario.");
        if (user.role === "ADMINISTRATOR") throw new BadRequestException("Un administrador no paga planes: elige un usuario o agente.");
      }
      if (input.planId && !await tx.commercialPlan.findUnique({ where: { id: input.planId }, select: { id: true } })) throw new NotFoundException("No encontramos ese plan.");
      const created = await tx.discount.create({ data: {
        name: input.name.trim(), percent: input.percent, userId: personal ? input.userId : null, planId: input.planId || null,
        startsAt, endsAt, note: input.note?.trim() ?? "", createdBy: actor,
      } });
      await audit(tx, actor, created.id, "DISCOUNT_CREATED", personal ? input.userId : undefined, undefined, { name: created.name, percent: created.percent, scope: input.scope, startsAt, endsAt });
      return created;
    });
  }

  async setActive(id: string, isActive: boolean, actor: string) {
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.discount.findUnique({ where: { id } });
      if (!found) throw new NotFoundException("Descuento no encontrado.");
      const updated = await tx.discount.update({ where: { id }, data: { isActive } });
      await audit(tx, actor, id, isActive ? "DISCOUNT_RESUMED" : "DISCOUNT_PAUSED", found.userId ?? undefined);
      return updated;
    });
  }

  /** Las órdenes ya creadas guardan una copia del descuento, así que borrarlo no cambia ningún importe ya fijado. */
  async remove(id: string, actor: string) {
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.discount.findUnique({ where: { id } });
      if (!found) throw new NotFoundException("Descuento no encontrado.");
      await tx.discount.delete({ where: { id } });
      await audit(tx, actor, id, "DISCOUNT_DELETED", found.userId ?? undefined, { name: found.name, percent: found.percent });
      return { deleted: true };
    });
  }
}
