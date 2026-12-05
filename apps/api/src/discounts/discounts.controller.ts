import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import {
  createDiscountCodeSchema,
  listDiscountCodesQuerySchema,
  updateDiscountCodeSchema,
  type Actor,
  type CreateDiscountCodeInput,
  type ListDiscountCodesQuery,
  type UpdateDiscountCodeInput,
} from '@pgautohub/shared';
import { ZodBody, ZodQuery } from '../common/zod-body.pipe';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';
import { DiscountsService } from './discounts.service';

const idParam = new ZodBody(z.string().trim().min(1).max(64));

@Controller('discount-codes')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class DiscountsController {
  constructor(private readonly discounts: DiscountsService) {}

  @Get()
  @RequirePermission('discount:read')
  list(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listDiscountCodesQuerySchema)) query: ListDiscountCodesQuery,
  ) {
    return this.discounts.list(actor, query);
  }

  @Get(':id')
  @RequirePermission('discount:read')
  get(@CurrentActor() actor: Actor, @Param('id', idParam) id: string) {
    return this.discounts.get(actor, id);
  }

  @Post()
  @RequirePermission('discount:write')
  create(
    @CurrentActor() actor: Actor,
    @Body(new ZodBody(createDiscountCodeSchema)) body: CreateDiscountCodeInput,
  ) {
    return this.discounts.create(actor, body);
  }

  @Patch(':id')
  @RequirePermission('discount:write')
  update(
    @CurrentActor() actor: Actor,
    @Param('id', idParam) id: string,
    @Body(new ZodBody(updateDiscountCodeSchema)) body: UpdateDiscountCodeInput,
  ) {
    return this.discounts.update(actor, id, body);
  }
}
