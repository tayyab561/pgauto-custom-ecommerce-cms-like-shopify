import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { Prisma } from '@pgautohub/db';
import { ZodError } from 'zod';
import { validationError } from './zod-body.pipe';

/**
 * Last line of the HTTP boundary.
 *
 * - HttpExceptions pass through unchanged.
 * - A ZodError that escaped a pipe is a 400 with field paths, never a 500.
 * - Known Prisma errors map to the status the caller can act on: a unique
 *   violation lost to a race is a 409, a row deleted mid-request is a 404.
 * - Anything else is a 500 whose body says nothing about internals. The detail
 *   goes to the log, not the client: stack traces and SQL fragments are
 *   reconnaissance for an attacker.
 */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('HTTP');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const error = this.toHttpException(exception);
    res.status(error.getStatus()).json(this.body(error));
  }

  private toHttpException(exception: unknown): HttpException {
    if (exception instanceof HttpException) return exception;
    if (exception instanceof ZodError) return validationError(exception.issues);

    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      switch (exception.code) {
        case 'P2002':
          return new HttpException(
            { statusCode: HttpStatus.CONFLICT, message: 'A record with that value already exists' },
            HttpStatus.CONFLICT,
          );
        case 'P2025':
          return new HttpException(
            { statusCode: HttpStatus.NOT_FOUND, message: 'Not found' },
            HttpStatus.NOT_FOUND,
          );
        case 'P2003':
          return new HttpException(
            { statusCode: HttpStatus.BAD_REQUEST, message: 'A referenced record does not exist' },
            HttpStatus.BAD_REQUEST,
          );
      }
    }

    this.logger.error(
      exception instanceof Error ? (exception.stack ?? exception.message) : String(exception),
    );
    return new HttpException(
      { statusCode: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Internal server error' },
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }

  private body(error: HttpException): object {
    const response = error.getResponse();
    return typeof response === 'string'
      ? { statusCode: error.getStatus(), message: response }
      : response;
  }
}
