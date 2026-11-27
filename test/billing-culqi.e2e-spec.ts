import { Prisma } from "@prisma/client";
import { PrismaService } from "../src/infrastructure/persistence/prisma.service";
import { RegisterAccountUseCase } from "../src/modules/auth/application/register-account.use-case";
import { BillingMaintenanceService } from "../src/modules/billing/billing-maintenance.service";
import { BillingOrdersService } from "../src/modules/billing/billing-orders.service";
import { CulqiPaymentProvider } from "../src/modules/billing/culqi-payment.provider";
import { ManualPaymentProviders } from "../src/modules/billing/manual-payment.provider";

const databaseUrl = process.env.BILLING_TEST_DATABASE_URL;

(databaseUrl ? describe : describe.skip)("Billing with PostgreSQL and simulated Culqi responses", () => {
  let prisma: PrismaService;
  const professional = "inti-plan-professional";

  beforeAll(() => {
    const url = new URL(databaseUrl!);
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/inti_billing_test") throw new Error("Use the disposable local database inti_billing_test.");
    prisma = new PrismaService({ datasourceUrl: databaseUrl });
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => { await prisma?.$disconnect(); });

  it("grants the trial, verifies concurrent checkout once, and falls back to free when coverage ends", async () => {
    await prisma.billingSettings.upsert({
      where: { id: "billing" },
      create: { id: "billing", bobPerUsd: 6.95, trialEnabled: true, trialPlanId: professional },
      update: { bobPerUsd: 6.95, trialEnabled: true, trialPlanId: professional },
    });
    await prisma.commercialPlan.update({ where: { id: professional }, data: { priceCurrency: "USD", priceAmount: "4.32", priceBOB: null } });
    const user = await new RegisterAccountUseCase(prisma).execute({
      email: `agent-${crypto.randomUUID()}@example.test`, name: "Agent Test", password: "password-example", role: "AGENT",
    });
    const trial = await prisma.subscription.findFirstOrThrow({ where: { userId: user.id } });
    expect(trial).toMatchObject({ source: "TRIAL", status: "ACTIVE", orderId: null });
    expect(trial.expiresAt.getTime() - trial.startsAt.getTime()).toBe(90 * 86400000);
    await expect(prisma.notificationOutbox.findUnique({ where: { eventKey: `account:${user.id}:welcome` } })).resolves.toMatchObject({
      recipient: user.email, text: expect.stringContaining("Tu plan de prueba"),
    });
    await expect(prisma.paymentOrder.count({ where: { userId: user.id } })).resolves.toBe(0);

    const culqi = new CulqiPaymentProvider();
    jest.spyOn(culqi, "checkoutKey", "get").mockReturnValue("pk_test_example");
    const charge = jest.spyOn(culqi, "charge").mockResolvedValue({ status: "PENDING" });
    const orders = new BillingOrdersService(prisma, new ManualPaymentProviders(), culqi);
    const order = await orders.create(user.id, { planId: professional, methodId: "culqi-test", currency: "USD" });
    const submit = () => orders.chargeWithCulqi(order.id, user.id, "tkn_test_example");
    await expect(Promise.all([submit(), submit()])).resolves.toEqual([{ status: "UNDER_REVIEW" }, { status: "UNDER_REVIEW" }]);
    expect(charge).toHaveBeenCalledTimes(1);
    await expect(prisma.subscription.count({ where: { orderId: order.id } })).resolves.toBe(0);

    const reference = `chr_test_${crypto.randomUUID().replaceAll("-", "")}`;
    jest.spyOn(culqi, "approvedEvent").mockResolvedValue({ orderId: order.id, chargeId: reference });
    const verify = jest.spyOn(culqi, "verify").mockResolvedValue(true);
    await orders.receiveCulqiEvent("evt_test_example");
    await orders.receiveCulqiEvent("evt_test_example");
    expect(verify).toHaveBeenCalledTimes(1);
    await expect(prisma.paymentOrder.findUnique({ where: { id: order.id } })).resolves.toMatchObject({ status: "APPROVED", gatewayChargeId: reference });
    const paid = await prisma.subscription.findUniqueOrThrow({ where: { orderId: order.id } });
    expect(paid).toMatchObject({ status: "ACTIVE", source: "CULQI_TEST" });
    await expect(prisma.subscription.findUnique({ where: { id: trial.id } })).resolves.toMatchObject({ status: "CANCELLED" });

    charge.mockResolvedValueOnce({ status: "REJECTED", reason: "Tarjeta de prueba rechazada" });
    const rejected = await orders.create(user.id, { planId: professional, methodId: "culqi-test", currency: "USD" });
    await expect(orders.chargeWithCulqi(rejected.id, user.id, "tkn_test_declined")).resolves.toEqual({ status: "REJECTED" });
    await expect(prisma.subscription.findUnique({ where: { orderId: rejected.id } })).resolves.toBeNull();

    await prisma.subscription.update({ where: { id: paid.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await new BillingMaintenanceService(prisma).expire();
    await expect(prisma.subscription.findFirst({ where: { userId: user.id, status: "ACTIVE" } })).resolves.toMatchObject({ source: "FREE", orderId: null });
    expect(order.amount).toEqual(new Prisma.Decimal("4.32"));
  });

  it("binds 3DS to the original token and fingerprint and submits the second charge once", async () => {
    const planId = "inti-plan-professional";
    await prisma.billingSettings.upsert({ where: { id: "billing" }, create: { id: "billing", bobPerUsd: 6.95 }, update: { bobPerUsd: 6.95 } });
    await prisma.commercialPlan.update({ where: { id: planId }, data: { priceCurrency: "USD", priceAmount: "4.32", priceBOB: null } });
    const user = await new RegisterAccountUseCase(prisma).execute({
      email: `3ds-${crypto.randomUUID()}@example.test`, name: "Agent Test", password: "password-example", role: "AGENT",
    });
    const culqi = new CulqiPaymentProvider();
    jest.spyOn(culqi, "checkoutKey", "get").mockReturnValue("pk_test_example");
    const charge = jest.spyOn(culqi, "charge")
      .mockResolvedValueOnce({ status: "AUTHENTICATION_REQUIRED" })
      .mockResolvedValueOnce({ status: "APPROVED", chargeId: `chr_test_${crypto.randomUUID().replaceAll("-", "")}` });
    const orders = new BillingOrdersService(prisma, new ManualPaymentProviders(), culqi);
    const order = await orders.create(user.id, { planId, methodId: "culqi-test", currency: "USD" });
    const token = "tkn_test_example";
    const device = crypto.randomUUID();
    const authentication = { eci: "05", xid: "transaction", cavv: "example", protocolVersion: "2.1.0" };
    await expect(orders.chargeWithCulqi(order.id, user.id, token, device)).resolves.toEqual({ status: "AUTHENTICATION_REQUIRED" });
    await expect(prisma.subscription.findUnique({ where: { orderId: order.id } })).resolves.toBeNull();
    await orders.chargeWithCulqi(order.id, user.id, token, crypto.randomUUID(), authentication);
    expect(charge).toHaveBeenCalledTimes(1);
    const authenticate = () => orders.chargeWithCulqi(order.id, user.id, token, device, authentication);
    await Promise.all([authenticate(), authenticate()]);
    expect(charge).toHaveBeenCalledTimes(2);
    await expect(prisma.subscription.findUnique({ where: { orderId: order.id } })).resolves.toMatchObject({ status: "ACTIVE" });
    await expect(prisma.paymentOrder.findUnique({ where: { id: order.id } })).resolves.toMatchObject({ gatewayChallengeHash: null });
  });
});
