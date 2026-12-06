import { Controller, Get, HttpException, HttpStatus } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { type CheckResult, checkDependencies } from '../common/readiness';

export interface HealthStatus {
  status: 'ok';
  uptimeSeconds: number;
  timestamp: string;
}

export interface ReadinessStatus {
  status: 'ok' | 'unavailable';
  checks: { database: CheckResult; redis: CheckResult };
}

/**
 * `GET /health` — liveness: the process is up and serving. Never touches a
 * dependency, so a database blip doesn't get the container restarted.
 *
 * `GET /health/ready` — readiness: Postgres and Redis answer. 503 otherwise.
 * Used by the deploy script before switching traffic and by the external
 * uptime monitor (docs/modules/pre-launch.md).
 */
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  @Get()
  check(): HealthStatus {
    return {
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  async ready(): Promise<ReadinessStatus> {
    const checks = await checkDependencies({
      database: () => this.prisma.$queryRaw`SELECT 1`,
      redis: () => this.redis.client.ping(),
    });
    const ok = checks.database === 'ok' && checks.redis === 'ok';
    const body: ReadinessStatus = { status: ok ? 'ok' : 'unavailable', checks };
    if (!ok) throw new HttpException(body, HttpStatus.SERVICE_UNAVAILABLE);
    return body;
  }
}
