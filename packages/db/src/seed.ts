import { PrismaClient, ProductStatus } from '@prisma/client';

const prisma = new PrismaClient();

// Deterministic pseudo-random stock so re-seeding is reproducible.
function stockFor(seed: number): number {
  return ((seed * 31 + 7) % 45) + 4;
}

const WHEEL_BRANDS = [
  { name: 'Velocity Forged', slug: 'velocity-forged', code: 'VF' },
  { name: 'Apex Wheels', slug: 'apex-wheels', code: 'AP' },
  { name: 'IronTrack', slug: 'irontrack', code: 'IT' },
  { name: 'RimWorks', slug: 'rimworks', code: 'RW' },
] as const;

const CARE_BRANDS = [
  { name: 'ShineWorks', slug: 'shineworks', code: 'SW' },
  { name: 'ChemPro', slug: 'chempro', code: 'CP' },
] as const;

const WHEEL_MODELS = [
  'Vortex',
  'Titan',
  'Blade',
  'Nova',
  'Delta',
  'Sprint',
  'Magnum',
  'Ridge',
  'Falcon',
  'Onyx',
] as const;

const SIZES = ['17x8', '18x8.5', '19x9.5', '20x10'] as const;
const FINISHES = [
  { name: 'Gloss Black', code: 'GB' },
  { name: 'Matte Bronze', code: 'MB' },
  { name: 'Silver', code: 'SL' },
  { name: 'Gunmetal', code: 'GM' },
] as const;

const CARE_PRODUCTS = [
  'Ceramic Spray Coating',
  'Wheel Cleaner Gel',
  'Iron Remover',
  'Quick Detailer',
  'Tire Shine Gel',
  'Foam Cannon Soap',
  'Interior Cleaner',
  'Leather Conditioner',
  'Glass Cleaner',
  'Clay Bar Kit',
] as const;

async function reset(): Promise<void> {
  // Reverse dependency order; M1 has no orders/carts seeded but clear anyway.
  // Reservations and checkouts first: checkouts reference orders and carts.
  await prisma.inventoryReservation.deleteMany();
  await prisma.checkout.deleteMany();
  await prisma.discountRedemption.deleteMany();
  await prisma.discountCode.deleteMany();
  await prisma.emailOutbox.deleteMany();
  await prisma.shippingRate.deleteMany();
  await prisma.refund.deleteMany();
  await prisma.shipmentLine.deleteMany();
  await prisma.shipment.deleteMany();
  await prisma.paymentDispute.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.orderLine.deleteMany();
  await prisma.order.deleteMany();
  await prisma.cartLine.deleteMany();
  await prisma.cart.deleteMany();
  await prisma.address.deleteMany();
  await prisma.customerToken.deleteMany();
  await prisma.customer.deleteMany();
  await prisma.inventoryLevel.deleteMany();
  await prisma.inventoryItem.deleteMany();
  await prisma.supplierProduct.deleteMany();
  // Sync history goes with the dev data it describes. inventory_ledger_entries
  // is append-only by trigger and is deliberately NOT cleared: it has no
  // foreign keys, so old rows simply refer to ids that no longer exist.
  await prisma.supplierSyncRun.deleteMany();
  await prisma.supplierMappingProfile.deleteMany();
  await prisma.supplier.deleteMany();
  await prisma.location.deleteMany();
  await prisma.collectionProduct.deleteMany();
  await prisma.collection.deleteMany();
  await prisma.productTag.deleteMany();
  await prisma.tag.deleteMany();
  await prisma.variantOptionValue.deleteMany();
  await prisma.productImage.deleteMany();
  await prisma.variant.deleteMany();
  await prisma.productOptionValue.deleteMany();
  await prisma.productOptionType.deleteMany();
  await prisma.productCategory.deleteMany();
  await prisma.product.deleteMany();
  await prisma.category.deleteMany();
  await prisma.brand.deleteMany();
}

async function main(): Promise<void> {
  await reset();

  // --- Suppliers ---
  const rimSource = await prisma.supplier.create({
    data: {
      code: 'RIMSOURCE',
      name: 'RimSource Distribution',
      contactEmail: 'orders@rimsource.example',
    },
  });
  const autoCare = await prisma.supplier.create({
    data: { code: 'AUTOCARE', name: 'AutoCare Supply Co', contactEmail: 'sales@autocare.example' },
  });

  // --- Locations (two dropship supplier warehouses, each owned by its supplier) ---
  const fl = await prisma.location.create({
    data: { code: 'FL', name: 'Florida Warehouse (RimSource)', supplierId: rimSource.id },
  });
  const tx = await prisma.location.create({
    data: { code: 'TX', name: 'Texas Warehouse (AutoCare Supply)', supplierId: autoCare.id },
  });

  // --- Supplier mapping profiles (M4; shape validated by supplierProfileConfigSchema) ---
  // RimSource sends one row per part with a qty column per warehouse, costs in
  // dollars, and SKUs that are ours with an "RS-" prefix.
  await prisma.supplierMappingProfile.create({
    data: {
      supplierId: rimSource.id,
      config: {
        format: 'rimsource-wide-v1',
        locations: { fl: 'FL' },
        skuFallback: { stripPrefix: 'RS-' },
        excludeSkus: [],
      },
    },
  });
  // AutoCare sends one row per part per warehouse with costs in cents.
  await prisma.supplierMappingProfile.create({
    data: {
      supplierId: autoCare.id,
      config: {
        format: 'autocare-long-v1',
        locations: { DAL: 'TX' },
        skuFallback: {},
        excludeSkus: [],
      },
    },
  });

  // --- Brands ---
  const brandRows = new Map<string, { id: string; code: string }>();
  for (const b of [...WHEEL_BRANDS, ...CARE_BRANDS]) {
    const row = await prisma.brand.create({ data: { name: b.name, slug: b.slug } });
    brandRows.set(b.slug, { id: row.id, code: b.code });
  }

  // --- Categories (materialized path) ---
  const wheels = await prisma.category.create({
    data: { name: 'Wheels', slug: 'wheels', path: '/wheels/' },
  });
  const alloy = await prisma.category.create({
    data: {
      name: 'Alloy Wheels',
      slug: 'alloy-wheels',
      path: '/wheels/alloy/',
      parentId: wheels.id,
    },
  });
  const forged = await prisma.category.create({
    data: {
      name: 'Forged Wheels',
      slug: 'forged-wheels',
      path: '/wheels/forged/',
      parentId: wheels.id,
    },
  });
  const carCare = await prisma.category.create({
    data: { name: 'Car Care', slug: 'car-care', path: '/car-care/' },
  });
  const exterior = await prisma.category.create({
    data: {
      name: 'Exterior Care',
      slug: 'exterior-care',
      path: '/car-care/exterior/',
      parentId: carCare.id,
    },
  });
  const interior = await prisma.category.create({
    data: {
      name: 'Interior Care',
      slug: 'interior-care',
      path: '/car-care/interior/',
      parentId: carCare.id,
    },
  });

  // --- Tags ---
  const tagNames = ['performance', 'track', 'street', 'winter-safe', 'ceramic', 'detailing'];
  const tags = new Map<string, string>();
  for (const name of tagNames) {
    const t = await prisma.tag.create({ data: { name } });
    tags.set(name, t.id);
  }

  const allProductIds: string[] = [];

  // --- 40 wheel products: Size x Finish options, 4 variants each ---
  for (let i = 0; i < 40; i++) {
    const brand = WHEEL_BRANDS[i % WHEEL_BRANDS.length]!;
    const model = WHEEL_MODELS[i % WHEEL_MODELS.length]!;
    const series = 100 + i;
    const title = `${brand.name} ${model} ${series}`;
    const slug = `${brand.slug}-${model.toLowerCase()}-${series}`;
    const sizes = [SIZES[i % SIZES.length]!, SIZES[(i + 1) % SIZES.length]!];
    const finishes = [FINISHES[i % FINISHES.length]!, FINISHES[(i + 2) % FINISHES.length]!];
    const basePriceMinor = 18999 + (i % 10) * 3000; // $189.99 .. $459.99 per wheel

    const product = await prisma.product.create({
      data: {
        title,
        slug,
        status: ProductStatus.ACTIVE,
        publishedAt: new Date('2026-08-01T00:00:00Z'),
        brandId: brandRows.get(brand.slug)!.id,
        description: `${title} alloy wheel. Sold in sets of 4.`,
        minOrderQuantity: 4,
        orderQuantityStep: 4,
        metaTitle: `${title} | PG AutoHub`,
        categories: {
          create: [{ categoryId: wheels.id }, { categoryId: i % 3 === 0 ? forged.id : alloy.id }],
        },
        tags: {
          create: [
            { tagId: tags.get(i % 2 === 0 ? 'performance' : 'street')! },
            ...(i % 5 === 0 ? [{ tagId: tags.get('track')! }] : []),
          ],
        },
      },
    });
    allProductIds.push(product.id);

    const sizeType = await prisma.productOptionType.create({
      data: {
        productId: product.id,
        name: 'Size',
        position: 0,
        values: { create: sizes.map((s, idx) => ({ value: s, position: idx })) },
      },
      include: { values: true },
    });
    const finishType = await prisma.productOptionType.create({
      data: {
        productId: product.id,
        name: 'Finish',
        position: 1,
        values: { create: finishes.map((f, idx) => ({ value: f.name, position: idx })) },
      },
      include: { values: true },
    });

    let position = 0;
    for (const size of sizes) {
      for (const finish of finishes) {
        const sku = `WHL-${String(i + 1).padStart(3, '0')}-${size.replace(/[x.]/g, '')}-${finish.code}`;
        const mpn = `${brand.code}${model.toUpperCase()}${series}-${size.replace(/[x.]/g, '')}${finish.code}`;
        const sizeValue = sizeType.values.find((v) => v.value === size)!;
        const finishValue = finishType.values.find((v) => v.value === finish.name)!;

        const variant = await prisma.variant.create({
          data: {
            productId: product.id,
            sku,
            mpn,
            priceMinor: basePriceMinor + (size === sizes[1] ? 2500 : 0),
            compareAtMinor: basePriceMinor + 6000,
            costMinor: Math.round(basePriceMinor * 0.62),
            weightGrams: 11500 + (i % 4) * 1200,
            position: position++,
            optionValues: {
              create: [{ optionValueId: sizeValue.id }, { optionValueId: finishValue.id }],
            },
            inventoryItem: {
              create: {
                levels: {
                  create: [
                    { locationId: fl.id, onHand: stockFor(i * 10 + position) },
                    { locationId: tx.id, onHand: 0 },
                  ],
                },
              },
            },
          },
        });

        await prisma.supplierProduct.create({
          data: {
            supplierId: rimSource.id,
            variantId: variant.id,
            supplierSku: `RS-${sku}`,
            supplierMpn: mpn,
            supplierTitle: `${title} ${size} ${finish.name}`,
            costMinor: Math.round(basePriceMinor * 0.62),
            lastSyncSource: 'seed',
          },
        });
      }
    }
  }

  // --- 10 car-care products: single variant each ---
  for (let i = 0; i < 10; i++) {
    const brand = CARE_BRANDS[i % CARE_BRANDS.length]!;
    const name = CARE_PRODUCTS[i]!;
    const title = `${brand.name} ${name}`;
    const slug = `${brand.slug}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    const priceMinor = 1299 + (i % 6) * 450;
    const sku = `CC-${String(i + 1).padStart(3, '0')}`;

    const product = await prisma.product.create({
      data: {
        title,
        slug,
        status: ProductStatus.ACTIVE,
        publishedAt: new Date('2026-08-01T00:00:00Z'),
        brandId: brandRows.get(brand.slug)!.id,
        description: `${title} — professional-grade car care.`,
        categories: {
          create: [
            { categoryId: carCare.id },
            { categoryId: i % 3 === 2 ? interior.id : exterior.id },
          ],
        },
        tags: { create: [{ tagId: tags.get(i % 2 === 0 ? 'ceramic' : 'detailing')! }] },
      },
    });
    allProductIds.push(product.id);

    const variant = await prisma.variant.create({
      data: {
        productId: product.id,
        sku,
        priceMinor,
        costMinor: Math.round(priceMinor * 0.45),
        weightGrams: 500 + (i % 4) * 250,
        inventoryItem: {
          create: {
            levels: {
              create: [
                { locationId: fl.id, onHand: 0 },
                { locationId: tx.id, onHand: stockFor(i * 3 + 1) },
              ],
            },
          },
        },
      },
    });

    await prisma.supplierProduct.create({
      data: {
        supplierId: autoCare.id,
        variantId: variant.id,
        supplierSku: `AC${String(1000 + i)}`,
        // A few rows intentionally lack an MPN to exercise the M4 fallback match.
        supplierMpn: i % 4 === 3 ? null : `${brand.code}-${sku}`,
        supplierTitle: title,
        costMinor: Math.round(priceMinor * 0.45),
        lastSyncSource: 'seed',
      },
    });
  }

  // --- Opening balances: current stock must be derivable from the ledger (M4) ---
  const levels = await prisma.inventoryLevel.findMany({
    include: {
      location: { select: { code: true } },
      inventoryItem: { select: { variant: { select: { id: true, sku: true } } } },
    },
  });
  await prisma.inventoryLedgerEntry.createMany({
    data: levels.map((level) => ({
      inventoryItemId: level.inventoryItemId,
      variantId: level.inventoryItem.variant.id,
      sku: level.inventoryItem.variant.sku,
      locationId: level.locationId,
      locationCode: level.location.code,
      delta: level.onHand,
      onHandAfter: level.onHand,
      reason: 'OPENING' as const,
      note: 'seed opening balance',
      actorType: 'SYSTEM' as const,
      actorEmail: 'system:seed',
    })),
  });

  // --- Collections (manual) ---
  await prisma.collection.create({
    data: {
      title: 'New Arrivals',
      slug: 'new-arrivals',
      products: {
        create: allProductIds.slice(0, 10).map((productId, idx) => ({ productId, position: idx })),
      },
    },
  });
  await prisma.collection.create({
    data: {
      title: 'Staff Picks',
      slug: 'staff-picks',
      products: {
        create: allProductIds
          .filter((_, idx) => idx % 5 === 0)
          .map((productId, idx) => ({ productId, position: idx })),
      },
    },
  });

  // --- Shipping rates (M5): rule-based, dropship. ---
  await prisma.shippingRate.createMany({
    data: [
      {
        name: 'Standard shipping',
        kind: 'FLAT',
        amountMinor: 999,
        freeOverMinor: 9900,
        position: 0,
      },
      { name: 'Expedited shipping', kind: 'FLAT', amountMinor: 2999, position: 1 },
    ],
  });

  const counts = {
    products: await prisma.product.count(),
    variants: await prisma.variant.count(),
    inventoryLevels: await prisma.inventoryLevel.count(),
    supplierProducts: await prisma.supplierProduct.count(),
    locations: await prisma.location.count(),
    suppliers: await prisma.supplier.count(),
    mappingProfiles: await prisma.supplierMappingProfile.count(),
    categories: await prisma.category.count(),
    collections: await prisma.collection.count(),
    shippingRates: await prisma.shippingRate.count(),
  };
  console.log('Seed complete:', JSON.stringify(counts, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
