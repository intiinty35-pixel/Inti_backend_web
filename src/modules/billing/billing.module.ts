import { Global, Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { BillingCatalogService } from "./billing-catalog.service";
import { BillingDiscountsService } from "./billing-discounts.service";
import { BillingOrdersService } from "./billing-orders.service";
import { BillingAccountsService } from "./billing-accounts.service";
import { BillingMaintenanceService } from "./billing-maintenance.service";
import { PaymentReceiptsService } from "./payment-receipts.service";
import { SubscriptionPolicyService } from "./subscription-policy.service";
import { ManualPaymentProviders } from "./manual-payment.provider";
import { IzipayPaymentProvider } from "./izipay-payment.provider";
import { BillingAdminController, BillingCatalogController, BillingController, BillingRateGuard, IzipayIpnController } from "./billing.controller";

@Global()
@Module({
  imports: [AuthModule],
  controllers: [BillingCatalogController, BillingController, BillingAdminController, IzipayIpnController],
  providers: [BillingCatalogService, BillingOrdersService, BillingDiscountsService, BillingAccountsService, BillingMaintenanceService, PaymentReceiptsService, SubscriptionPolicyService, ManualPaymentProviders, IzipayPaymentProvider, BillingRateGuard],
  exports: [SubscriptionPolicyService, BillingAccountsService],
})
export class BillingModule {}
