import { createApplication } from './app.js';
import { readConfig } from './config.js';
import { startRetention } from './retention.js';

const config = readConfig();
const { app, atlas, economy, social } = await createApplication(config);
app.enableShutdownHooks();
await app.listen(config.port, '0.0.0.0');
if (config.embedRetentionWorker) {
  const stop = await startRetention(atlas, economy, social, false);
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
}
console.log(`Field Atlas API listening on port ${config.port}`);
