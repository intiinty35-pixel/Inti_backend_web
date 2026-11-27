ALTER TABLE "payment_orders"
  ALTER COLUMN "methodId" DROP NOT NULL,
  ADD COLUMN "gatewayChargeId" TEXT;

CREATE UNIQUE INDEX "payment_orders_gatewayChargeId_key" ON "payment_orders"("gatewayChargeId");
