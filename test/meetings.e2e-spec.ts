import { PrismaService } from "../src/infrastructure/persistence/prisma.service";
import { DAY, meetingDay } from "../src/modules/meetings/meeting-slots";
import { MeetingsService } from "../src/modules/meetings/meetings.service";

const url = process.env.BILLING_TEST_DATABASE_URL;

(url ? describe : describe.skip)("Agenda inmobiliaria con PostgreSQL", () => {
  let prisma: PrismaService;
  beforeAll(() => {
    const database = new URL(url!);
    if (database.hostname !== "127.0.0.1" || database.pathname !== "/inti_billing_test") throw new Error("Usa la base local temporal.");
    prisma = new PrismaService({ datasourceUrl: url });
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  it("reserva entre propiedades del mismo agente, aísla cuentas y consume la propuesta una sola vez", async () => {
    const service = new MeetingsService(prisma);
    const owner = await prisma.user.create({ data: { email: "agenda-owner@example.test", name: "Agente", passwordHash: "unused", role: "AGENT" } });
    const other = await prisma.user.create({ data: { email: "agenda-other@example.test", name: "Otro", passwordHash: "unused", role: "AGENT" } });
    const plan = await prisma.commercialPlan.findFirstOrThrow({ where: { priceAmount: 0 } });
    const coverage = await prisma.subscription.create({ data: {
      userId: owner.id, planId: plan.id, planName: plan.name, status: "ACTIVE", source: "FREE",
      startsAt: new Date(Date.now() - DAY), expiresAt: new Date(Date.now() + 30 * DAY),
      maxProperties: 2, maxPhotos: 10, featuredLimit: 0, planSnapshot: {},
    } });
    const property = (slug: string) => prisma.property.create({ data: {
      slug, ownerId: owner.id, createdByRole: "AGENT", operationType: "SALE", propertyType: "HOUSE", title: slug,
      description: "Publicación de prueba", price: 1000, currency: "BOB", status: "PUBLISHED", subscriptionId: coverage.id,
    } });
    const [one, two] = await Promise.all([property("agenda-propiedad-uno"), property("agenda-propiedad-dos")]);
    const date = meetingDay(new Date(Date.now() + DAY));
    const day = new Date(`${date}T12:00:00Z`).getUTCDay();
    await service.saveSchedule(owner.id, { duration: 30, windows: [{ day, start: "09:00", end: "11:00" }], blockedDates: [] });
    const [slot, proposed] = await service.publicSlots(one.id, date);
    expect(slot.startsAt.toISOString()).toBe(`${date}T13:00:00.000Z`);

    const request = { mode: "VISIT" as const, startsAt: slot.startsAt.toISOString(), name: "Interesado", email: "agenda-guest@example.test", phone: "+59170000000" };
    const results = await Promise.allSettled([service.request(one.id, request), service.request(two.id, request)]);
    const booked = results.find(result => result.status === "fulfilled");
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    if (!booked || booked.status !== "fulfilled") throw new Error("Reserva ausente");
    const id = booked.value.id;
    await expect(service.change(other.id, id, { action: "approve" })).rejects.toThrow("No se encontró");
    await expect(service.change(owner.id, id, { action: "approve" })).resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(service.change(owner.id, id, { action: "propose", startsAt: proposed.startsAt.toISOString() })).resolves.toMatchObject({ status: "RESCHEDULING" });

    const notice = await prisma.notificationOutbox.findFirstOrThrow({ where: { eventKey: { startsWith: `meeting:${id}:propose:` } } });
    const token = notice.text.match(/#token=([a-f0-9]{64})/)?.[1];
    expect(token).toBeDefined();
    expect((await service.list(owner.id, date))[0]).not.toHaveProperty("proposalHash");
    await expect(service.respond({ token: token!, decision: "accept" })).resolves.toEqual({ status: "CONFIRMED" });
    await expect(service.respond({ token: token!, decision: "reject" })).rejects.toThrow("ya se utilizó");
    await expect(service.publicSlots(two.id, date)).resolves.not.toContainEqual(proposed);

    const soon = new Date(Date.now() + 20 * 60_000);
    await prisma.meeting.update({ where: { id }, data: { startsAt: soon, endsAt: new Date(soon.getTime() + 30 * 60_000) } });
    await service.remind();
    await service.remind();
    await expect(prisma.notificationOutbox.count({ where: { eventKey: { startsWith: `meeting:${id}:reminder:` } } })).resolves.toBe(2);
    await expect(service.change(owner.id, id, { action: "cancel" })).resolves.toMatchObject({ status: "CANCELLED" });
    await service.saveSchedule(owner.id, { duration: 30, windows: [{ day, start: "09:00", end: "11:00" }], blockedDates: [date] });
    await expect(service.publicSlots(one.id, date)).resolves.toEqual([]);
  });
});
