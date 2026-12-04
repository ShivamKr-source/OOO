import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrationDirectory } from '../src/config.js';
import { Database } from '../src/db.js';

export async function migrate(database: Database) {
  const files = (await readdir(migrationDirectory)).filter((name) => /^\d+_.*\.sql$/.test(name)).sort();
  await database.transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(106125, 1)');
    await db.query('CREATE TABLE IF NOT EXISTS atlas_migrations (name text PRIMARY KEY)');
    for (const name of files) {
      if ((await db.query('SELECT 1 FROM atlas_migrations WHERE name = $1', [name])).rowCount) continue;
      await db.query(await readFile(join(migrationDirectory, name), 'utf8'));
      await db.query('INSERT INTO atlas_migrations (name) VALUES ($1)', [name]);
      console.log(`Applied ${name}`);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const database = new Database(process.env.DATABASE_URL);
  try {
    await migrate(database);
  } finally {
    await database.onApplicationShutdown();
  }
}
