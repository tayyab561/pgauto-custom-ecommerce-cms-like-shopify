import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import {
  adjustInventorySchema,
  listAvailabilityQuerySchema,
  listLedgerQuerySchema,
  listLevelsQuerySchema,
  type Actor,
  type AdjustInventoryInput,
  type ListAvailabilityQuery,
  type ListLedgerQuery,
  type ListLevelsQuery,
} from '@pgautohub/shared';
import { ZodBody, ZodQuery } from '../common/zod-body.pipe';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';
import { InventoryService } from './inventory.service';
import { AvailabilityService } from './availability.service';

@Controller('inventory')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class InventoryController {
  constructor(
    private readonly inventory: InventoryService,
    private readonly availability: AvailabilityService,
  ) {}

  /** Active stock locations, for the admin's per-location stock editor. */
  @Get('locations')
  @RequirePermission('inventory:read')
  locations(@CurrentActor() actor: Actor) {
    return this.inventory.listLocations(actor);
  }

  @Get('levels')
  @RequirePermission('inventory:read')
  levels(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listLevelsQuerySchema)) query: ListLevelsQuery,
  ) {
    return this.inventory.listLevels(actor, query);
  }

  @Get('ledger')
  @RequirePermission('inventory:read')
  ledger(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listLedgerQuerySchema)) query: ListLedgerQuery,
  ) {
    return this.inventory.listLedger(actor, query);
  }

  @Get('availability')
  @RequirePermission('inventory:read')
  availabilityList(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listAvailabilityQuerySchema)) query: ListAvailabilityQuery,
  ) {
    return this.availability.list(actor, query);
  }

  @Post('adjustments')
  @RequirePermission('inventory:write')
  adjust(
    @CurrentActor() actor: Actor,
    @Body(new ZodBody(adjustInventorySchema)) body: AdjustInventoryInput,
  ) {
    return this.inventory.adjust(actor, body);
  }
}
