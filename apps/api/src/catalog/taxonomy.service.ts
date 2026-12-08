import { Injectable } from '@nestjs/common';
import type { Actor } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';

/**
 * Read-only brand and category lists for the admin product form (pickers and
 * list filters). One query each, whatever the number of rows: there are tens
 * of brands and a shallow category tree, so no paging. Writes to brands and
 * categories stay with the CSV import and the seed until the admin needs them.
 */
@Injectable()
export class TaxonomyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
  ) {}

  async listBrands(actor: Actor) {
    this.authz.require(actor, 'product:read');
    const items = await this.prisma.brand.findMany({
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, slug: true },
    });
    return { items };
  }

  /** Ordered by materialized path, so parents come before their children. */
  async listCategories(actor: Actor) {
    this.authz.require(actor, 'product:read');
    const items = await this.prisma.category.findMany({
      orderBy: [{ path: 'asc' }, { position: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, slug: true, parentId: true, path: true, position: true },
    });
    return { items };
  }

  /** Collections for the product form. Smart ones are listed but can't be picked. */
  async listCollections(actor: Actor) {
    this.authz.require(actor, 'product:read');
    const items = await this.prisma.collection.findMany({
      orderBy: [{ position: 'asc' }, { title: 'asc' }, { id: 'asc' }],
      select: { id: true, title: true, slug: true, isSmart: true },
    });
    return { items };
  }
}
