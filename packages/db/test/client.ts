import { PrismaClient } from '@prisma/client';

let client: PrismaClient | undefined;

/** PrismaClient bound to the provisioned test database. */
export function testPrisma(): PrismaClient {
  if (!client) {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) throw new Error('TEST_DATABASE_URL missing — global setup did not run.');
    client = new PrismaClient({ datasources: { db: { url } } });
  }
  return client;
}

export async function disconnectTestPrisma(): Promise<void> {
  await client?.$disconnect();
  client = undefined;
}
