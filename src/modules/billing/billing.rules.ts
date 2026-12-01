import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";

export const DAY_MS = 86_400_000;

export function paymentAmounts(price: Prisma.Decimal, rate: Prisma.Decimal, currency: string) {
  if (price.lte(0) || rate.lte(0)) throw new BadRequestException("Configura un precio y tipo de cambio mayores que cero.");
  const amountBOB = price.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const amountUSD = price.div(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const amount = currency === "USD" ? amountUSD : amountBOB;
  if (amountUSD.gt("9999999999.99") || amountBOB.gt("9999999999.99")) throw new BadRequestException("El importe convertido supera el máximo permitido. Revisa el precio y tipo de cambio.");
  if (amount.lte(0)) throw new BadRequestException("El importe convertido debe ser mayor que cero.");
  return { amountBOB, amountUSD, amount, exchangeRate: rate };
}

export interface PlanSnapshot {
  id: string; name: string; description: string; priceBOB: string; durationDays: number;
  maxProperties: number; maxPhotos: number; featuredLimit: number; benefits: string[];
  maxProjects?: number; priceAmount?: string; priceCurrency?: string;
}

/** Referencia aproximada para mostrar precios en bolivianos; todos los cobros son en USD. El administrador puede cambiarla. */
export const DEFAULT_BOB_PER_USD = new Prisma.Decimal("6.96");

export function planPrices(amount: Prisma.Decimal | null, currency: string, rate: Prisma.Decimal | null) {
  if (!amount) return { priceBOB: null, priceUSD: null };
  if (amount.isZero()) return { priceBOB: new Prisma.Decimal(0), priceUSD: new Prisma.Decimal(0) };
  return {
    priceBOB: currency === "BOB" ? amount : rate?.gt(0) ? amount.mul(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : null,
    priceUSD: currency === "USD" ? amount : rate?.gt(0) ? amount.div(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : null,
  };
}

export function subscriptionPeriod(now: Date, previousExpiry?: Date, days = 30) {
  const startsAt = previousExpiry && previousExpiry > now ? previousExpiry : now;
  return { startsAt, expiresAt: new Date(startsAt.getTime() + days * DAY_MS), status: startsAt > now ? "PENDING" as const : "ACTIVE" as const };
}

/** Importe mínimo que se puede cobrar en USD después de aplicar un descuento. */
export const MIN_DISCOUNTED_USD = new Prisma.Decimal("0.5");

/** Precio con el porcentaje de descuento aplicado, redondeado a centavos. */
export function discountedPrice(price: Prisma.Decimal, percent: number) {
  return price.mul(100 - percent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/** De varios descuentos vigentes se aplica solo el mayor: nunca se acumulan. */
export function pickDiscount<T extends { percent: number; userId?: string | null }>(candidates: T[]): T | null {
  // A igual porcentaje se prefiere el personal, porque es el que el administrador fijó para esa persona.
  return [...candidates].sort((a, b) => b.percent - a.percent || Number(!!b.userId) - Number(!!a.userId))[0] ?? null;
}

export function discountWindow(startsAt: Date, duration: number, unit: "DAYS" | "WEEKS") {
  return { startsAt, endsAt: new Date(startsAt.getTime() + duration * (unit === "WEEKS" ? 7 : 1) * DAY_MS) };
}
