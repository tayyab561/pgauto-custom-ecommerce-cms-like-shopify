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

@Module({
  imports: [
    InfraModule,
    AuditModule,
    AuthModule,
    CatalogModule,
    MediaModule,
    InventoryModule,
    CheckoutModule,
    PaymentsModule,
    JobsModule,
    HealthModule,
  ],
})
export class AppModule {}
