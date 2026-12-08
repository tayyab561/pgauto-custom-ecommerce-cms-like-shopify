import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  setVariantImageSchema,
  updateVariantPriceSchema,
  updateVariantSchema,
  type Actor,
  type UpdateVariantInput,
  type UpdateVariantPriceInput,
} from '@pgautohub/shared';
import { ZodBody } from '../common/zod-body.pipe';
import { CatalogService } from './catalog.service';
import { ProductVariantsService } from './product-variants.service';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';

@Controller('variants')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class CatalogController {
  constructor(
    private readonly catalog: CatalogService,
    private readonly variants: ProductVariantsService,
  ) {}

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

  @Patch(':id')
  @RequirePermission('product:write')
  update(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(updateVariantSchema)) body: UpdateVariantInput,
  ) {
    return this.catalog.updateVariant(actor, id, body);
  }

  @Put(':id/image')
  @RequirePermission('product:write')
  setImage(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(setVariantImageSchema)) body: { mediaAssetId: string | null },
  ) {
    return this.variants.setVariantImage(actor, id, body.mediaAssetId);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('product:write')
  remove(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<void> {
    return this.variants.deleteVariant(actor, id);
  }
}
