'use strict';
const { createCommunicationsService } = require('../lib/communications-service');
const { getDb } = require('../lib/firebase-admin');

async function handler(event = {}) {
  try {
    const result = await createCommunicationsService({ db: getDb() }).processDue({ limit: 2 });
    console.info(`communications scheduler processed=${result.processed}`);
    return { statusCode: 200, body: JSON.stringify({ ok: true, processed: result.processed }) };
  } catch (err) {
    console.error(`communications scheduler failed code=${String(err?.code || 'ERROR').slice(0, 60)}`);
    return { statusCode: 500, body: JSON.stringify({ ok: false }) };
  }
}
exports.config = { schedule: '*/15 * * * *' }; // Poll each 15 minutes; message timestamps enforce configured IST send time.
exports.handler = handler;
