import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import {
  storefrontProductsQuerySchema,
  storefrontSlugSchema,
  type StorefrontProductsQuery,
} from '@pgautohub/shared';
import { ZodBody, ZodQuery } from '../common/zod-body.pipe';
import { StorefrontService } from './storefront.service';

const slugParam = new ZodBody(storefrontSlugSchema);

/**
 * Public catalog reads for the Next.js storefront (M8). No session, no
 * cookies read. Not rate-limited per IP: the storefront server renders
 * these, so every shopper would share one address and one bucket — the
 * protection is the reverse proxy in front and the bounded queries (q ≤ 100
 * chars, ≤ 48 per page, page ≤ 1000). See docs/modules/storefront.md.
 */
@Controller('storefront')
export class StorefrontController {
  constructor(private readonly storefront: StorefrontService) {}

  @Get('nav')
  nav() {
    return this.storefront.nav();
  }

  @Get('sitemap')
  sitemap() {
    return this.storefront.sitemap();
  }

  @Get('products')
  @Header('Cache-Control', 'no-store')
  list(@Query(new ZodQuery(storefrontProductsQuerySchema)) query: StorefrontProductsQuery) {
    return this.storefront.listProducts(query);
  }

  @Get('products/:slug')
  @Header('Cache-Control', 'no-store')
  product(@Param('slug', slugParam) slug: string) {
    return this.storefront.getProduct(slug);
  }

  @Get('categories/:slug')
  category(@Param('slug', slugParam) slug: string) {
    return this.storefront.getCategory(slug);
  }

  @Get('collections/:slug')
  collection(@Param('slug', slugParam) slug: string) {
    return this.storefront.getCollection(slug);
  }
}
