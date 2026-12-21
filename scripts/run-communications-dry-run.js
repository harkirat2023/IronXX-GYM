'use strict';

// Safe local queue inspection. It never calls Meta and never changes a queued
// job status. Firebase Admin credentials must be configured through environment.
const { createCommunicationsService } = require('../netlify/lib/communications-service');
const { getDb } = require('../netlify/lib/firebase-admin');

async function main() {
  const result = await createCommunicationsService({ db: getDb() }).processDue({ dryRun: true, limit: 25 });
  console.log(JSON.stringify(result, null, 2));
}
main().catch((err) => {
  console.error(`Dry run failed (${String(err?.code || 'CONFIGURATION_ERROR')}). Check Firebase Admin environment configuration.`);
  process.exitCode = 1;
});
