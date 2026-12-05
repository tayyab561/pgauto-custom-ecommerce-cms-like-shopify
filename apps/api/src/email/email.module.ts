import { Global, Module } from '@nestjs/common';
import { mailerProvider } from './mailer';
import { EmailService } from './email.service';

/** Global: payments, orders, checkout and auth all queue mail through it. */
@Global()
@Module({
  providers: [EmailService, mailerProvider],
  exports: [EmailService],
})
export class EmailModule {}
