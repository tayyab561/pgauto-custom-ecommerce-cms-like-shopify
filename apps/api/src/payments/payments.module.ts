import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CheckoutModule } from '../checkout/checkout.module';
import { paymentGatewayProvider } from './payment-gateway.provider';
import { PaymentsService } from './payments.service';
import {
  CheckoutPaymentsController,
  PaymentWebhooksController,
  PaymentsController,
} from './payments.controller';

@Module({
  imports: [AuthModule, CheckoutModule],
  controllers: [CheckoutPaymentsController, PaymentWebhooksController, PaymentsController],
  providers: [PaymentsService, paymentGatewayProvider],
  exports: [PaymentsService],
})
export class PaymentsModule {}
