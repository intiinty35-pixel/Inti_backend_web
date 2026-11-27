import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import type { GatewayChargeRequest, GatewayChargeResult, PaymentProvider } from "./payment-provider";

interface CulqiCharge {
  object?: string;
  id?: string;
  amount?: number;
  currency_code?: string;
  amount_refunded?: number;
  capture?: boolean;
  metadata?: { order_id?: string };
}

interface CulqiEvent {
  object?: string;
  id?: string;
  type?: string;
  data?: CulqiCharge | string;
}

@Injectable()
export class CulqiPaymentProvider implements PaymentProvider {
  /** El pago con tarjeta está disponible para todos los usuarios cuando las llaves de Culqi están completas. */
  checkoutKeyForUser(_userId: string) {
    return this.checkoutKey;
  }

  /** Llave pública de Culqi. Las llaves de pruebas (pk_test_/sk_test_) o de producción (pk_live_/sk_live_) deben ser del mismo modo. */
  get checkoutKey() {
    const publicKey = process.env.CULQI_PUBLIC_KEY?.trim();
    const secretKey = process.env.CULQI_SECRET_KEY?.trim();
    if (!publicKey || !secretKey) return undefined;
    const mode = publicKey.startsWith("pk_live_") ? "live" : publicKey.startsWith("pk_test_") ? "test" : undefined;
    return mode && secretKey.startsWith(`sk_${mode}_`) ? publicKey : undefined;
  }

  async charge(input: GatewayChargeRequest): Promise<GatewayChargeResult> {
    if (!this.checkoutKey) throw new ServiceUnavailableException("El pago con tarjeta no está configurado.");
    try {
      const response = await fetch("https://api.culqi.com/v2/charges", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.CULQI_SECRET_KEY?.trim()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: input.amount,
          currency_code: input.currency,
          email: input.email,
          source_id: input.token,
          capture: true,
          metadata: { order_id: input.orderId },
          ...(input.deviceId ? { antifraud_details: { device_finger_print_id: input.deviceId } } : {}),
          ...(input.authentication ? { authentication_3DS: input.authentication } : {}),
        }),
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      });
      if (response.status === 402) return { status: "REJECTED", reason: "Culqi rechazó el pago con esta tarjeta." };
      if (response.status === 400 || response.status === 422) return { status: "REJECTED", reason: "Culqi rechazó los datos del pago." };
      if (response.status !== 201 && response.status !== 200) return { status: "PENDING" };
      const charge = await response.json() as CulqiCharge;
      if (response.status === 200 && charge.object !== "charge") {
        return input.deviceId && !input.authentication ? { status: "AUTHENTICATION_REQUIRED" } : { status: "REJECTED", reason: "Culqi requiere completar la autenticación de la tarjeta." };
      }
      if (!charge.id || !this.matches(charge, charge.id, input)) return { status: "PENDING" };
      return { status: "APPROVED", chargeId: charge.id };
    } catch {
      return { status: "PENDING" };
    }
  }

  async verify(chargeId: string, order: Pick<GatewayChargeRequest, "orderId" | "amount" | "currency">) {
    if (!this.checkoutKey || !/^chr_(?:test|live)_[a-zA-Z0-9]+$/.test(chargeId)) return false;
    try {
      const response = await fetch(`https://api.culqi.com/v2/charges/${chargeId}`, {
        headers: { Authorization: `Bearer ${process.env.CULQI_SECRET_KEY?.trim()}` },
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      });
      return response.ok && this.matches(await response.json() as CulqiCharge, chargeId, order);
    } catch {
      return false;
    }
  }

  async approvedEvent(eventId: string) {
    if (!this.checkoutKey || !/^evt_(?:test|live)_[a-zA-Z0-9]{1,80}$/.test(eventId)) return null;
    const response = await fetch(`https://api.culqi.com/v2/events/${eventId}`, {
      headers: { Authorization: `Bearer ${process.env.CULQI_SECRET_KEY?.trim()}` },
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    }).catch(() => null);
    if (response?.status === 404) return null;
    if (!response?.ok) throw new ServiceUnavailableException("No se pudo verificar el evento con Culqi.");
    const event = await response.json() as CulqiEvent;
    if (event.object !== "event" || event.id !== eventId ||
      !["charge.creation.succeeded", "charge.capture.succeeded"].includes(event.type ?? "")) return null;
    const charge = typeof event.data === "string" ? JSON.parse(event.data) as CulqiCharge : event.data;
    const orderId = charge?.metadata?.order_id;
    return typeof orderId === "string" && typeof charge?.id === "string" ? { orderId, chargeId: charge.id } : null;
  }

  private matches(charge: CulqiCharge, chargeId: string, expected: Pick<GatewayChargeRequest, "orderId" | "amount" | "currency">) {
    return charge.object === "charge" && /^chr_(?:test|live)_[a-zA-Z0-9]+$/.test(chargeId) && charge.id === chargeId &&
      charge.amount === expected.amount && charge.currency_code === expected.currency && charge.amount_refunded === 0 &&
      charge.capture === true && charge.metadata?.order_id === expected.orderId;
  }
}
