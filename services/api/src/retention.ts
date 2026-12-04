import { Logger } from '@nestjs/common';
import type { Atlas } from './atlas.js';
import type { Economy } from './economy.js';
import type { Social } from './social.js';

export async function startRetention(atlas: Atlas, economy: Economy, social: Social, keepProcessAlive: boolean) {
  const logger = new Logger('AtlasWorker');
  const entries = [
    { label: 'Location retention cleanup', submit: () => atlas.prune(), interval: 60_000 },
    { label: 'Craft finalization', submit: () => economy.processCraftJobs(8), interval: 5_000 },
    { label: 'Contest settlement and expiry', submit: () => social.tick(), interval: 5_000 },
  ];
  const stops = await Promise.all(entries.map(async ({ label, submit, interval }) => {
    let running: Promise<void> | undefined;
    const execute = () => {
      running ??= submit()
        .then(() => undefined)
        .catch(() => logger.error(`${label} failed`))
        .finally(() => { running = undefined; });
      return running;
    };
    await execute();
    const timer = setInterval(() => void execute(), interval);
    if (!keepProcessAlive) timer.unref();
    return async () => {
      clearInterval(timer);
      await running;
    };
  }));
  return async () => { await Promise.all(stops.map((stop) => stop())); };
}
