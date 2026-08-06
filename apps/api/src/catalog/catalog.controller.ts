import { Body, Controller, Get, Param, Patch, UseGuards } from '@nestjs/common';
import {
  updateVariantPriceSchema,
  type Actor,
  type UpdateVariantPriceInput,
} from '@pgautohub/shared';
import { ZodBody } from '../common/zod-body.pipe';
import { CatalogService } from './catalog.service';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';

@Controller('variants')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get(':id')
  @RequirePermission('product:read')
  get(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.catalog.getVariant(actor, id);
  }

  @Patch(':id/price')
  @RequirePermission('product:write')
  updatePrice(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(updateVariantPriceSchema)) body: UpdateVariantPriceInput,
  ) {
    return this.catalog.updateVariantPrice(actor, id, body);
  }
}
