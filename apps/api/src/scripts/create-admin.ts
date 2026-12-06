/**
 * Bootstraps the first admin account (there is no self-signup for admins).
 *
 *   ADMIN_PASSWORD=… node dist/scripts/create-admin.js <email> [role]
 *   node dist/scripts/create-admin.js <email> [role]      # password on stdin
 *
 * The password is never an argument (shell history, `ps`): see
 * create-admin-args.ts. Acts as SYSTEM, so it works before any owner exists.
 * Every creation is written to the audit log with actor
 * `system:bootstrap-script`.
 */
import { PrismaClient } from '@pgautohub/db';
import { createAdminUserSchema, hashPassword, systemActor } from '@pgautohub/shared';
import { parseCreateAdminArgs } from './create-admin-args';

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY)
    process.stderr.write('Password (input is echoed; prefer ADMIN_PASSWORD): ');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk as Buffer));
    if (process.stdin.isTTY && Buffer.concat(chunks).includes(10)) break;
  }
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/, 1)[0] ?? '';
}

async function main(): Promise<void> {
  const args = parseCreateAdminArgs(process.argv.slice(2), process.env);
  if (!args.ok) {
    console.error(args.error);
    process.exitCode = 1;
    return;
  }
  const { email, role } = args;
  const password = args.password ?? (await readStdin());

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
