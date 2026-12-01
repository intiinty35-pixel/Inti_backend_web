import { Prisma } from "@prisma/client";
import { discountState } from "./billing-discounts.service";
import { discountedPrice, discountWindow, DAY_MS, pickDiscount } from "./billing.rules";

describe("discount rules", () => {
  it("applies the percentage and rounds to cents", () => {
    expect(discountedPrice(new Prisma.Decimal("10"), 20).toFixed(2)).toBe("8.00");
    expect(discountedPrice(new Prisma.Decimal("10"), 50).toFixed(2)).toBe("5.00");
    expect(discountedPrice(new Prisma.Decimal("9.99"), 15).toFixed(2)).toBe("8.49");
    expect(discountedPrice(new Prisma.Decimal("2"), 33).toFixed(2)).toBe("1.34");
  });

  it("uses only the highest discount and prefers a personal one on a tie", () => {
    expect(pickDiscount([])).toBeNull();
    expect(pickDiscount([{ percent: 10 }, { percent: 30, userId: "u1" }, { percent: 20 }])).toMatchObject({ percent: 30 });
    expect(pickDiscount([{ percent: 25, userId: null }, { percent: 25, userId: "u1" }])).toMatchObject({ userId: "u1" });
  });

  it("converts days and weeks into an end date", () => {
    const start = new Date("2026-12-01T00:00:00Z");
    expect(discountWindow(start, 10, "DAYS").endsAt.getTime() - start.getTime()).toBe(10 * DAY_MS);
    expect(discountWindow(start, 2, "WEEKS").endsAt.getTime() - start.getTime()).toBe(14 * DAY_MS);
  });

  it("reports the state of a discount", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const at = (days: number) => new Date(now.getTime() + days * DAY_MS);
    expect(discountState({ isActive: true, startsAt: at(-1), endsAt: at(1) }, now)).toBe("ACTIVE");
    expect(discountState({ isActive: true, startsAt: at(1), endsAt: at(5) }, now)).toBe("SCHEDULED");
    expect(discountState({ isActive: true, startsAt: at(-5), endsAt: at(-1) }, now)).toBe("EXPIRED");
    expect(discountState({ isActive: false, startsAt: at(-1), endsAt: at(1) }, now)).toBe("PAUSED");
  });
});
