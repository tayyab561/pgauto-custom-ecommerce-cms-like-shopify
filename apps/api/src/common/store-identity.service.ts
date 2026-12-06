import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { RedisService } from './redis.service';
import { StorageService } from './storage.service';
import { STORE_ID_PATTERN, assertProductionConfig } from './production-config';

/** Redis key and bucket object that record which store owns them. */
export const STORE_ID_REDIS_KEY = 'pgah:store-id';
export const STORE_ID_OBJECT_KEY = '.store-id';

export class StoreIdentityError extends Error {
  constructor(resource: string, expected: string, found: string) {
    super(
      `Refusing to start: ${resource} belongs to store "${found}", but STORE_ID is "${expected}". ` +
        'Each store needs its own database, Redis and bucket (ADR 0004).',
    );
    this.name = 'StoreIdentityError';
  }
}

/** STORE_ID, or "dev" outside production (assertProductionConfig requires it there). */
export function currentStoreId(env: Record<string, string | undefined> = process.env): string {
  const id = env.STORE_ID?.trim();
  if (id && STORE_ID_PATTERN.test(id)) return id;
  if (env.NODE_ENV === 'production') throw new Error('STORE_ID is missing or malformed');
  return 'dev';
}

/**
 * Enforces ADR 0004's isolation rule at boot (pre-launch pass).
 *
 * Every store runs the same code with the same queue names, Redis key
 * patterns and object keys. If two stores' environments named the same
 * Redis, one store's worker would run the other's jobs; the same bucket, and
 * one store's GMC feed would be served as the other's; the same database,
 * and everything mixes. Configuration is the only thing keeping them apart,
 * so it is checked rather than trusted:
 *
 * the first process of a store to start writes its STORE_ID into the
 * database (`store_identity`), Redis (`pgah:store-id`) and the bucket
 * (`.store-id`). Every later boot, API or worker, compares and refuses to
 * start on a mismatch. An emptied Redis is simply claimed again.
 *
 * Runs after every module has initialised (the bucket exists by then).
 */
@Injectable()
export class StoreIdentityService implements OnApplicationBootstrap {
  private readonly logger = new Logger(StoreIdentityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly storage: StorageService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    assertProductionConfig();
    const storeId = currentStoreId();
    await this.claimAll(storeId);
    this.logger.log(`Store "${storeId}": database, Redis and bucket verified`);
  }

  async claimAll(storeId: string): Promise<void> {
    await this.claimDatabase(storeId);
    await this.claimRedis(storeId);
    await this.claimBucket(storeId);
  }

  async claimDatabase(storeId: string): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO store_identity (id, store_key, updated_at)
      VALUES (1, ${storeId}, now())
      ON CONFLICT (id) DO NOTHING`;
    const rows = await this.prisma.$queryRaw<{ store_key: string }[]>`
      SELECT store_key FROM store_identity WHERE id = 1`;
    const found = rows[0]?.store_key ?? storeId;
    if (found !== storeId) throw new StoreIdentityError('the database', storeId, found);
  }

  async claimRedis(storeId: string): Promise<void> {
    await this.redis.client.set(STORE_ID_REDIS_KEY, storeId, 'NX');
    const found = (await this.redis.client.get(STORE_ID_REDIS_KEY)) ?? storeId;
    if (found !== storeId) throw new StoreIdentityError('Redis', storeId, found);
  }

  async claimBucket(storeId: string): Promise<void> {
    const existing = await this.storage.getIfExists(STORE_ID_OBJECT_KEY);
    if (!existing) {
      await this.storage.put(STORE_ID_OBJECT_KEY, Buffer.from(storeId), 'text/plain');
      return;
    }
    const found = existing.toString('utf8').trim();
    if (found !== storeId) {
      throw new StoreIdentityError(`bucket "${this.storage.bucketName()}"`, storeId, found);
    }
  }
}
