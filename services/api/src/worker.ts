import { Logger } from '@nestjs/common';
import { Atlas } from './atlas.js';
import { readConfig } from './config.js';
import { Database } from './db.js';
import { Economy } from './economy.js';
import { Social } from './social.js';
import { startRetention } from './retention.js';

const config = readConfig();
const database = new Database(config.databaseUrl);
const stop = await startRetention(
  new Atlas(database, config), new Economy(database, config), new Social(database, config), true,
);
new Logger('AtlasWorker').log('Field Atlas worker started');

async function shutdown() {
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
  await stop();
  await database.onApplicationShutdown();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
