import { CulqiPaymentProvider } from "./culqi-payment.provider";

describe("Culqi sandbox", () => {
  const provider = new CulqiPaymentProvider();
  const request = { orderId: "order-1", amount: 1000, currency: "USD" as const, token: "tkn_test_example", email: "agent@example.test" };
  const charge = { object: "charge", id: "chr_test_example", amount: 1000, currency_code: "USD", amount_refunded: 0, capture: true, metadata: { order_id: "order-1" } };

  beforeEach(() => {
    jest.replaceProperty(process, "env", { ...process.env, CULQI_TEST_ENABLED: "true", CULQI_PUBLIC_KEY: "pk_test_example", CULQI_SECRET_KEY: "sk_test_example" });
  });

  afterEach(() => jest.restoreAllMocks());

  it("only enables production-hosted sandbox checkout for explicitly allowed account IDs", () => {
    process.env.NODE_ENV = "production";
    expect(provider.checkoutKeyForUser("tester-1")).toBeUndefined();
    process.env.CULQI_TEST_USER_IDS = " tester-1, tester-2 ";
    expect(provider.checkoutKeyForUser("tester-1")).toBe("pk_test_example");
    expect(provider.checkoutKeyForUser("guest-1")).toBeUndefined();
  });

  it("refuses live keys", async () => {
    process.env.CULQI_SECRET_KEY = "sk_live_example";
    const fetchMock = jest.spyOn(globalThis, "fetch");
    await expect(provider.charge(request)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requests immediate capture and only returns approved for a matching charge", async () => {
    const fetchMock = jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(charge, { status: 201 }));
    await expect(provider.charge(request)).resolves.toEqual({ status: "APPROVED", chargeId: charge.id });
    expect(fetchMock).toHaveBeenCalledWith("https://api.culqi.com/v2/charges", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ amount: 1000, currency_code: "USD", email: request.email, source_id: request.token, capture: true, metadata: { order_id: request.orderId } }),
    }));
  });

  it.each([{ amount: 1 }, { currency_code: "PEN" }, { capture: false }, { amount_refunded: 500 }, { metadata: { order_id: "another-order" } }])("keeps mismatched charges pending", async (mismatch) => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ...charge, ...mismatch }, { status: 201 }));
    await expect(provider.charge(request)).resolves.toEqual({ status: "PENDING" });
  });

  it("does not retry an ambiguous result", async () => {
    const fetchMock = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("timeout"));
    await expect(provider.charge(request)).resolves.toEqual({ status: "PENDING" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("requests 3DS when the API requires authentication and forwards the second-step parameters", async () => {
    const deviceId = "755f8c81-a4db-4c84-8b8c-23f6b0196cfd";
    const authentication = { eci: "05", xid: "transaction", cavv: "example", protocolVersion: "2.1.0" };
    const fetchMock = jest.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ message: "3DS" }))
      .mockResolvedValueOnce(Response.json(charge, { status: 201 }));
    await expect(provider.charge({ ...request, deviceId })).resolves.toEqual({ status: "AUTHENTICATION_REQUIRED" });
    await expect(provider.charge({ ...request, deviceId, authentication })).resolves.toEqual({ status: "APPROVED", chargeId: charge.id });
    const body = fetchMock.mock.calls[1]?.[1]?.body;
    expect(JSON.parse(String(body))).toMatchObject({ source_id: request.token, antifraud_details: { device_finger_print_id: deviceId }, authentication_3DS: authentication });
  });

  it("verifies the charge from the merchant API during reconciliation", async () => {
    const fetchMock = jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(charge));
    await expect(provider.verify(charge.id, request)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(`https://api.culqi.com/v2/charges/${charge.id}`, expect.anything());
  });

  it("resolves webhook data using the authenticated event endpoint", async () => {
    const id = "evt_test_example";
    const fetchMock = jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      object: "event", id, type: "charge.creation.succeeded", data: JSON.stringify(charge),
    }));
    await expect(provider.approvedEvent(id)).resolves.toEqual({ orderId: request.orderId, chargeId: charge.id });
    expect(fetchMock).toHaveBeenCalledWith(`https://api.culqi.com/v2/events/${id}`, expect.objectContaining({
      headers: { Authorization: "Bearer sk_test_example" },
    }));
  });
});
