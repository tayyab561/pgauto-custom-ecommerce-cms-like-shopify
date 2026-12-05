import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InventoryModule } from '../inventory/inventory.module';
import { CartService } from './cart.service';
import { CheckoutService } from './checkout.service';
import { ShippingRatesService } from './shipping-rates.service';
import { ShopperGuard } from './shopper';
import { taxCalculatorProvider } from './tax';
import {
  AdminCartsController,
  CartsController,
  CheckoutsController,
  ShippingRatesController,
} from './checkout.controller';

@Module({
  imports: [AuthModule, InventoryModule],
  controllers: [
    CartsController,
    AdminCartsController,
    CheckoutsController,
    ShippingRatesController,
  ],
  providers: [
    CartService,
    CheckoutService,
    ShippingRatesService,
    ShopperGuard,
    taxCalculatorProvider,
  ],
  exports: [CartService, CheckoutService, ShippingRatesService],
})
export class CheckoutModule {}
