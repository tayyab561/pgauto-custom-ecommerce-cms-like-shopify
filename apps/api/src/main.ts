import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './common/configure-app';
import { AppLogger, installProcessHandlers } from './common/logger';

async function bootstrap(): Promise<void> {
  // Pre-launch: structured, redacted logs; no debug in production (common/logger.ts).
  const logger = new AppLogger();
  installProcessHandlers(logger, 'API');

  // rawBody: payment webhooks verify their signature over the exact bytes received.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    logger,
  });
  configureApp(app, {
    // LOG_ACCESS=0 turns the access log off (e.g. when Caddy's is enough).
    accessLog:
      process.env.LOG_ACCESS === '0'
        ? undefined
        : (entry) =>
            logger.event('log', 'Access', `${entry.method} ${entry.path} ${entry.status}`, {
              ...entry,
            }),
  });
  // SIGTERM (docker stop) closes the server and the Prisma/Redis connections.
  app.enableShutdownHooks();

  const port = Number(process.env.API_PORT ?? 4000);
  await app.listen(port);
  logger.log(`API listening on port ${port} (/api/v1)`, 'Bootstrap');
}

// A failed boot (bad configuration, another store's database) must exit
// non-zero, so the deploy script and the container see it.
bootstrap().catch((err: unknown) => {
  new AppLogger().event('fatal', 'API', 'Failed to start', {
    error: err instanceof Error ? (err.stack ?? err.message) : String(err),
  });
  process.exit(1);
});
