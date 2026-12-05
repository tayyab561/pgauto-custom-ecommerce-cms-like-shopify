import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  addCartLineSchema,
  idempotencyKeySchema,
  listCartsQuerySchema,
  placeOrderSchema,
  setCartLineSchema,
  shippingRateSchema,
  updateCheckoutSchema,
  type Actor,
  type AddCartLineInput,
  type ListCartsQuery,
  type PlaceOrderInput,
  type SetCartLineInput,
  type ShippingRateInput,
  type UpdateCheckoutInput,
} from '@pgautohub/shared';
import { ZodBody, ZodQuery } from '../common/zod-body.pipe';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RateLimitGuard } from '../auth/guards/rate-limit.guard';
import { CurrentActor, RateLimit, RequirePermission } from '../auth/decorators';
import { CartService } from './cart.service';
import { CheckoutService } from './checkout.service';
import { ShippingRatesService } from './shipping-rates.service';
import { CurrentShopper, type Shopper, ShopperGuard, applyCartCookie } from './shopper';

/** Path ids: bounded strings, so an oversized param is a 400 before any query. */
const idParam = new ZodBody(z.string().trim().min(1).max(64));
const idempotencyHeader = new ZodBody(idempotencyKeySchema.describe('Idempotency-Key'));

/** The shopper's own cart. No route takes a cart id: the cart is whoever is asking. */
@Controller('carts/current')
@UseGuards(ShopperGuard)
export class CartsController {
  constructor(private readonly carts: CartService) {}

  @Get()
  async current(@CurrentShopper() shopper: Shopper, @Res({ passthrough: true }) res: Response) {
    const { cart, cookie } = await this.carts.view(shopper);
    applyCartCookie(res, cookie);
    return { cart };
  }

  @Post('lines')
  @HttpCode(HttpStatus.OK)
  async add(
    @CurrentShopper() shopper: Shopper,
    @Body(new ZodBody(addCartLineSchema)) body: AddCartLineInput,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { cart, cookie } = await this.carts.addLine(shopper, body);
    applyCartCookie(res, cookie);
    return { cart };
  }

  @Put('lines/:variantId')
  async set(
    @CurrentShopper() shopper: Shopper,
    @Param('variantId', idParam) variantId: string,
    @Body(new ZodBody(setCartLineSchema)) body: SetCartLineInput,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { cart, cookie } = await this.carts.setLine(shopper, variantId, body.quantity);
    applyCartCookie(res, cookie);
    return { cart };
  }

  @Delete('lines/:variantId')
  async remove(
    @CurrentShopper() shopper: Shopper,
    @Param('variantId', idParam) variantId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { cart, cookie } = await this.carts.removeLine(shopper, variantId);
    applyCartCookie(res, cookie);
    return { cart };
  }
}

/** Captured carts for the admin (abandoned-cart flows are v2). */
@Controller('carts')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class AdminCartsController {
  constructor(private readonly carts: CartService) {}

  @Get()
  @RequirePermission('customer:read')
  list(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listCartsQuerySchema)) query: ListCartsQuery,
  ) {
    return this.carts.list(actor, query);
  }
}

@Controller('checkouts')
@UseGuards(ShopperGuard, RateLimitGuard)
export class CheckoutsController {
  constructor(private readonly checkouts: CheckoutService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async start(@CurrentShopper() shopper: Shopper, @Res({ passthrough: true }) res: Response) {
    const { checkout, cookie } = await this.checkouts.start(shopper);
    applyCartCookie(res, cookie);
    return { checkout };
  }

  @Get(':id')
  async get(@CurrentShopper() shopper: Shopper, @Param('id', idParam) id: string) {
    return { checkout: await this.checkouts.get(shopper, id) };
  }

  @Patch(':id')
  async update(
    @CurrentShopper() shopper: Shopper,
    @Param('id', idParam) id: string,
    @Body(new ZodBody(updateCheckoutSchema)) body: UpdateCheckoutInput,
  ) {
    return { checkout: await this.checkouts.update(shopper, id, body) };
  }

  /** 201 with the new order; 200 with the same order when the key is replayed. */
  @Post(':id/orders')
  @RateLimit({ scope: 'place-order', limit: 30, windowSeconds: 600 })
  async placeOrder(
    @CurrentShopper() shopper: Shopper,
    @Param('id', idParam) id: string,
    @Headers('idempotency-key') rawKey: unknown,
    @Body(new ZodBody(placeOrderSchema)) body: PlaceOrderInput,
    @Res({ passthrough: true }) res: Response,
  ) {
    // A missing or malformed key is a 400: without one, a retried submit
    // could place a second order.
    const key = idempotencyHeader.transform(rawKey);
    const { order, replayed } = await this.checkouts.placeOrder(shopper, id, key, body);
    res.status(replayed ? HttpStatus.OK : HttpStatus.CREATED);
    return { order, replayed };
  }
}

@Controller('shipping-rates')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class ShippingRatesController {
  constructor(private readonly rates: ShippingRatesService) {}

  @Get()
  @RequirePermission('settings:read')
  list(@CurrentActor() actor: Actor) {
    return this.rates.list(actor);
  }

  @Post()
  @RequirePermission('settings:write')
  create(
    @CurrentActor() actor: Actor,
    @Body(new ZodBody(shippingRateSchema)) body: ShippingRateInput,
  ) {
    return this.rates.create(actor, body);
  }

  @Put(':id')
  @RequirePermission('settings:write')
  replace(
    @CurrentActor() actor: Actor,
    @Param('id', idParam) id: string,
    @Body(new ZodBody(shippingRateSchema)) body: ShippingRateInput,
  ) {
    return this.rates.replace(actor, id, body);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('settings:write')
  async remove(@CurrentActor() actor: Actor, @Param('id', idParam) id: string): Promise<void> {
    await this.rates.remove(actor, id);
  }
}
