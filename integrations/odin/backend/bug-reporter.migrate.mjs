import 'dotenv/config';
import { loadEnv } from '../src/config/env.js';
import { createMysqlPool } from '../src/lib/db/mysql.js';
import { ensureMysqlPlatformDelegationSchema } from '../src/modules/platform/platform.repository.js';
import { createMysqlMailRepository } from '../src/modules/mail/mail.repository.js';

const env = loadEnv(process.env);
if (!env.databaseUrl) throw new Error('DATABASE_URL is required for the reporting companion migration.');
const pool = createMysqlPool(env.databaseUrl);
try {
  await ensureMysqlPlatformDelegationSchema(pool);
  await createMysqlMailRepository({pool}).getReportingMail({targetId:'bugreporter:migration-probe'});
  console.log('Reporting session and mail registry schema are ready. No mail was queued.');
} finally { await pool.end(); }
