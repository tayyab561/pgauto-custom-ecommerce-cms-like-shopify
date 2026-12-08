import { Controller, Get, UseGuards } from '@nestjs/common';
import type { Actor } from '@pgautohub/shared';
import { TaxonomyService } from './taxonomy.service';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';

@Controller('brands')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class BrandsController {
  constructor(private readonly taxonomy: TaxonomyService) {}

  @Get()
  @RequirePermission('product:read')
  list(@CurrentActor() actor: Actor) {
    return this.taxonomy.listBrands(actor);
  }
}

@Controller('categories')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class CategoriesController {
  constructor(private readonly taxonomy: TaxonomyService) {}

  @Get()
  @RequirePermission('product:read')
  list(@CurrentActor() actor: Actor) {
    return this.taxonomy.listCategories(actor);
  }
}

@Controller('collections')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class CollectionsController {
  constructor(private readonly taxonomy: TaxonomyService) {}

  @Get()
  @RequirePermission('product:read')
  list(@CurrentActor() actor: Actor) {
    return this.taxonomy.listCollections(actor);
  }
}
