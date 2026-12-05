import { BadRequestException, type PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';

/**
 * Validates a request body against a zod schema (CLAUDE.md: zod at every
 * boundary). Returns field-level errors without echoing submitted values,
 * so a validation response never reflects a password back to the client.
 */
export class ZodBody<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    throw validationError(result.error.issues);
  }
}

/** Same as ZodBody, for `@Query()`: a bad query string is a 400, not a 500. */
export class ZodQuery<T> extends ZodBody<T> {}

export function validationError(
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
): BadRequestException {
  return new BadRequestException({
    message: 'Validation failed',
    errors: issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message,
    })),
  });
}
