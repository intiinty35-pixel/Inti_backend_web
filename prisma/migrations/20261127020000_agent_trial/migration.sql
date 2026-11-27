BEGIN;

ALTER TABLE "billing_settings"
  ADD COLUMN "trialEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "trialDays" INTEGER NOT NULL DEFAULT 90,
  ADD COLUMN "trialPlanId" TEXT,
  ADD CONSTRAINT "billing_settings_trial_days_check" CHECK ("trialDays" BETWEEN 1 AND 365);

CREATE UNIQUE INDEX "subscriptions_one_trial_per_user" ON "subscriptions" ("userId") WHERE "source" = 'TRIAL';

ALTER TABLE "subscriptions"
  DROP CONSTRAINT "subscriptions_source_check",
  ADD CONSTRAINT "subscriptions_source_check" CHECK (
    ("source" IN ('MANUAL', 'CULQI_TEST') AND "orderId" IS NOT NULL)
    OR ("source" IN ('FREE', 'TRIAL') AND "orderId" IS NULL)
  );

COMMIT;
