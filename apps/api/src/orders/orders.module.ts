import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PaymentsModule } from '../payments/payments.module';
import { OrdersService } from './orders.service';
import { FulfillmentService } from './fulfillment.service';
import { RefundsService } from './refunds.service';
import {
  AccountOrdersController,
  OrderStatusController,
  OrdersController,
} from './orders.controller';

@Module({
  imports: [AuthModule, PaymentsModule],
  controllers: [OrdersController, AccountOrdersController, OrderStatusController],
  providers: [OrdersService, FulfillmentService, RefundsService],
  exports: [OrdersService, FulfillmentService, RefundsService],
})
export class OrdersModule {}
