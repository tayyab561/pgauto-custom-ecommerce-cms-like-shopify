-- Admin product editor (Session 16): rich-text description, product type, vendor.
ALTER TABLE "products"
  ADD COLUMN "description_html" TEXT,
  ADD COLUMN "product_type" TEXT,
  ADD COLUMN "vendor" TEXT;

ALTER TABLE "products"
  ADD CONSTRAINT "products_description_html_length" CHECK (char_length("description_html") <= 100000),
  ADD CONSTRAINT "products_product_type_length" CHECK (char_length("product_type") BETWEEN 1 AND 100),
  ADD CONSTRAINT "products_vendor_length" CHECK (char_length("vendor") BETWEEN 1 AND 100);

CREATE INDEX "products_product_type_idx" ON "products" ("product_type");
CREATE INDEX "products_vendor_idx" ON "products" ("vendor");
