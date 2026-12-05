import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  type RawBodyRequest,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import {
  createPaymentSchema,
  listPaymentsQuerySchema,
  type Actor,
  type CreatePaymentInput,
  type ListPaymentsQuery,
} from '@pgautohub/shared';
import { ZodBody, ZodQuery } from '../common/zod-body.pipe';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RateLimitGuard } from '../auth/guards/rate-limit.guard';
import { CurrentActor, RateLimit, RequirePermission } from '../auth/decorators';
import { CurrentShopper, type Shopper, ShopperGuard } from '../checkout/shopper';
import { PAYMENT_GATEWAY, type PaymentGateway } from './payment-gateway';
import { PaymentsService } from './payments.service';

const idParam = new ZodBody(z.string().trim().min(1).max(64));
const gatewayParam = new ZodBody(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/));

/** The shopper pays for the order placed from their checkout. */
@Controller('checkouts')
@UseGuards(ShopperGuard, RateLimitGuard)
export class CheckoutPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  /**
   * 200 with `{ payment, clientSecret }` for the storefront's Stripe.js. The
   * body must be empty (`{}`): the amount is the order's total, never sent.
   */
  @Post(':id/payment')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ scope: 'create-payment', limit: 30, windowSeconds: 600 })
  create(
    @CurrentShopper() shopper: Shopper,
    @Param('id', idParam) id: string,
    @Body(new ZodBody(createPaymentSchema)) body: CreatePaymentInput,
  ) {
    // Parsed only to refuse a non-empty body (strict schema): nothing in it is used.
    void body;
    return this.payments.createForCheckout(shopper, id);
  }
}

/**
 * Gateway webhooks. No session: the signature over the raw body is the
 * authentication, verified before anything is parsed or stored. Always 200
 * once verified (replays included) so the provider stops retrying; 400 for a
 * bad signature or a payload we can't accept.
 */
@Controller('webhooks')
export class PaymentWebhooksController {
  constructor(
    private readonly payments: PaymentsService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  @Post(':gateway')
  @HttpCode(HttpStatus.OK)
  async receive(
    @Param('gateway', gatewayParam) gateway: string,
    @Req() req: RawBodyRequest<Request>,
  ) {
    const header = req.headers[this.gateway.signatureHeader];
    const signature = typeof header === 'string' ? header : undefined;
    const { outcome } = await this.payments.handleWebhook(gateway, req.rawBody, signature);
    return { received: true, outcome };
  }
}

@Controller('payments')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get()
  @RequirePermission('payment:read')
  list(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listPaymentsQuerySchema)) query: ListPaymentsQuery,
  ) {
    return this.payments.list(actor, query);
  }

  @Get(':id')
  @RequirePermission('payment:read')
  get(@CurrentActor() actor: Actor, @Param('id', idParam) id: string) {
    return this.payments.get(actor, id);
  }
}
