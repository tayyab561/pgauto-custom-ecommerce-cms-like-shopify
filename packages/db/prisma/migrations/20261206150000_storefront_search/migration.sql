-- M8: storefront search (ADR 0002: Postgres FTS + trigram, no search engine in v1).
--
-- Full-text matching runs `to_tsvector` over title + description at query time:
-- at ~1,500 products that is a few milliseconds, and it avoids a generated
-- tsvector column that Prisma's schema can't describe. The trigram index serves
-- substring (ILIKE '%…%') and typo-tolerant (`<%`, word similarity) title
-- matches. pg_trgm ships with Postgres (contrib); no new service.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX "products_title_trgm_idx" ON "products" USING GIN ("title" gin_trgm_ops);
