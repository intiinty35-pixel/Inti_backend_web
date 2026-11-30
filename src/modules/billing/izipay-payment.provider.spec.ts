import { createHmac } from "node:crypto";
import { IzipayPaymentProvider, type IzipayAnswer } from "./izipay-payment.provider";

const sign = (raw: string, key: string) => createHmac("sha256", key).update(raw, "utf8").digest("hex");

describe("Izipay", () => {
  const provider = new IzipayPaymentProvider();
  const order = { number: "INTI-ABC123", amountCents: 432 };
  const paid: IzipayAnswer = {
    orderStatus: "PAID",
    orderDetails: { orderId: "INTI-ABC123", orderTotalAmount: 432, orderCurrency: "USD" },
    transactions: [{ uuid: "tx-1", status: "PAID", detailedStatus: "AUTHORISED", amount: 432, currency: "USD" }],
  };

  beforeEach(() => {
    jest.replaceProperty(process, "env", {
      ...process.env, IZIPAY_MODE: "TEST", IZIPAY_USERNAME: "12345678",
      IZIPAY_PASSWORD_TEST: "testpassword_secret", IZIPAY_PUBLIC_KEY_TEST: "testpublickey_x", IZIPAY_HMAC_KEY_TEST: "hmac-secret",
      IZIPAY_PASSWORD_PROD: "", IZIPAY_PUBLIC_KEY_PROD: "", IZIPAY_HMAC_KEY_PROD: "",
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it("stays disabled until every credential of the active mode is set, and never exposes secrets", () => {
    expect(provider.available).toBe(true);
    expect(JSON.stringify(provider.publicConfig())).not.toMatch(/secret/);
    process.env.IZIPAY_MODE = "PRODUCTION";
    expect(provider.available).toBe(false);
    expect(provider.publicConfig()).toEqual({ available: false });
  });

  it("sends the public key to the form with the shop number prefix, without duplicating it", () => {
    expect(provider.publicConfig()).toMatchObject({ publicKey: "12345678:testpublickey_x" });
    process.env.IZIPAY_PUBLIC_KEY_TEST = "12345678:testpublickey_x";
    expect(provider.publicConfig()).toMatchObject({ publicKey: "12345678:testpublickey_x" });
    process.env.IZIPAY_PUBLIC_KEY_TEST = "testpublickey_x";
    expect(provider.publicConfig()).toMatchObject({ publicKey: "12345678:testpublickey_x" });
  });

  it("validates the browser signature with the HMAC key and the IPN signature with the password", () => {
    const raw = JSON.stringify(paid);
    expect(provider.verifySignature(raw, sign(raw, "hmac-secret"), "sha256_hmac", "sha256_hmac")).toBe(true);
    expect(provider.verifySignature(raw, sign(raw, "testpassword_secret"), "password", "sha256_hmac")).toBe(true);
  });

  it("rejects tampered answers, wrong keys, wrong algorithms and malformed hashes", () => {
    const raw = JSON.stringify(paid);
    const tampered = raw.replace('"PAID"', '"PAID" ');
    expect(provider.verifySignature(tampered, sign(raw, "hmac-secret"), "sha256_hmac", "sha256_hmac")).toBe(false);
    expect(provider.verifySignature(raw, sign(raw, "other"), "sha256_hmac", "sha256_hmac")).toBe(false);
    expect(provider.verifySignature(raw, sign(raw, "hmac-secret"), "password", "sha256_hmac")).toBe(false);
    expect(provider.verifySignature(raw, sign(raw, "hmac-secret"), "sha256_hmac", "sha1")).toBe(false);
    expect(provider.verifySignature(raw, "abc", "sha256_hmac", "sha256_hmac")).toBe(false);
    expect(provider.verifySignature(undefined, undefined, undefined, undefined)).toBe(false);
  });

  it("approves only a PAID order whose number, amount and currency match exactly", () => {
    expect(provider.evaluate(paid, order)).toEqual({ kind: "PAID", transactionId: "tx-1" });
    expect(provider.evaluate({ ...paid, orderDetails: { ...paid.orderDetails, orderTotalAmount: 100 } }, order)).toMatchObject({ kind: "MISMATCH" });
    expect(provider.evaluate({ ...paid, orderDetails: { ...paid.orderDetails, orderCurrency: "PEN" } }, order)).toMatchObject({ kind: "MISMATCH" });
    expect(provider.evaluate({ ...paid, transactions: [{ ...paid.transactions![0], amount: 1 }] }, order)).toMatchObject({ kind: "MISMATCH" });
    expect(provider.evaluate(paid, { ...order, number: "INTI-OTHER" })).toMatchObject({ kind: "MISMATCH" });
  });

  it("does not approve unpaid or in-progress orders and reports refusals once per transaction", () => {
    const unpaid: IzipayAnswer = { ...paid, orderStatus: "UNPAID", transactions: [{ uuid: "tx-2", status: "UNPAID", detailedStatus: "REFUSED", errorCode: "PSP_100", amount: 432, currency: "USD" }] };
    expect(provider.evaluate(unpaid, order)).toMatchObject({ kind: "REFUSED", transactionId: "tx-2", code: "PSP_100" });
    expect(provider.evaluate({ ...paid, orderStatus: "RUNNING", transactions: [] }, order)).toEqual({ kind: "PENDING" });
    expect(provider.evaluate({ ...paid, orderStatus: "UNPAID" }, order)).toEqual({ kind: "PENDING" });
  });

  it("creates the form token with Basic auth and a server-fixed USD amount", async () => {
    const fetchMock = jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ status: "SUCCESS", answer: { formToken: "token-1" } }));
    await expect(provider.createFormToken({ orderNumber: "INTI-ABC123", amountCents: 432, email: "a@example.test", customerReference: "user-1" })).resolves.toBe("token-1");
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://api.micuentaweb.pe/api-payment/V4/Charge/CreatePayment");
    expect((init!.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("12345678:testpassword_secret").toString("base64")}`);
    expect(JSON.parse(String(init!.body))).toMatchObject({ amount: 432, currency: "USD", orderId: "INTI-ABC123" });
  });

  it("treats an unknown order in Order/Get as null instead of failing", async () => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ status: "ERROR", answer: { errorCode: "PSP_010" } }, { status: 404 }));
    await expect(provider.getOrder("INTI-NOPE")).resolves.toBeNull();
  });
});
