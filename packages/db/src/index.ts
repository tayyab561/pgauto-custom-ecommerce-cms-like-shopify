import { PrismaClient } from '@prisma/client';

export * from '@prisma/client';

declare global {
  var __prisma: PrismaClient | undefined;
}

/**
 * Process-wide PrismaClient singleton. The global slot survives hot reloads in
 * dev so we never leak connection pools.
 */
export function getPrisma(): PrismaClient {
  if (!globalThis.__prisma) {
    globalThis.__prisma = new PrismaClient();
  }
  return globalThis.__prisma;
}
