import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../../test/harness';
import {
  STORE_ID_REDIS_KEY,
  StoreIdentityError,
  StoreIdentityService,
  currentStoreId,
} from './store-identity.service';
import { StorageService } from './storage.service';

/**
 * ADR 0004 isolation guard (pre-launch). The harness boots as store "dev"
 * (STORE_ID unset), which claims the test database, Redis db 15 and the test
 * bucket; these tests then try to use them as another store.
 */
describe('store identity (pre-launch, ADR 0004)', () => {
  let h: Harness;
  let identity: StoreIdentityService;

  beforeAll(async () => {
    h = await createHarness();
    identity = h.app.get(StoreIdentityService);
  });
  afterAll(async () => {
    await h.redis.client.set(STORE_ID_REDIS_KEY, 'dev');
    await h.close();
  });

  it('claims are idempotent for the owning store', async () => {
    await expect(identity.claimAll('dev')).resolves.toBeUndefined();
    await expect(identity.claimAll('dev')).resolves.toBeUndefined();
    const rows = await h.prisma.$queryRaw<
      { store_key: string }[]
    >`SELECT store_key FROM store_identity`;
    expect(rows).toEqual([{ store_key: 'dev' }]);
  });

  it("refuses another store's database, Redis and bucket", async () => {
    await expect(identity.claimDatabase('clothing')).rejects.toBeInstanceOf(StoreIdentityError);
    await expect(identity.claimRedis('clothing')).rejects.toThrow(/Redis belongs to store "dev"/);
    await expect(identity.claimBucket('clothing')).rejects.toThrow(
      /bucket .* belongs to store "dev"/,
    );
    // Nothing was overwritten by the failed claims.
    expect(await h.redis.client.get(STORE_ID_REDIS_KEY)).toBe('dev');
    const marker = await h.app.get(StorageService).getIfExists('.store-id');
    expect(marker?.toString()).toBe('dev');
  });

  it('re-claims an emptied Redis (a restart without persistence is not a mismatch)', async () => {
    await h.redis.client.del(STORE_ID_REDIS_KEY);
    await expect(identity.claimRedis('dev')).resolves.toBeUndefined();
    expect(await h.redis.client.get(STORE_ID_REDIS_KEY)).toBe('dev');
  });

  it('a second store pointed at the same resources does not boot', async () => {
    const previous = process.env.STORE_ID;
    process.env.STORE_ID = 'clothing';
    try {
      await expect(createHarness()).rejects.toThrow(/belongs to store "dev"/);
    } finally {
      if (previous === undefined) delete process.env.STORE_ID;
      else process.env.STORE_ID = previous;
    }
  });

  it('the database refuses a second identity row or a malformed id', async () => {
    await expect(
      h.prisma
        .$executeRaw`INSERT INTO store_identity (id, store_key, updated_at) VALUES (2, 'x2', now())`,
    ).rejects.toThrow(/store_identity_single_row/);
    await expect(
      h.prisma.$executeRaw`UPDATE store_identity SET store_key = 'Bad Id' WHERE id = 1`,
    ).rejects.toThrow(/store_identity_store_key_format/);
  });

  it('requires STORE_ID in production and defaults to "dev" elsewhere', () => {
    expect(currentStoreId({})).toBe('dev');
    expect(currentStoreId({ STORE_ID: 'pets' })).toBe('pets');
    expect(() => currentStoreId({ NODE_ENV: 'production' })).toThrow(/STORE_ID/);
  });
});
