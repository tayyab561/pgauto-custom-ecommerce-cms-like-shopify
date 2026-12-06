import { Module } from '@nestjs/common';
import { InventoryModule } from '../inventory/inventory.module';
import { StorefrontController } from './storefront.controller';
import { StorefrontService } from './storefront.service';

/** M8: public catalog reads for the storefront (docs/modules/storefront.md). */
@Module({
  imports: [InventoryModule],
  controllers: [StorefrontController],
  providers: [StorefrontService],
  exports: [StorefrontService],
})
export class StorefrontModule {}
