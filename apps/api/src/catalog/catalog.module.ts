import { Module } from '@nestjs/common';
import { CatalogService } from './catalog.service';
import { ProductsService } from './products.service';
import { ProductImagesService } from './product-images.service';
import { ImportService } from './import.service';
import { CatalogController } from './catalog.controller';
import { ProductsController } from './products.controller';
import { ImportController } from './import.controller';
import { TaxonomyService } from './taxonomy.service';
import { ProductVariantsService } from './product-variants.service';
import {
  BrandsController,
  CategoriesController,
  CollectionsController,
} from './taxonomy.controller';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [AuthModule],
  controllers: [
    CatalogController,
    ProductsController,
    ImportController,
    BrandsController,
    CategoriesController,
    CollectionsController,
  ],
  providers: [
    CatalogService,
    ProductsService,
    ProductImagesService,
    ImportService,
    TaxonomyService,
    ProductVariantsService,
  ],
  exports: [CatalogService, ProductsService, ProductImagesService, ImportService],
})
export class CatalogModule {}
