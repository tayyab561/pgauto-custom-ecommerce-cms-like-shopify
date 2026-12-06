import { Module } from '@nestjs/common';
import { HealthModule } from './health/health.module';
import { InfraModule } from './common/infra.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { CatalogModule } from './catalog/catalog.module';
import { MediaModule } from './media/media.module';
import { InventoryModule } from './inventory/inventory.module';
import { JobsModule } from './jobs/jobs.module';
import { CheckoutModule } from './checkout/checkout.module';
import { PaymentsModule } from './payments/payments.module';
import { EmailModule } from './email/email.module';
import { DiscountsModule } from './discounts/discounts.module';
import { OrdersModule } from './orders/orders.module';
import { StorefrontModule } from './storefront/storefront.module';
import { FeedsModule } from './feeds/feeds.module';
import { OpsModule } from './ops/ops.module';

@Module({
  imports: [
    InfraModule,
    AuditModule,
    EmailModule,
    AuthModule,
    CatalogModule,
    MediaModule,
    InventoryModule,
    CheckoutModule,
    PaymentsModule,
    DiscountsModule,
    OrdersModule,
    StorefrontModule,
    FeedsModule,
    JobsModule,
    OpsModule,
    HealthModule,
  ],
})
export class AppModule {}
