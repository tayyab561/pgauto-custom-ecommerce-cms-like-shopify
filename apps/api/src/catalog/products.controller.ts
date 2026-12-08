import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  addOptionTypeSchema,
  attachImageSchema,
  createVariantSchema,
  renameOptionTypeSchema,
  renameOptionValueSchema,
  type AddOptionTypeInput,
  type CreateVariantInput,
  createProductSchema,
  listProductsQuerySchema,
  reorderImagesSchema,
  updateProductSchema,
  type Actor,
  type CreateProductInput,
  type ListProductsQuery,
  type UpdateProductInput,
} from '@pgautohub/shared';
import { ZodBody, ZodQuery } from '../common/zod-body.pipe';
import { ProductsService } from './products.service';
import { ProductImagesService } from './product-images.service';
import { ProductVariantsService } from './product-variants.service';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';

@Controller('products')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class ProductsController {
  constructor(
    private readonly products: ProductsService,
    private readonly images: ProductImagesService,
    private readonly variants: ProductVariantsService,
  ) {}

  @Get()
  @RequirePermission('product:read')
  list(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listProductsQuerySchema)) query: ListProductsQuery,
  ) {
    return this.products.list(actor, query);
  }

  @Get(':id')
  @RequirePermission('product:read')
  get(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.products.get(actor, id);
  }

  @Post()
  @RequirePermission('product:write')
  create(
    @CurrentActor() actor: Actor,
    @Body(new ZodBody(createProductSchema)) body: CreateProductInput,
  ) {
    return this.products.create(actor, body);
  }

  @Patch(':id')
  @RequirePermission('product:write')
  update(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(updateProductSchema)) body: UpdateProductInput,
  ) {
    return this.products.update(actor, id, body);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('product:delete')
  remove(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<void> {
    return this.products.remove(actor, id);
  }

  @Post(':id/images')
  @RequirePermission('product:write')
  attachImage(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(attachImageSchema)) body: { mediaAssetId: string; variantId?: string | null },
  ) {
    return this.images.attach(actor, id, body.mediaAssetId, body.variantId);
  }

  @Delete(':id/images/:mediaAssetId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('product:write')
  detachImage(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Param('mediaAssetId') mediaAssetId: string,
  ): Promise<void> {
    return this.images.detach(actor, id, mediaAssetId);
  }

  @Patch(':id/images/order')
  @RequirePermission('product:write')
  reorderImages(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(reorderImagesSchema)) body: { mediaAssetIds: string[] },
  ) {
    return this.images.reorder(actor, id, body.mediaAssetIds);
  }

  @Post(':id/variants')
  @RequirePermission('product:write')
  addVariant(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(createVariantSchema)) body: CreateVariantInput,
  ) {
    return this.variants.createVariant(actor, id, body);
  }

  @Post(':id/option-types')
  @RequirePermission('product:write')
  addOptionType(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(addOptionTypeSchema)) body: AddOptionTypeInput,
  ) {
    return this.variants.addOptionType(actor, id, body);
  }

  @Patch(':id/option-types/:optionTypeId')
  @RequirePermission('product:write')
  renameOptionType(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Param('optionTypeId') optionTypeId: string,
    @Body(new ZodBody(renameOptionTypeSchema)) body: { name: string },
  ) {
    return this.variants.renameOptionType(actor, id, optionTypeId, body.name);
  }

  @Delete(':id/option-types/:optionTypeId')
  @RequirePermission('product:write')
  removeOptionType(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Param('optionTypeId') optionTypeId: string,
  ) {
    return this.variants.removeOptionType(actor, id, optionTypeId);
  }

  @Patch(':id/option-values/:optionValueId')
  @RequirePermission('product:write')
  renameOptionValue(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Param('optionValueId') optionValueId: string,
    @Body(new ZodBody(renameOptionValueSchema)) body: { value: string },
  ) {
    return this.variants.renameOptionValue(actor, id, optionValueId, body.value);
  }
}
