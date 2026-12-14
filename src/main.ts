import './instrument';
import { LogLevel, ValidationPipe, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import * as bodyParser from 'body-parser';

import { AppModule } from './app.module';
import { installCardanoApiFetchRetry } from './common/cardano/cardano-api-fetch-retry';
import { RedactingLogger } from './common/services/redacting-logger.service';
import { loadSecrets } from './load-gcp-secrets';

installCardanoApiFetchRetry();

const LOG_LEVELS: LogLevel[] = ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'];

// LOG_LEVEL is a threshold (e.g. "log" = fatal+error+warn+log, drops DEBUG/VERBOSE).
// Unset = everything, same as Nest's default.
function resolveLogLevels(): LogLevel[] {
  const fallback = 'verbose';
  const wanted = (process.env.LOG_LEVEL || fallback).trim().toLowerCase() as LogLevel;
  const idx = LOG_LEVELS.indexOf(wanted);
  return LOG_LEVELS.slice(0, (idx === -1 ? LOG_LEVELS.indexOf(fallback) : idx) + 1);
}

async function bootstrap(): Promise<void> {
  try {
    await loadSecrets();
    // eslint-disable-next-line no-console
    console.log('Secrets loaded successfully, initializing application modules...');
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to load secrets:', error.message || error);
  }
  const app = await NestFactory.create(AppModule, {
    bodyParser: false, // Disable default body parser so we can configure it manually
    logger: new RedactingLogger('', { logLevels: resolveLogLevels() }),
  });

  // Configure CORS
  app.enableCors({
    origin: [
      'https://l4va.org',
      'https://www.l4va.org',
      'https://app.l4va.org',
      'https://admin.l4va.org',
      'https://testnet.l4va.org',
      'https://l4va.org',
      'https://www.l4va.org',
      'https://testnet-tge.l4va.org',
      'https://dev-admin.l4va.org',
      'https://l4va.cryptounity.space',
      'http://localhost:3000',
      'http://localhost:5173',
      'http://localhost:8000',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:8000',
    ],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  });

  // Configure body parsers with increased limits for webhook endpoint
  // Raw body parser for signature verification on webhook
  app.use('/blockchain/tx-webhook', bodyParser.raw({ type: 'application/json', limit: '50mb' }));

  // Raw body parser for the EVM (Alchemy) webhook so the x-alchemy-signature
  // HMAC can be verified against the exact request bytes. Uses the full
  // prefixed path since this middleware runs before Nest routing/versioning.
  app.use('/api/v1/blockchain/evm-tx-webhook', bodyParser.raw({ type: 'application/json', limit: '50mb' }));

  // JSON body parser for all other routes. Kept small to limit the DoS surface;
  // the webhook endpoints above declare their own 50mb raw limit. File uploads
  // go through multipart (FileInterceptor/multer), not this parser.
  app.use(bodyParser.json({ limit: '5mb' }));
  app.use(bodyParser.urlencoded({ extended: true, limit: '5mb' }));

  app.setGlobalPrefix('api');
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
  });

  const config = new DocumentBuilder()
    .setTitle('L4VA API Documentation')
    .setDescription('API documentation for the L4VA system')
    .setVersion('1.0')
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api', app, document);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: false,
      transform: true,
      transformOptions: { excludeExtraneousValues: false },
    })
  );

  await app.listen(process.env.PORT ?? 3000).then(() => {
    console.log(`Server started on port: ${process.env.PORT ?? 3000}`);
  });
}
bootstrap();
