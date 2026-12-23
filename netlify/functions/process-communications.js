'use strict';
const { createCommunicationsService } = require('../lib/communications-service');
const { getDb } = require('../lib/firebase-admin');

async function runScheduled({ db = getDb(), now = () => Date.now(), env = process.env, fetchImpl = globalThis.fetch, limit = 2 } = {}) {
  return createCommunicationsService({ db, now, env, fetchImpl }).processDue({ limit });
}

async function handler(event = {}) {
  try {
    const result = await runScheduled({ limit: 2 });
    console.info(`communications scheduler discovered=${result.discovered} processed=${result.processed}`);
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true, discovered: result.discovered, processed: result.processed }),
    };
  } catch (err) {
    console.error(`communications scheduler failed code=${String(err?.code || 'ERROR').slice(0, 60)}`);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false }),
    };
  }
}

// Polls every 15 minutes in UTC to handle retries and missed executions reliably;
// reminder discovery enforces the configured Asia/Kolkata send time (default 10:00 AM IST).
exports.config = { schedule: '*/15 * * * *' };
exports.handler = handler;
exports._internal = { runScheduled };
