import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InventoryService } from './inventory.service';
import { AvailabilityService } from './availability.service';
import { AvailabilityRefreshListener } from './availability-refresh.listener';
import { SupplierProfilesService } from './supplier-profiles.service';
import { SupplierSyncService } from './supplier-sync.service';
import { InventoryController } from './inventory.controller';
import { SuppliersController, SyncRunsController } from './suppliers.controller';

@Module({
  imports: [AuthModule],
  controllers: [InventoryController, SuppliersController, SyncRunsController],
  providers: [
    InventoryService,
    AvailabilityService,
    AvailabilityRefreshListener,
    SupplierProfilesService,
    SupplierSyncService,
  ],
  exports: [InventoryService, AvailabilityService, SupplierProfilesService, SupplierSyncService],
})
export class InventoryModule {}
