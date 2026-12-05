import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InventoryModule } from '../inventory/inventory.module';
import { DiscountsModule } from '../discounts/discounts.module';
import { CartService } from './cart.service';
import { CheckoutService } from './checkout.service';
import { ShippingRatesService } from './shipping-rates.service';
import { ShopperGuard } from './shopper';
import { TAX_CALCULATOR, taxCalculatorProvider } from './tax';
import {
  AdminCartsController,
  CartsController,
  CheckoutsController,
  ShippingRatesController,
} from './checkout.controller';

@Module({
  imports: [AuthModule, InventoryModule, DiscountsModule],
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
  exports: [CartService, CheckoutService, ShippingRatesService, TAX_CALCULATOR],
})
export class CheckoutModule {}
