import { Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { createHmac, timingSafeEqual } from "node:crypto";

/** Transacción dentro de la respuesta («answer») de la API REST de Izipay (Micuentaweb V4). */
export interface IzipayTransaction {
  uuid?: string;
  status?: string;
  detailedStatus?: string;
  amount?: number;
  currency?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  detailedErrorMessage?: string | null;
}

export interface IzipayAnswer {
  orderStatus?: string;
  orderDetails?: { orderId?: string | null; orderTotalAmount?: number; orderCurrency?: string };
  transactions?: IzipayTransaction[];
}

export type IzipayMode = "TEST" | "PRODUCTION";

export interface IzipayExpectedOrder {
  /** Número de orden interno (se envía a Izipay como orderId). */
  number: string;
  /** Importe en centavos de dólar. */
  amountCents: number;
}

export type IzipayOutcome =
  | { kind: "PAID"; transactionId: string }
  | { kind: "REFUSED"; transactionId: string; reason: string; code?: string }
  | { kind: "MISMATCH"; detail: string }
  | { kind: "PENDING" };

const SIGNATURE_ALGORITHM = "sha256_hmac";

@Injectable()
export class IzipayPaymentProvider {
  private readonly logger = new Logger(IzipayPaymentProvider.name);

  get mode(): IzipayMode {
    return (process.env.IZIPAY_MODE ?? "").trim().toUpperCase() === "PRODUCTION" ? "PRODUCTION" : "TEST";
  }

  /** Credenciales del modo activo. Si falta alguna, el pago con tarjeta queda desactivado. */
  private get credentials() {
    const suffix = this.mode === "PRODUCTION" ? "PROD" : "TEST";
    const read = (name: string) => process.env[name]?.trim() || undefined;
    const username = read("IZIPAY_USERNAME");
    const password = read(`IZIPAY_PASSWORD_${suffix}`);
    const publicKey = read(`IZIPAY_PUBLIC_KEY_${suffix}`);
    const hmacKey = read(`IZIPAY_HMAC_KEY_${suffix}`);
    return username && password && publicKey && hmacKey ? { username, password, publicKey, hmacKey } : undefined;
  }

  get available() {
    return !!this.credentials;
  }

  private get apiBase() {
    return (process.env.IZIPAY_API_BASE?.trim() || "https://api.micuentaweb.pe").replace(/\/+$/, "");
  }

  private get staticBase() {
    return (process.env.IZIPAY_STATIC_BASE?.trim() || "https://static.micuentaweb.pe").replace(/\/+$/, "");
  }

  /** Datos públicos para montar el formulario seguro de Izipay en el navegador. Nunca incluye contraseñas ni la clave HMAC. */
  publicConfig() {
    const credentials = this.credentials;
    if (!credentials) return { available: false as const };
    const client = `${this.staticBase}/static/js/krypton-client/V4.0`;
    return {
      available: true as const,
      mode: this.mode,
      // El formulario exige la clave completa «NÚMERO_DE_TIENDA:testpublickey_…»; si se guardó sin el prefijo, se añade.
      publicKey: credentials.publicKey.includes(":") ? credentials.publicKey : `${credentials.username}:${credentials.publicKey}`,
      scriptUrl: `${client}/stable/kr-payment-form.min.js`,
      themeCssUrl: `${client}/ext/classic.css`,
      themeScriptUrl: `${client}/ext/classic.js`,
    };
  }

  /** Crea el formToken con el que el navegador abre el formulario. El importe, la moneda y la orden los fija el servidor. */
  async createFormToken(input: { orderNumber: string; amountCents: number; email: string; customerReference: string }) {
    const answer = await this.post<{ formToken?: string }>("/api-payment/V4/Charge/CreatePayment", {
      amount: input.amountCents,
      currency: "USD",
      orderId: input.orderNumber,
      customer: { email: input.email, reference: input.customerReference },
      formAction: "PAYMENT",
    });
    if (!answer?.formToken) throw new ServiceUnavailableException("No pudimos iniciar el pago con tarjeta. Inténtalo de nuevo en unos minutos.");
    return answer.formToken;
  }

  /** Consulta el estado de una orden en Izipay (conciliación). Devuelve null si Izipay no la conoce. */
  async getOrder(orderNumber: string): Promise<IzipayAnswer | null> {
    return this.post<IzipayAnswer>("/api-payment/V4/Order/Get", { orderId: orderNumber }, true);
  }

  /**
   * Valida la firma de una respuesta (navegador o IPN) sobre el texto exacto de `kr-answer`.
   * El navegador firma con la clave HMAC-SHA-256 (`sha256_hmac`) y el IPN con la contraseña de la API REST (`password`).
   */
  verifySignature(rawAnswer: unknown, hash: unknown, hashKey: unknown, algorithm: unknown) {
    const credentials = this.credentials;
    if (!credentials || typeof rawAnswer !== "string" || typeof hash !== "string" || algorithm !== SIGNATURE_ALGORITHM) return false;
    const key = hashKey === "password" ? credentials.password : hashKey === SIGNATURE_ALGORITHM ? credentials.hmacKey : undefined;
    if (!key || !/^[0-9a-f]{64}$/i.test(hash)) return false;
    const expected = createHmac("sha256", key).update(rawAnswer, "utf8").digest();
    return timingSafeEqual(expected, Buffer.from(hash, "hex"));
  }

  /** Interpreta una respuesta ya autenticada y la compara con la orden esperada (número, importe y moneda). */
  evaluate(answer: IzipayAnswer, expected: IzipayExpectedOrder): IzipayOutcome {
    const details = answer.orderDetails;
    if (details?.orderId !== expected.number) return { kind: "MISMATCH", detail: "El número de orden no coincide." };
    const transactions = answer.transactions ?? [];
    const paid = transactions.find((item) => item.status === "PAID" && typeof item.uuid === "string" && item.uuid);
    if (answer.orderStatus === "PAID" || paid) {
      if (answer.orderStatus !== "PAID" || !paid?.uuid) return { kind: "PENDING" };
      if (details.orderTotalAmount !== expected.amountCents || details.orderCurrency !== "USD" || paid.amount !== expected.amountCents || paid.currency !== "USD") {
        return { kind: "MISMATCH", detail: `Importe o moneda distintos a la orden (${details.orderTotalAmount} ${details.orderCurrency}).` };
      }
      return { kind: "PAID", transactionId: paid.uuid };
    }
    const refused = [...transactions].reverse().find((item) => item.uuid && item.status === "UNPAID" && ["REFUSED", "ERROR", "EXPIRED", "CANCELLED"].includes(item.detailedStatus ?? ""));
    if (refused?.uuid) {
      this.logger.warn(`Izipay rechazó un intento de la orden ${expected.number}: ${refused.detailedStatus} ${refused.errorCode ?? ""} ${refused.errorMessage ?? ""}`.trim());
      return { kind: "REFUSED", transactionId: refused.uuid, reason: this.refusalMessage(refused), code: refused.errorCode ?? undefined };
    }
    return { kind: "PENDING" };
  }

  private refusalMessage(transaction: IzipayTransaction) {
    const base = transaction.detailedStatus === "EXPIRED" ? "El tiempo para pagar venció." : transaction.detailedStatus === "CANCELLED" ? "El pago fue cancelado." : "El banco emisor no aprobó el pago con esta tarjeta. Prueba con otra tarjeta.";
    return transaction.errorCode ? `${base} (código ${transaction.errorCode})` : base;
  }

  private async post<T>(path: string, body: object, nullOnFailure = false): Promise<T | null> {
    const credentials = this.credentials;
    if (!credentials) throw new ServiceUnavailableException("El pago con tarjeta no está configurado.");
    let response: Response;
    try {
      response = await fetch(`${this.apiBase}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      });
    } catch {
      throw new ServiceUnavailableException("No pudimos comunicarnos con Izipay. Inténtalo de nuevo en unos minutos.");
    }
    const payload = await response.json().catch(() => null) as { status?: string; answer?: T & { errorCode?: string; errorMessage?: string; detailedErrorMessage?: string } } | null;
    if (payload?.status === "SUCCESS" && payload.answer) return payload.answer;
    // Nunca se registran datos de tarjeta; solo el código y el mensaje técnico de Izipay.
    const detail = payload?.answer as { errorCode?: string; errorMessage?: string; detailedErrorMessage?: string } | undefined;
    this.logger.warn(`Izipay respondió ${response.status} en ${path}: ${detail?.errorCode ?? ""} ${detail?.errorMessage ?? ""} ${detail?.detailedErrorMessage ?? ""}`.trim());
    if (nullOnFailure && response.status < 500) return null;
    throw new ServiceUnavailableException("Izipay no pudo procesar la solicitud. Inténtalo de nuevo en unos minutos.");
  }
}
