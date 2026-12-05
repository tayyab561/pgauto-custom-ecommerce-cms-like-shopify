import { describe, expect, it } from 'vitest';
import {
  AVAILABILITY_STATUSES,
  deriveAvailability,
  gmcAvailability,
  schemaOrgAvailability,
} from './availability';

const level = (locationCode: string, onHand: number, reserved = 0, locationActive = true) => ({
  locationCode,
  onHand,
  reserved,
  locationActive,
});

describe('deriveAvailability', () => {
  it('sums sellable units over active locations', () => {
    const result = deriveAvailability({
      productStatus: 'ACTIVE',
      tracked: true,
      levels: [level('TX', 5, 2), level('FL', 4), level('GA', 9, 0, false)],
    });
    expect(result).toEqual({
      status: 'IN_STOCK',
      availableQuantity: 7,
      locations: [
        { code: 'FL', available: 4 },
        { code: 'TX', available: 3 },
      ],
    });
  });

  it('never counts an over-reserved location as negative', () => {
    const result = deriveAvailability({
      productStatus: 'ACTIVE',
      tracked: true,
      levels: [level('FL', 2, 5), level('TX', 1)],
    });
    expect(result.availableQuantity).toBe(1);
  });

  it('is out of stock with no units, or no inventory item at all', () => {
    expect(
      deriveAvailability({ productStatus: 'ACTIVE', tracked: true, levels: [level('FL', 0)] })
        .status,
    ).toBe('OUT_OF_STOCK');
    expect(deriveAvailability({ productStatus: 'ACTIVE', tracked: null, levels: [] }).status).toBe(
      'OUT_OF_STOCK',
    );
  });

  it('is in stock when untracked, and unavailable unless the product is active', () => {
    expect(deriveAvailability({ productStatus: 'ACTIVE', tracked: false, levels: [] }).status).toBe(
      'IN_STOCK',
    );
    expect(
      deriveAvailability({ productStatus: 'DRAFT', tracked: true, levels: [level('FL', 9)] })
        .status,
    ).toBe('UNAVAILABLE');
  });
});

describe('deriveAvailability with a minimum quantity (M5: wheels sell in sets of 4)', () => {
  it('is out of stock when fewer units than one set remain', () => {
    const three = deriveAvailability({
      productStatus: 'ACTIVE',
      tracked: true,
      levels: [level('FL', 2), level('TX', 1)],
      minQuantity: 4,
    });
    expect(three).toMatchObject({ status: 'OUT_OF_STOCK', availableQuantity: 3 });
    const four = deriveAvailability({
      productStatus: 'ACTIVE',
      tracked: true,
      levels: [level('FL', 2), level('TX', 2)],
      minQuantity: 4,
    });
    expect(four.status).toBe('IN_STOCK');
  });

  it('does not apply to untracked variants', () => {
    expect(
      deriveAvailability({ productStatus: 'ACTIVE', tracked: false, levels: [], minQuantity: 4 })
        .status,
    ).toBe('IN_STOCK');
  });
});

describe('page and feed renderings', () => {
  it('agree for every status: an offer exists exactly when a feed item does', () => {
    for (const status of AVAILABILITY_STATUSES) {
      const page = schemaOrgAvailability(status);
      const feed = gmcAvailability(status);
      expect(page === null).toBe(feed === null);
      if (page && feed) expect(page.endsWith('InStock')).toBe(feed === 'in_stock');
    }
  });
});
