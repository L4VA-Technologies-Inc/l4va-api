import { ConsoleLogger } from '@nestjs/common';

import { redactSecrets } from '../utils/redact-secrets';

const clean = (value: unknown): unknown => (typeof value === 'string' ? redactSecrets(value) : value);

/** App-wide logger: nothing reaches stdout with an RPC API key in it, whichever service logged it. */
export class RedactingLogger extends ConsoleLogger {
  log(message: unknown, ...rest: unknown[]): void {
    super.log(clean(message), ...rest.map(clean));
  }

  error(message: unknown, ...rest: unknown[]): void {
    super.error(clean(message), ...rest.map(clean));
  }

  warn(message: unknown, ...rest: unknown[]): void {
    super.warn(clean(message), ...rest.map(clean));
  }

  debug(message: unknown, ...rest: unknown[]): void {
    super.debug(clean(message), ...rest.map(clean));
  }

  verbose(message: unknown, ...rest: unknown[]): void {
    super.verbose(clean(message), ...rest.map(clean));
  }

  fatal(message: unknown, ...rest: unknown[]): void {
    super.fatal(clean(message), ...rest.map(clean));
  }
}
