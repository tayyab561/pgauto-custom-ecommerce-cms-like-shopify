import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog/catalog.module';
import { MediaModule } from '../media/media.module';
import { InventoryModule } from '../inventory/inventory.module';
import { JobDispatcherService } from './job-dispatcher.service';

@Module({
  imports: [CatalogModule, MediaModule, InventoryModule],
  providers: [JobDispatcherService],
  exports: [JobDispatcherService],
})
export class JobsModule {}
