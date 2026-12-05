import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Prisma } from '@pgautohub/db';
import type { Actor, CreateShipmentInput, ShipShipmentInput } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';
import { EmailService } from '../email/email.service';
import { queueEmail } from '../email/email-outbox';
import { shipmentShippedEmail, supplierOrderEmail } from '../email/email-templates';
import { orderStatusUrl } from '../email/email-config';
import { lockOrder } from './order-locks';
import { type StatusChange, recomputeFulfillment } from './order-status';

type Tx = Prisma.TransactionClient;

const conflict = (code: string, message: string, extra: object = {}) =>
  new ConflictException({ statusCode: 409, code, message, ...extra });

/** Orders whose remaining units may still be shipped. */
const SHIPPABLE = ['PAID', 'PARTIALLY_FULFILLED', 'REFUNDED'];

/**
 * Dropship fulfillment (M7, ADR 0002): "fulfillment means forwarding the
 * order to a supplier and recording their tracking number". Shipments are
 * created per warehouse when the order is paid (order-paid.ts); staff add
 * tracking as suppliers report it, and can put units no warehouse covers
 * (untracked items, a hand-arranged split) in a shipment of their own.
 *
 * Every write locks the order, re-derives its status from the shipments
 * (PAID → PARTIALLY_FULFILLED → FULFILLED), writes its audit row in the same
 * transaction and emits after commit. Permission: order:fulfill.
 */
@Injectable()
export class FulfillmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly events: DomainEventsService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
  ) {}

  async createShipment(actor: Actor, orderId: string, input: CreateShipmentInput) {
    this.authz.require(actor, 'order:fulfill');
    const outcome = await this.prisma.$transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (!['PAID', 'PARTIALLY_FULFILLED'].includes(order.status)) {
        throw conflict('ORDER_NOT_FULFILLABLE', `A ${order.status} order takes no new shipments`);
      }
      const lines = await tx.orderLine.findMany({
        where: { orderId },
        select: {
          id: true,
          title: true,
          sku: true,
          variantId: true,
          quantity: true,
          shipmentLines: {
            where: { shipment: { status: { not: 'CANCELLED' } } },
            select: { quantity: true },
          },
        },
      });
      for (const wanted of input.lines) {
        const line = lines.find((l) => l.id === wanted.orderLineId);
        if (!line)
          throw new UnprocessableEntityException(`Line ${wanted.orderLineId} is not on this order`);
        const assigned = line.shipmentLines.reduce((n, sl) => n + sl.quantity, 0);
        if (wanted.quantity > line.quantity - assigned) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'QUANTITY_EXCEEDS_UNASSIGNED',
            message: `Only ${line.quantity - assigned} of ${line.sku} are not in a shipment yet`,
            orderLineId: line.id,
            unassignedQuantity: line.quantity - assigned,
          });
        }
      }
      const location = input.locationId
        ? await tx.location.findUnique({
            where: { id: input.locationId },
            select: {
              id: true,
              code: true,
              supplier: { select: { id: true, name: true, contactEmail: true } },
            },
          })
        : null;
      if (input.locationId && !location)
        throw new UnprocessableEntityException('Unknown warehouse');

      const shipment = await tx.shipment.create({
        data: {
          orderId,
          locationId: location?.id ?? null,
          supplierId: location?.supplier?.id ?? null,
          lines: {
            create: input.lines.map((l) => ({ orderLineId: l.orderLineId, quantity: l.quantity })),
          },
        },
        select: { id: true },
      });
      const units = input.lines.reduce((n, l) => n + l.quantity, 0);
      await this.audit.record(
        {
          actor,
          action: 'shipment.created',
          subjectType: 'order',
          subjectId: orderId,
          after: { shipmentId: shipment.id, locationId: location?.id ?? null, lines: input.lines },
        },
        tx,
      );

      let emailId: string | null = null;
      const supplier = location?.supplier;
      if (supplier?.contactEmail) {
        const full = await tx.order.findUniqueOrThrow({
          where: { id: orderId },
          select: { shippingMethod: true, shippingAddress: true },
        });
        const skus = await tx.supplierProduct.findMany({
          where: {
            supplierId: supplier.id,
            variantId: { in: lines.flatMap((l) => (l.variantId ? [l.variantId] : [])) },
          },
          select: { variantId: true, supplierSku: true },
        });
        emailId = await queueEmail(tx, {
          kind: 'supplier_order',
          dedupeKey: `supplier_order:${shipment.id}`,
          to: supplier.contactEmail,
          orderId,
          rendered: supplierOrderEmail({
            orderNumber: order.order_number,
            supplierName: supplier.name,
            warehouseCode: location!.code,
            shippingMethod: full.shippingMethod,
            shippingAddress: full.shippingAddress,
            lines: input.lines.map((wanted) => {
              const line = lines.find((l) => l.id === wanted.orderLineId)!;
              return {
                title: line.title,
                sku: line.sku,
                supplierSku: skus.find((s) => s.variantId === line.variantId)?.supplierSku ?? null,
                quantity: wanted.quantity,
              };
            }),
          }),
        });
      }
      return { shipmentId: shipment.id, units, location, emailId };
    });

    this.events.emit('shipment.created', {
      shipmentId: outcome.shipmentId,
      orderId,
      supplierId: outcome.location?.supplier?.id ?? null,
      locationId: outcome.location?.id ?? null,
      units: outcome.units,
      source: 'staff',
    });
    if (outcome.emailId) await this.queued(outcome.emailId, 'supplier_order', orderId);
    return this.shipmentView(outcome.shipmentId);
  }

  /** Records the supplier's tracking: PENDING → SHIPPED, and tells the customer. */
  async ship(actor: Actor, orderId: string, shipmentId: string, input: ShipShipmentInput) {
    this.authz.require(actor, 'order:fulfill');
    const outcome = await this.prisma.$transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      const shipment = await this.lockShipment(tx, orderId, shipmentId);
      if (shipment.status !== 'PENDING') {
        throw conflict('SHIPMENT_NOT_PENDING', `This shipment is already ${shipment.status}`);
      }
      if (!SHIPPABLE.includes(order.status)) {
        throw conflict('ORDER_NOT_FULFILLABLE', `A ${order.status} order can't be shipped`);
      }
      await tx.shipment.update({
        where: { id: shipmentId },
        data: {
          status: 'SHIPPED',
          carrier: input.carrier,
          trackingNumber: input.trackingNumber,
          shippedAt: new Date(),
        },
      });
      const change = await recomputeFulfillment(tx, order);
      await this.audit.record(
        {
          actor,
          action: 'shipment.shipped',
          subjectType: 'order',
          subjectId: orderId,
          before: { shipmentId, status: 'PENDING', orderStatus: order.status },
          after: {
            shipmentId,
            status: 'SHIPPED',
            carrier: input.carrier,
            trackingNumber: input.trackingNumber,
            orderStatus: change?.to ?? order.status,
          },
        },
        tx,
      );
      const lines = await tx.shipmentLine.findMany({
        where: { shipmentId },
        select: { quantity: true, orderLine: { select: { title: true } } },
      });
      const emailId = await queueEmail(tx, {
        kind: 'shipment_shipped',
        dedupeKey: `shipment_shipped:${shipmentId}`,
        to: order.email,
        orderId,
        rendered: shipmentShippedEmail({
          orderNumber: order.order_number,
          carrier: input.carrier,
          trackingNumber: input.trackingNumber,
          lines: lines.map((l) => ({ title: l.orderLine.title, quantity: l.quantity })),
          statusUrl: orderStatusUrl(orderId),
        }),
      });
      return { order, change, emailId };
    });

    this.events.emit('shipment.shipped', {
      shipmentId,
      orderId,
      carrier: input.carrier,
      trackingNumber: input.trackingNumber,
    });
    this.emitChange(outcome.order, outcome.change);
    if (outcome.emailId) await this.queued(outcome.emailId, 'shipment_shipped', orderId);
    return this.shipmentView(shipmentId);
  }

  /** SHIPPED → DELIVERED, when a supplier or carrier confirms it. No email. */
  async deliver(actor: Actor, orderId: string, shipmentId: string) {
    this.authz.require(actor, 'order:fulfill');
    await this.prisma.$transaction(async (tx) => {
      await lockOrder(tx, orderId);
      const shipment = await this.lockShipment(tx, orderId, shipmentId);
      if (shipment.status !== 'SHIPPED') {
        throw conflict('SHIPMENT_NOT_SHIPPED', `This shipment is ${shipment.status}, not SHIPPED`);
      }
      await tx.shipment.update({
        where: { id: shipmentId },
        data: { status: 'DELIVERED', deliveredAt: new Date() },
      });
      await this.audit.record(
        {
          actor,
          action: 'shipment.delivered',
          subjectType: 'order',
          subjectId: orderId,
          before: { shipmentId, status: 'SHIPPED' },
          after: { shipmentId, status: 'DELIVERED' },
        },
        tx,
      );
    });
    this.events.emit('shipment.delivered', { shipmentId, orderId });
    return this.shipmentView(shipmentId);
  }

  private async lockShipment(tx: Tx, orderId: string, shipmentId: string) {
    const rows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
      SELECT id, status::text AS status FROM shipments
      WHERE id = ${shipmentId} AND order_id = ${orderId} FOR UPDATE`;
    if (!rows[0]) throw new NotFoundException('Shipment not found');
    return rows[0];
  }

  private emitChange(order: { id: string; order_number: number }, change: StatusChange | null) {
    if (!change) return;
    this.events.emit('order.status_changed', {
      orderId: order.id,
      orderNumber: order.order_number,
      from: change.from,
      to: change.to,
    });
  }

  private async queued(emailId: string, kind: string, orderId: string) {
    this.events.emit('email.queued', { emailId, kind, orderId });
    await this.email.enqueueSend();
  }

  private shipmentView(id: string) {
    return this.prisma.shipment.findUniqueOrThrow({
      where: { id },
      select: {
        id: true,
        orderId: true,
        status: true,
        carrier: true,
        trackingNumber: true,
        shippedAt: true,
        deliveredAt: true,
        supplier: { select: { id: true, code: true, name: true } },
        location: { select: { id: true, code: true, name: true } },
        lines: { select: { orderLineId: true, quantity: true } },
        order: { select: { status: true } },
      },
    });
  }
}
