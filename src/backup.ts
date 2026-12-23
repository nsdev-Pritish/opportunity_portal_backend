/**
 * Daily Postgres backup to Cloudflare R2: pg_dump → gzip → multipart upload, fully streamed.
 *
 * Scheduled in-process by startBackupSchedule() (called from server.ts). Manual run:
 *   npx tsx src/backup.ts        local checkout
 *   node dist/backup.js          inside the Docker image, which ships dist/ but not src/
 *
 * Environment:
 *   DATABASE_URL           already set; the database to dump
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME
 *                          already set, shared with r2.service.ts
 *   R2_ENDPOINT            optional, default derived from R2_ACCOUNT_ID
 *   BACKUP_ENABLED         "true" to schedule; unset or anything else leaves it off
 *   BACKUP_SCHEDULE        optional, default "0 12 * * *"
 *   BACKUP_TIMEZONE        optional, default "Asia/Kolkata"
 *   SLACK_WEBHOOK_URL      optional, failure alerts
 *   PG_DUMP_PATH           optional, default "pg_dump"; must be >= the server's major version
 *
 * Backups share the uploads bucket, under backups/. That bucket is served over a public URL, so
 * each key carries a random UUID: anyone who learns a full key can download the dump.
 *
 * Retention is handled by R2 lifecycle rules, not here. Scope them to backups/<db>/daily/ and
 * backups/<db>/monthly/; a bucket-wide rule would delete user uploads.
 * Never log the config object or a raw error: both can carry credentials.
 */
import 'dotenv/config';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createGzip } from 'node:zlib';
import {
  CopyObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Cron } from 'croner';
import { logger } from './utils/logger.js';

const MIN_BACKUP_BYTES = 1024;
const STDERR_TAIL_CHARS = 2000;
const REQUIRED_ENV = [
  'DATABASE_URL',
  'R2_ACCOUNT_ID',
  'R2_BUCKET_NAME',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
] as const;

type Config = ReturnType<typeof loadConfig>;

function loadConfig() {
  const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing environment variables: ${missing.join(', ')}`);
  }

  return {
    ...parseDatabaseUrl(process.env.DATABASE_URL!),
    pgDumpPath: process.env.PG_DUMP_PATH || 'pg_dump',
    bucket: process.env.R2_BUCKET_NAME!,
    endpoint:
      process.env.R2_ENDPOINT || `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  };
}

function parseDatabaseUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // Node's own error carries the full input, password included.
    throw new Error('DATABASE_URL is not a valid URL');
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!database) throw new Error('DATABASE_URL has no database name');

  return {
    database,
    pgEnv: {
      PGHOST: url.hostname,
      PGPORT: url.port || '5432',
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: database,
      PGSSLMODE: url.searchParams.get('sslmode') ?? 'prefer', // libpq's own default
    },
  };
}

/** Streams the dump to `key`. Rejects, leaving no object behind, if either side fails. */
async function dumpToR2(s3: S3Client, config: Config, key: string): Promise<void> {
  const child = spawn(
    config.pgDumpPath,
    // No owners or grants, so the dump restores into a database with different roles.
    ['--format=plain', '--no-owner', '--no-privileges', '--no-password'],
    {
      // Only what pg_dump needs, rather than every secret this process holds.
      // SystemRoot is required by Windows sockets and absent elsewhere.
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...config.pgEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const gzip = createGzip();

  // Once the upload stops reading, pg_dump would block on a full pipe forever, so kill it.
  // A no-op, leaving child.killed false, when pg_dump has already exited.
  gzip.on('error', () => child.kill());

  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
  });

  // end: false is essential. A dying pg_dump closes stdout before its exit code is known, and
  // ending gzip at that point would let the upload complete with a truncated dump.
  child.stdout.pipe(gzip, { end: false });

  const dump = new Promise<void>((resolve, reject) => {
    const fail = (err: Error) => {
      reject(err);
      gzip.destroy(err);
    };
    child.on('error', (err) => fail(new Error(`Could not run pg_dump: ${err.message}`)));
    child.on('close', (code, signal) => {
      if (code === 0) {
        gzip.end();
        resolve();
      } else {
        fail(new Error(`pg_dump failed (${signal ?? `exit code ${code}`}): ${stderr.trim()}`));
      }
    });
  });

  const upload = new Upload({
    client: s3,
    params: {
      Bucket: config.bucket,
      Key: key,
      Body: gzip,
      ContentType: 'application/gzip',
    },
  })
    .done()
    .catch((err: Error) => {
      child.kill();
      throw err;
    });

  const [dumpResult, uploadResult] = await Promise.allSettled([dump, upload]);
  // The dump's error comes first, unless we killed it because the upload had already failed.
  if (dumpResult.status === 'rejected' && !child.killed) throw dumpResult.reason;
  if (uploadResult.status === 'rejected') throw uploadResult.reason;
  if (dumpResult.status === 'rejected') throw dumpResult.reason;
}

async function verifyObject(s3: S3Client, bucket: string, key: string): Promise<number> {
  const { ContentLength: bytes = 0 } = await s3.send(
    new HeadObjectCommand({ Bucket: bucket, Key: key }),
  );
  if (bytes < MIN_BACKUP_BYTES) {
    throw new Error(`Backup ${key} is only ${bytes} bytes`);
  }
  return bytes;
}

/**
 * Copies the daily backup into the monthly tier if this month has none yet. "First success of
 * the month" rather than "the 1st", so an outage on the 1st does not cost the month its copy.
 */
async function promoteToMonthly(
  s3: S3Client,
  bucket: string,
  dailyKey: string,
  monthPrefix: string,
): Promise<void> {
  const existing = await s3.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: monthPrefix, MaxKeys: 1 }),
  );
  if (existing.Contents?.length) return;

  const monthlyKey = monthPrefix + dailyKey.split('/').pop();
  await s3.send(
    new CopyObjectCommand({
      Bucket: bucket,
      Key: monthlyKey,
      CopySource: [bucket, ...dailyKey.split('/')].map(encodeURIComponent).join('/'),
    }),
  );
  logger.info({ key: monthlyKey }, 'Monthly backup created');
}

/** Best effort: never throws, so it cannot mask the failure being reported. */
async function notifySlack(text: string): Promise<void> {
  const webhookUrl = process.env.SLACK_WEBHOOK_URL;
  if (!webhookUrl) return;
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) logger.warn({ status: res.status }, 'Backup Slack alert was rejected');
  } catch (err) {
    // Name only: fetch's message can include the webhook URL, which is itself a secret.
    logger.warn({ error: (err as Error).name }, 'Backup Slack alert could not be sent');
  }
}

/** Runs one backup. Logs and alerts on failure, then rethrows. */
export async function runBackup(): Promise<void> {
  const startedAt = Date.now();
  let s3: S3Client | undefined;
  let database = 'unknown database';
  try {
    const config = loadConfig();
    database = config.database;
    s3 = new S3Client({
      region: 'auto',
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      // Recent SDK versions attach integrity headers by default that R2 rejects.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });

    // 2026-12-16T06:30:00.000Z → 20261216T063000Z
    const iso = new Date(startedAt).toISOString();
    const stamp = iso.replace(/[-:]|\.\d{3}/g, '');
    const [year, month, day] = iso.slice(0, 10).split('-');
    const root = `backups/${database}`;
    const dailyKey = `${root}/daily/${year}/${month}/${day}/${database}-${stamp}-${randomUUID()}.sql.gz`;

    logger.info({ key: dailyKey }, 'Backup started');
    await dumpToR2(s3, config, dailyKey);
    const bytes = await verifyObject(s3, config.bucket, dailyKey);
    logger.info({ key: dailyKey, bytes, durationMs: Date.now() - startedAt }, 'Backup uploaded');

    await promoteToMonthly(s3, config.bucket, dailyKey, `${root}/monthly/${year}-${month}/`);
  } catch (err) {
    const { name, message, stack } = err as Error;
    logger.error({ database, error: name, stack }, `Backup failed: ${message}`);
    await notifySlack(`Postgres backup of ${database} failed: ${message}`);
    throw err;
  } finally {
    s3?.destroy();
  }
}

/** Schedules the daily backup. Never throws: a backup misconfiguration must not stop the API. */
export function startBackupSchedule(): void {
  if (process.env.BACKUP_ENABLED !== 'true') {
    logger.info('Backup schedule is OFF (BACKUP_ENABLED is not "true")');
    return;
  }
  try {
    const job = new Cron(
      process.env.BACKUP_SCHEDULE || '0 12 * * *',
      { timezone: process.env.BACKUP_TIMEZONE || 'Asia/Kolkata', protect: true },
      // Already logged and alerted; a rejection here would take the server down.
      () => runBackup().catch(() => {}),
    );
    logger.info({ nextRun: job.nextRun()?.toISOString() }, 'Backup schedule is ON');
  } catch (err) {
    logger.error(`Backup schedule could not start: ${(err as Error).message}`);
    return;
  }
  try {
    loadConfig();
  } catch (err) {
    // Surface it at deploy time instead of at the first scheduled run.
    logger.error(`Backups will fail until this is fixed: ${(err as Error).message}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBackup().catch(() => {
    process.exitCode = 1;
  });
}
