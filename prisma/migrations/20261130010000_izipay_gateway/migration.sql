BEGIN;

-- Izipay sustituye a la pasarela anterior. Se conserva el valor histórico CULQI_TEST para las suscripciones ya emitidas.
ALTER TABLE "subscriptions"
  DROP CONSTRAINT "subscriptions_source_check",
  ADD CONSTRAINT "subscriptions_source_check" CHECK (
    ("source" IN ('MANUAL', 'CULQI_TEST', 'IZIPAY') AND "orderId" IS NOT NULL)
    OR ("source" IN ('FREE', 'TRIAL') AND "orderId" IS NULL)
  );

COMMIT;
