import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { RedisService } from '../common/redis.service';

export type SessionAudience = 'admin' | 'customer';

export interface SessionRecord {
  userId: string;
  audience: SessionAudience;
  createdAt: string;
}

/** Admin sessions are short: an unattended admin laptop is the bigger risk. */
const TTL_SECONDS: Record<SessionAudience, number> = {
  admin: 12 * 60 * 60,
  customer: 30 * 24 * 60 * 60,
};

export const SESSION_COOKIE: Record<SessionAudience, string> = {
  admin: 'pgah_admin',
  customer: 'pgah_customer',
};

/**
 * Opaque session tokens in Redis (ADR 0003).
 *
 * The raw token never becomes a Redis key — keys hold its SHA-256. A dumped
 * Redis database therefore yields no usable session tokens, the same reason
 * passwords are not stored in plaintext.
 */
@Injectable()
export class SessionService {
  constructor(private readonly redis: RedisService) {}

  private key(audience: SessionAudience, token: string): string {
    return `session:${audience}:${createHash('sha256').update(token).digest('hex')}`;
  }

  private userIndexKey(audience: SessionAudience, userId: string): string {
    return `sessions:${audience}:${userId}`;
  }

  async create(audience: SessionAudience, userId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const record: SessionRecord = {
      userId,
      audience,
      createdAt: new Date().toISOString(),
    };
    const ttl = TTL_SECONDS[audience];

    await this.redis.client.set(this.key(audience, token), JSON.stringify(record), 'EX', ttl);
    // Index the session so "log out everywhere" can find it.
    const index = this.userIndexKey(audience, userId);
    await this.redis.client.sadd(index, this.key(audience, token));
    await this.redis.client.expire(index, ttl);

    return token;
  }

  /** Reads a session and slides its expiry forward. */
  async read(audience: SessionAudience, token: string): Promise<SessionRecord | null> {
    const key = this.key(audience, token);
    const raw = await this.redis.client.get(key);
    if (!raw) return null;

    const record = JSON.parse(raw) as SessionRecord;
    // Audience is checked here as well as by the key namespace: a customer
    // token must never satisfy an admin guard even if namespacing regressed.
    if (record.audience !== audience) return null;

    await this.redis.client.expire(key, TTL_SECONDS[audience]);
    return record;
  }

  async destroy(audience: SessionAudience, token: string): Promise<void> {
    const key = this.key(audience, token);
    const raw = await this.redis.client.get(key);
    if (raw) {
      const record = JSON.parse(raw) as SessionRecord;
      await this.redis.client.srem(this.userIndexKey(audience, record.userId), key);
    }
    await this.redis.client.del(key);
  }

  /** Revokes every session for a user. Runs on password change and 2FA reset. */
  async destroyAllForUser(audience: SessionAudience, userId: string): Promise<number> {
    const index = this.userIndexKey(audience, userId);
    const keys = await this.redis.client.smembers(index);
    if (keys.length > 0) await this.redis.client.del(...keys);
    await this.redis.client.del(index);
    return keys.length;
  }

  ttlSeconds(audience: SessionAudience): number {
    return TTL_SECONDS[audience];
  }
}
