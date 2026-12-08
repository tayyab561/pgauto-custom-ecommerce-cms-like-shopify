/**
 * The browser-safe entry point (`@pgautohub/shared/browser`), for the
 * storefront. The main entry also exports password hashing and TOTP, which
 * pull in a native module (`@node-rs/argon2`) and `node:crypto` that can't be
 * bundled for a browser. Only pure, dependency-free modules (plus zod) go
 * here; the boundary test in `browser.test.ts` keeps it that way.
 */
export * from './money';
export * from './inventory/availability';
export * from './checkout/rules';
export * from './checkout/discounts';
export * from './schemas/checkout';
export * from './schemas/orders';
export * from './schemas/auth';
export * from './schemas/storefront';
export * from './storefront/structured-data';
export * from './storefront/offer';
// Admin app: forms validate with the API's own schemas, and the role matrix
// hides controls a role can't use (the API still enforces every permission).
export * from './schemas/catalog';
export * from './auth/permissions';
