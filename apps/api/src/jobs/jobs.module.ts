import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog/catalog.module';
import { MediaModule } from '../media/media.module';
import { InventoryModule } from '../inventory/inventory.module';
import { CheckoutModule } from '../checkout/checkout.module';
import { PaymentsModule } from '../payments/payments.module';
import { FeedsModule } from '../feeds/feeds.module';
import { JobDispatcherService } from './job-dispatcher.service';

@Module({
  imports: [
    CatalogModule,
    MediaModule,
    InventoryModule,
    CheckoutModule,
    PaymentsModule,
    FeedsModule,
  ],
  providers: [JobDispatcherService],
  exports: [JobDispatcherService],
})
export class JobsModule {}
