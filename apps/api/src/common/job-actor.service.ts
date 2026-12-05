import { Injectable } from '@nestjs/common';
import { type Actor, systemActor } from '@pgautohub/shared';
import { PrismaService } from './prisma.service';

export class JobActorUnavailableError extends Error {
  constructor(actorId: string) {
    super(`Requesting admin ${actorId} no longer exists or is deactivated; job refused`);
    this.name = 'JobActorUnavailableError';
  }
}

/**
 * Turns "who asked for this job" into an Actor, at the moment the job runs.
 *
 * A job payload carries only the requesting admin's id. Their role and active
 * flag are read now, not trusted from the payload: a demoted or deactivated
 * admin's queued work must not run with the authority they used to have, and
 * nobody who can write to Redis can mint a privileged actor by enqueueing a
 * job.
 */
@Injectable()
export class JobActorService {
  constructor(private readonly prisma: PrismaService) {}

  async resolve(actorId: string | null, systemReason: string): Promise<Actor> {
    if (actorId === null) return systemActor(systemReason);

    const user = await this.prisma.adminUser.findUnique({
      where: { id: actorId },
      select: { id: true, email: true, role: true, isActive: true },
    });
    if (!user || !user.isActive) throw new JobActorUnavailableError(actorId);

    return { type: 'ADMIN', id: user.id, email: user.email, role: user.role };
  }
}
