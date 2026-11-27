import type { Prisma } from "@prisma/client";
import { DAY_MS, subscriptionPeriod } from "./billing.rules";
import { audit, json, movePublications } from "./billing.store";

export async function grantTrialOnRegistration(tx: Prisma.TransactionClient, userId: string, createdAt: Date) {
  const settings = await tx.billingSettings.findUnique({ where: { id: "billing" } });
  if (!settings?.trialEnabled || !settings.trialPlanId) return;
  const plan = await tx.commercialPlan.findFirst({ where: { id: settings.trialPlanId, isActive: true, archivedAt: null, priceAmount: { gt: 0 } } });
  if (!plan) return;

  const { maxProperties, maxProjects, maxPhotos, featuredLimit } = plan;
  const trial = await tx.subscription.create({ data: {
    userId, planId: plan.id, source: "TRIAL", status: "ACTIVE",
    startsAt: createdAt, expiresAt: new Date(createdAt.getTime() + settings.trialDays * DAY_MS),
    planName: plan.name, maxProperties, maxProjects, maxPhotos, featuredLimit,
    planSnapshot: json({
      id: plan.id, name: plan.name, description: plan.description, benefits: plan.benefits,
      priceAmount: "0.00", priceBOB: "0.00", priceCurrency: plan.priceCurrency, durationDays: settings.trialDays,
      maxProperties, maxProjects, maxPhotos, featuredLimit,
    }),
  } });
  await audit(tx, "SYSTEM", trial.id, "TRIAL_GRANTED", userId, undefined, trial);
  return trial;
}

export async function continueOnFreePlan(tx: Prisma.TransactionClient, userId: string, now: Date) {
  const user = await tx.user.findUnique({ where: { id: userId }, select: { isActive: true, accountStatus: true, role: true } });
  if (!user?.isActive || user.accountStatus !== "ACTIVE" || user.role !== "AGENT") return;
  const paidOrScheduled = await tx.subscription.findFirst({ where: { userId, status: { in: ["ACTIVE", "PENDING"] }, expiresAt: { gt: now } } });
  if (paidOrScheduled) return;
  const plan = await tx.commercialPlan.findFirst({ where: { isActive: true, archivedAt: null, priceAmount: 0 }, orderBy: [{ displayOrder: "asc" }, { slot: "asc" }] });
  if (!plan) return;
  const { maxProperties, maxProjects, maxPhotos, featuredLimit } = plan;
  const subscription = await tx.subscription.create({ data: {
    userId, planId: plan.id, source: "FREE", ...subscriptionPeriod(now),
    planName: plan.name, maxProperties, maxProjects, maxPhotos, featuredLimit,
    planSnapshot: json({
      id: plan.id, name: plan.name, description: plan.description, benefits: plan.benefits,
      priceAmount: "0.00", priceBOB: "0.00", priceCurrency: plan.priceCurrency, durationDays: 30,
      maxProperties, maxProjects, maxPhotos, featuredLimit,
    }),
  } });
  await movePublications(tx, userId, subscription);
  await audit(tx, "SYSTEM", subscription.id, "FREE_PLAN_AUTOMATIC", userId, undefined, subscription);
}
