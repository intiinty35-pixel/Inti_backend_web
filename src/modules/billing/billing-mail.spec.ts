import type { PrismaService } from "../../infrastructure/persistence/prisma.service";
import { BillingMaintenanceService } from "./billing-maintenance.service";

describe("Brevo email delivery", () => {
  const message = { id: "mail-1", recipient: "agent@example.test", subject: "Plan activo", text: "Tu plan está activo.", attempts: 0 };
  const outbox = {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    findMany: jest.fn().mockResolvedValue([message]),
    update: jest.fn().mockResolvedValue(message),
  };
  const service = new BillingMaintenanceService({ notificationOutbox: outbox } as unknown as PrismaService);

  beforeEach(() => {
    jest.clearAllMocks();
    jest.replaceProperty(process, "env", { ...process.env, BREVO_API_KEY: "test-key", BREVO_SENDER_EMAIL: "sabero@example.test", BREVO_SENDER_NAME: "Sabero Consulting" });
  });

  afterEach(() => jest.restoreAllMocks());

  it("sends through HTTPS and marks the message accepted by Brevo", async () => {
    const request = jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ messageId: "brevo-1" }, { status: 201 }));
    await service.deliver();
    expect(request).toHaveBeenCalledWith("https://api.brevo.com/v3/smtp/email", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ "api-key": "test-key" }),
      body: JSON.stringify({ sender: { email: "sabero@example.test", name: "Sabero Consulting" }, to: [{ email: message.recipient }], subject: message.subject, textContent: message.text }),
    }));
    expect(outbox.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "SENT" }) }));
  });

  it("requeues a rejected request", async () => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
    await service.deliver();
    expect(outbox.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PENDING", nextAttemptAt: expect.any(Date) }) }));
  });
});
