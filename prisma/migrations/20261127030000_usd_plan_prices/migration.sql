BEGIN;

ALTER TABLE "commercial_plans" ALTER COLUMN "priceCurrency" SET DEFAULT 'USD';

UPDATE "commercial_plans"
SET "priceCurrency" = 'USD', "priceBOB" = NULL, "updatedAt" = CURRENT_TIMESTAMP
WHERE "priceCurrency" = 'BOB' AND "priceAmount" = 0;

UPDATE "commercial_plans" AS plan
SET "priceCurrency" = 'USD',
    "priceAmount" = ROUND(plan."priceAmount" / settings."bobPerUsd", 2),
    "priceBOB" = NULL,
    "updatedAt" = CURRENT_TIMESTAMP
FROM "billing_settings" AS settings
WHERE plan."priceCurrency" = 'BOB' AND plan."priceAmount" > 0
  AND settings."id" = 'billing' AND settings."bobPerUsd" > 0
  AND ROUND(plan."priceAmount" / settings."bobPerUsd", 2) BETWEEN 0.01 AND 9999999999.99;

COMMIT;
