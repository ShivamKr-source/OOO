import 'reflect-metadata';
import {
  Body, Catch, Controller, Get, Headers, HttpCode, HttpException,
  Logger, Module, Param, Post, Put, Query,
} from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { Atlas } from './atlas.js';
import { Economy } from './economy.js';
import { Social } from './social.js';
import { Account } from './account.js';
import type { Config } from './config.js';
import { Database } from './db.js';
import { IdentityProvider } from './identity.js';

const apiLogger = new Logger('AtlasApi');

@Catch()
class AtlasExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    if (exception instanceof HttpException && typeof exception.getResponse() === 'object' &&
        'code' in (exception.getResponse() as object)) {
      response.status(exception.getStatus()).json(exception.getResponse());
      return;
    }
    const status = typeof exception === 'object' && exception && 'status' in exception
      ? exception.status : undefined;
    if (status === 413 || status === 400 || status === 404) {
      const code = status === 413 ? 'request_too_large' : status === 400 ? 'invalid_request' : 'not_found';
      const message = status === 413 ? 'The request exceeds 64 KiB.'
        : status === 400 ? 'Send a valid JSON request.' : 'This endpoint is unavailable.';
      response.status(status).json({ code, message });
      return;
    }
    apiLogger.error('An unexpected request failure occurred');
    response.status(500).json({ code: 'internal_error', message: 'The atlas service could not complete this request.' });
  }
}

@Controller('v1')
class AtlasController {
  constructor(
    private readonly atlas: Atlas,
    private readonly identity: IdentityProvider,
    private readonly economy: Economy,
    private readonly social: Social,
    private readonly account: Account,
  ) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  @Get('me')
  async profile(@Headers('authorization') authorization?: string) {
    return this.atlas.profile(await this.identity.authenticate(authorization));
  }

  @Get('pilots')
  async pilots(@Headers('authorization') authorization?: string) {
    await this.identity.authenticate(authorization);
    return this.atlas.pilots();
  }

  @Get('fixtures/walks')
  async fixtures(@Headers('authorization') authorization?: string) {
    return this.atlas.fixtures(await this.identity.authenticate(authorization));
  }

  @Post('walks')
  async start(
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.atlas.start(await this.identity.authenticate(authorization), body, key);
  }

  @Post('walks/:id/samples\\:batch')
  @HttpCode(200)
  async ingest(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    return this.atlas.ingest(await this.identity.authenticate(authorization), id, body);
  }

  @Post('walks/:id/end')
  @HttpCode(200)
  async end(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.atlas.end(await this.identity.authenticate(authorization), id, body, key);
  }

  @Post('privacy/location\\:withdraw')
  @HttpCode(200)
  async withdraw(
    @Headers('authorization') authorization?: string,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.atlas.withdraw(await this.identity.authenticate(authorization), key);
  }

  @Get('exploration/cells')
  async snapshot(
    @Query('pilot') pilot: unknown,
    @Query('bbox') bbox: unknown,
    @Query('pageToken') page: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    return this.atlas.snapshot(await this.identity.authenticate(authorization), pilot, bbox, page);
  }

  @Get('exploration/changes')
  async changes(
    @Query('cursor') cursor: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    return this.atlas.changes(await this.identity.authenticate(authorization), cursor);
  }

  @Post('map/real-region')
  @HttpCode(200)
  async realRegion(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    return this.atlas.realRegion(await this.identity.authenticate(authorization), body);
  }

  @Get('map/features')
  async features(
    @Query('pilot') pilot: unknown,
    @Query('bbox') bbox: unknown,
    @Query('zoom') zoom: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    return this.atlas.features(await this.identity.authenticate(authorization), pilot, bbox, zoom);
  }

  @Get('progress')
  async progress(@Headers('authorization') authorization?: string) {
    return this.economy.progress(await this.identity.authenticate(authorization));
  }

  @Get('inventory')
  async inventory(@Headers('authorization') authorization?: string) {
    return this.economy.inventory(await this.identity.authenticate(authorization));
  }

  @Get('crafts')
  async crafts(@Headers('authorization') authorization?: string) {
    return this.economy.crafts(await this.identity.authenticate(authorization));
  }

  @Get('crafts/shared')
  async sharedCrafts(@Headers('authorization') authorization?: string) {
    return this.economy.sharedCrafts(await this.identity.authenticate(authorization));
  }

  @Get('crafts/:id')
  async craft(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    return this.economy.craft(await this.identity.authenticate(authorization), id);
  }

  @Get('craft-jobs/:id')
  async craftJob(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    return this.economy.craftJob(await this.identity.authenticate(authorization), id);
  }

  @Get('parcels')
  async parcels(@Headers('authorization') authorization?: string) {
    return this.social.parcels(await this.identity.authenticate(authorization));
  }

  @Get('social/profile')
  async socialProfile(@Headers('authorization') authorization?: string) {
    return this.social.profile(await this.identity.authenticate(authorization));
  }

  @Get('social/reports')
  async reports(@Headers('authorization') authorization?: string) {
    return this.social.reports(await this.identity.authenticate(authorization));
  }

  @Get('social/moderation')
  async moderationQueue(@Headers('authorization') authorization?: string) {
    return this.social.moderationQueue(await this.identity.authenticate(authorization));
  }

  @Post('social/moderation/:id')
  @HttpCode(200)
  async moderate(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.moderate(await this.identity.authenticate(authorization), id, body, key);
  }

  @Get('social/players')
  async players(@Headers('authorization') authorization?: string) {
    return this.social.players(await this.identity.authenticate(authorization));
  }

  @Get('inbox')
  async inbox(@Headers('authorization') authorization?: string) {
    return this.social.inbox(await this.identity.authenticate(authorization));
  }

  @Get('chat/threads/:id/messages')
  async messages(@Param('id') id: string, @Query('before') before: unknown, @Headers('authorization') authorization?: string) {
    return this.social.messages(await this.identity.authenticate(authorization), id, before);
  }

  @Get('alliances')
  async alliances(@Headers('authorization') authorization?: string) {
    return this.social.alliances(await this.identity.authenticate(authorization));
  }

  @Put('profile/equipped-title')
  @HttpCode(200)
  async equipTitle(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    return this.economy.equipTitle(await this.identity.authenticate(authorization), body);
  }

  @Post('crafts\\:finalize')
  @HttpCode(200)
  async finalize(@Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.economy.finalize(await this.identity.authenticate(authorization), body, key);
  }

  @Put('crafts/:id/sharing')
  @HttpCode(200)
  async shareCraft(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string) {
    return this.economy.shareCraft(await this.identity.authenticate(authorization), id, body);
  }

  @Post('parcels/:id/claim')
  @HttpCode(200)
  async claim(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.claim(await this.identity.authenticate(authorization), id, body, key);
  }

  @Put('social/visibility')
  @HttpCode(200)
  async visibility(@Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.visibility(await this.identity.authenticate(authorization), body, key);
  }

  @Post('social/demo')
  @HttpCode(200)
  async demo(@Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.demo(await this.identity.authenticate(authorization), key);
  }

  @Post('chat/requests')
  @HttpCode(200)
  async chatRequest(@Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.chatRequest(await this.identity.authenticate(authorization), body, key);
  }

  @Post('chat/requests/:id/respond')
  @HttpCode(200)
  async respondToChat(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.respondToChat(await this.identity.authenticate(authorization), id, body, key);
  }

  @Post('chat/threads/:id/messages')
  @HttpCode(200)
  async sendMessage(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.sendMessage(await this.identity.authenticate(authorization), id, body, key);
  }

  @Post('chat/threads/:id/mute')
  @HttpCode(200)
  async mute(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.mute(await this.identity.authenticate(authorization), id, body, key);
  }

  @Post('social/blocks')
  @HttpCode(200)
  async block(@Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.block(await this.identity.authenticate(authorization), body, key);
  }

  @Post('social/reports')
  @HttpCode(200)
  async report(@Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.report(await this.identity.authenticate(authorization), body, key);
  }

  @Post('social/reports/:id/appeal')
  @HttpCode(200)
  async appeal(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.appeal(await this.identity.authenticate(authorization), id, body, key);
  }

  @Post('challenges')
  @HttpCode(200)
  async challenge(@Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.challenge(await this.identity.authenticate(authorization), body, key);
  }

  @Post('challenges/:id/respond')
  @HttpCode(200)
  async respondToChallenge(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.respondToChallenge(await this.identity.authenticate(authorization), id, body, key);
  }

  @Post('challenges/:id/submit')
  @HttpCode(200)
  async submit(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.submit(await this.identity.authenticate(authorization), id, body, key);
  }

  @Post('challenges/:id/settle')
  @HttpCode(200)
  async settleChallenge(@Param('id') id: string, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.settleChallenge(await this.identity.authenticate(authorization), id, key);
  }

  @Post('challenges/:id/cancel')
  @HttpCode(200)
  async cancelChallenge(@Param('id') id: string, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.cancelChallenge(await this.identity.authenticate(authorization), id, key);
  }

  @Post('alliances')
  @HttpCode(200)
  async createAlliance(@Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.createAlliance(await this.identity.authenticate(authorization), body, key);
  }

  @Post('alliances/:id/invite')
  @HttpCode(200)
  async invite(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.invite(await this.identity.authenticate(authorization), id, body, key);
  }

  @Post('alliances/invitations/:id/respond')
  @HttpCode(200)
  async respondToInvite(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.respondToInvite(await this.identity.authenticate(authorization), id, body, key);
  }

  @Post('alliances/:id/pool')
  @HttpCode(200)
  async offerCraft(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.offerCraft(await this.identity.authenticate(authorization), id, body, key);
  }

  @Post('alliances/:id/pool/:grantId/revoke')
  @HttpCode(200)
  async revokeCraft(@Param('id') id: string, @Param('grantId') grantId: string, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.revokeCraft(await this.identity.authenticate(authorization), id, grantId, key);
  }

  @Post('alliances/:id/members/:playerId/remove')
  @HttpCode(200)
  async removeMember(@Param('id') id: string, @Param('playerId') playerId: string, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.removeMember(await this.identity.authenticate(authorization), id, playerId, key);
  }

  @Post('alliances/:id/leave')
  @HttpCode(200)
  async leaveAlliance(@Param('id') id: string, @Headers('authorization') authorization?: string, @Headers('idempotency-key') key?: string) {
    return this.social.leaveAlliance(await this.identity.authenticate(authorization), id, key);
  }

  @Post('account\\:delete')
  @HttpCode(200)
  async removeAccount(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    return this.account.remove(await this.identity.authenticate(authorization), body);
  }

  @Get('craft-recipes')
  async recipes(@Headers('authorization') authorization?: string) {
    await this.identity.authenticate(authorization);
    return this.economy.recipes();
  }

  @Get('account/export')
  async exportAccount(@Headers('authorization') authorization?: string) {
    const identity = await this.identity.authenticate(authorization);
    const [account, progress, inventory, crafts, social] = await Promise.all([
      this.account.export(identity), this.economy.progress(identity), this.economy.inventory(identity),
      this.economy.crafts(identity), this.social.inbox(identity, true).catch((error: unknown) => {
        if (error instanceof HttpException && error.getStatus() === 404) return null;
        throw error;
      }),
    ]);
    return { ...account, progress, inventory, crafts, social };
  }
}

export async function createApplication(config: Config, now?: () => number) {
  const database = new Database(config.databaseUrl);
  const atlas = new Atlas(database, config, now);
  const economy = new Economy(database, config, now);
  const social = new Social(database, config, now);
  @Module({
    controllers: [AtlasController],
    providers: [
      { provide: Database, useValue: database },
      { provide: Atlas, useValue: atlas },
      { provide: IdentityProvider, useValue: new IdentityProvider(config, database) },
      { provide: Economy, useValue: economy },
      { provide: Social, useValue: social },
      { provide: Account, useValue: new Account(database, config) },
    ],
  })
  class AtlasModule {}

  const app = await NestFactory.create(AtlasModule, { bodyParser: false, logger: ['error', 'warn'] });
  app.getHttpAdapter().getInstance().disable('x-powered-by');
  app.use((_request: Request, response: Response, next: NextFunction) => {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.enableCors({
    origin(origin: string | undefined, callback: (error: Error | null, allowed: boolean) => void) {
      const loopback = origin && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin);
      callback(null, !origin || config.corsOrigins.has(origin) || (!config.production && Boolean(loopback)));
    },
  });
  app.use(express.json({ limit: '64kb', inflate: false }));
  app.useGlobalFilters(new AtlasExceptionFilter());
  return { app, atlas, economy, social };
}
