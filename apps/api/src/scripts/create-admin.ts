/**
 * Bootstraps the first admin account (there is no self-signup for admins).
 *
 *   node src/scripts/create-admin.ts <email> <password> [role]
 *
 * Acts as SYSTEM, so it works before any owner exists. Every creation is
 * written to the audit log with actor `system:bootstrap-script`.
 */
import { PrismaClient } from '@pgautohub/db';
import { createAdminUserSchema, hashPassword, systemActor } from '@pgautohub/shared';

async function main(): Promise<void> {
  const [email, password, role = 'OWNER'] = process.argv.slice(2);

  if (!email || !password) {
    console.error('Usage: node src/scripts/create-admin.ts <email> <password> [role]');
    process.exitCode = 1;
    return;
  }

  const parsed = createAdminUserSchema.safeParse({ email, password, role });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      console.error(`  ${issue.path.join('.') || 'input'}: ${issue.message}`);
    }
    process.exitCode = 1;
    return;
  }

  const prisma = new PrismaClient();
  try {
    const existing = await prisma.adminUser.findUnique({ where: { email: parsed.data.email } });
    if (existing) {
      console.error(`An admin with email ${parsed.data.email} already exists.`);
      process.exitCode = 1;
      return;
    }

    const user = await prisma.adminUser.create({
      data: {
        email: parsed.data.email,
        passwordHash: await hashPassword(parsed.data.password),
        role: parsed.data.role,
      },
    });

    const actor = systemActor('bootstrap-script');
    await prisma.auditLog.create({
      data: {
        actorType: 'SYSTEM',
        actorEmail: `system:${actor.reason}`,
        action: 'admin.created',
        subjectType: 'admin_user',
        subjectId: user.id,
        after: { email: user.email, role: user.role },
      },
    });

    console.log(`Created ${user.role} ${user.email} (${user.id}).`);
    console.log('Enable 2FA from the admin UI before using this account in production.');
  } finally {
    await prisma.$disconnect();
  }
}

void main();
