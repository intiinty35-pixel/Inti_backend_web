export interface GatewayChargeRequest {
  orderId: string;
  amount: number;
  currency: "USD";
  email: string;
  token: string;
  deviceId?: string;
  authentication?: GatewayAuthentication;
}

export interface GatewayAuthentication {
  eci: string;
  xid: string;
  cavv: string;
  protocolVersion: string;
  directoryServerTransactionId?: string;
}

export type GatewayChargeResult =
  | { status: "APPROVED"; chargeId: string }
  | { status: "REJECTED"; reason: string }
  | { status: "AUTHENTICATION_REQUIRED" }
  | { status: "PENDING" };

export interface PaymentProvider {
  charge(input: GatewayChargeRequest): Promise<GatewayChargeResult>;
  verify(chargeId: string, order: Pick<GatewayChargeRequest, "orderId" | "amount" | "currency">): Promise<boolean>;
}
