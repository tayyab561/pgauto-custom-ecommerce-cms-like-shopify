import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import {
  cancelOrderSchema,
  createRefundSchema,
  createShipmentSchema,
  idempotencyKeySchema,
  listCustomerOrdersQuerySchema,
  listOrdersQuerySchema,
  orderStatusTokenSchema,
  shipShipmentSchema,
  type Actor,
  type CancelOrderInput,
  type CreateRefundInput,
  type CreateShipmentInput,
  type CustomerActor,
  type ListCustomerOrdersQuery,
  type ListOrdersQuery,
  type ShipShipmentInput,
} from '@pgautohub/shared';
import { ZodBody, ZodQuery } from '../common/zod-body.pipe';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { CustomerSessionGuard } from '../auth/guards/customer-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RateLimitGuard } from '../auth/guards/rate-limit.guard';
import { CurrentActor, RateLimit, RequirePermission } from '../auth/decorators';
import { OrdersService } from './orders.service';
import { FulfillmentService } from './fulfillment.service';
import { RefundsService } from './refunds.service';

const idParam = new ZodBody(z.string().trim().min(1).max(64));
const idempotencyHeader = new ZodBody(idempotencyKeySchema.describe('Idempotency-Key'));
const emptyBody = new ZodBody(z.object({}).strict());

/** Staff: orders, fulfillment, refunds. */
@Controller('orders')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly fulfillment: FulfillmentService,
    private readonly refunds: RefundsService,
  ) {}

  @Get()
  @RequirePermission('order:read')
  list(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listOrdersQuerySchema)) query: ListOrdersQuery,
  ) {
    return this.orders.list(actor, query);
  }

  @Get(':id')
  @RequirePermission('order:read')
  get(@CurrentActor() actor: Actor, @Param('id', idParam) id: string) {
    return this.orders.get(actor, id);
  }

  @Post(':id/shipments')
  @RequirePermission('order:fulfill')
  createShipment(
    @CurrentActor() actor: Actor,
    @Param('id', idParam) id: string,
    @Body(new ZodBody(createShipmentSchema)) body: CreateShipmentInput,
  ) {
    return this.fulfillment.createShipment(actor, id, body);
  }

  @Post(':id/shipments/:shipmentId/ship')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('order:fulfill')
  ship(
    @CurrentActor() actor: Actor,
    @Param('id', idParam) id: string,
    @Param('shipmentId', idParam) shipmentId: string,
    @Body(new ZodBody(shipShipmentSchema)) body: ShipShipmentInput,
  ) {
    return this.fulfillment.ship(actor, id, shipmentId, body);
  }

  @Post(':id/shipments/:shipmentId/deliver')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('order:fulfill')
  deliver(
    @CurrentActor() actor: Actor,
    @Param('id', idParam) id: string,
    @Param('shipmentId', idParam) shipmentId: string,
    @Body(emptyBody) body: object,
  ) {
    void body;
    return this.fulfillment.deliver(actor, id, shipmentId);
  }

  /** 201 `{ refund, replayed }`. The amount is checked against what is refundable, under lock. */
  @Post(':id/refunds')
  @RequirePermission('order:refund')
  refund(
    @CurrentActor() actor: Actor,
    @Param('id', idParam) id: string,
    @Headers('idempotency-key') rawKey: unknown,
    @Body(new ZodBody(createRefundSchema)) body: CreateRefundInput,
  ) {
    // Headers can't take a pipe in Nest: validated here, before anything runs.
    return this.refunds.refund(actor, id, idempotencyHeader.transform(rawKey), body);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('order:refund')
  cancel(
    @CurrentActor() actor: Actor,
    @Param('id', idParam) id: string,
    @Headers('idempotency-key') rawKey: unknown,
    @Body(new ZodBody(cancelOrderSchema)) body: CancelOrderInput,
  ) {
    return this.refunds.cancel(actor, id, idempotencyHeader.transform(rawKey), body);
  }
}

/** A signed-in customer's own orders. */
@Controller('account/orders')
@UseGuards(CustomerSessionGuard)
export class AccountOrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get()
  list(
    @CurrentActor() actor: CustomerActor,
    @Query(new ZodQuery(listCustomerOrdersQuerySchema)) query: ListCustomerOrdersQuery,
  ) {
    return this.orders.listForCustomer(actor, query);
  }

  @Get(':id')
  get(@CurrentActor() actor: CustomerActor, @Param('id', idParam) id: string) {
    return this.orders.getForCustomer(actor, id);
  }
}

/**
 * The order-status page behind the link in every order email (guests have
 * no account). The token is an HMAC of the order id; rate-limited per IP so
 * the route can't be used to probe ids.
 */
@Controller('order-status')
@UseGuards(RateLimitGuard)
export class OrderStatusController {
  constructor(private readonly orders: OrdersService) {}

  @Get(':id/:token')
  @RateLimit({ scope: 'order-status', limit: 60, windowSeconds: 600 })
  get(
    @Param('id', idParam) id: string,
    @Param('token', new ZodBody(orderStatusTokenSchema)) token: string,
  ) {
    return this.orders.getByToken(id, token);
  }
}
