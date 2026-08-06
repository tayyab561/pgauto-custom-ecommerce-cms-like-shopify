import { z } from 'zod';

/**
 * Boundary validation for every auth route (CLAUDE.md: zod at every boundary).
 * Password policy lives here so the API and any future CLI share one rule.
 */

export const passwordSchema = z
  .string()
  .min(12, 'Password must be at least 12 characters')
  .max(200, 'Password must be at most 200 characters');

export const emailSchema = z.string().email().max(254).toLowerCase().trim();

export const totpCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Authenticator code must be 6 digits');

export const adminLoginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(200),
});
export type AdminLoginInput = z.infer<typeof adminLoginSchema>;

export const adminTotpChallengeSchema = z.object({
  challengeToken: z.string().min(1),
  code: z.string().trim().min(1).max(64),
});
export type AdminTotpChallengeInput = z.infer<typeof adminTotpChallengeSchema>;

export const enableTotpSchema = z.object({
  code: totpCodeSchema,
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: passwordSchema,
});

export const createAdminUserSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
  role: z.enum(['OWNER', 'ADMIN', 'STAFF', 'FULFILLMENT']),
});
export type CreateAdminUserInput = z.infer<typeof createAdminUserSchema>;

export const customerRegisterSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
});
export type CustomerRegisterInput = z.infer<typeof customerRegisterSchema>;

export const customerLoginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(200),
});
export type CustomerLoginInput = z.infer<typeof customerLoginSchema>;

export const updateVariantPriceSchema = z.object({
  priceMinor: z.number().int().nonnegative().max(100_000_000),
});
export type UpdateVariantPriceInput = z.infer<typeof updateVariantPriceSchema>;
