'use strict';
const { createOwnerHandler } = require('../lib/owner-handler');
const { createCommunicationsService } = require('../lib/communications-service');

function createHandler(options = {}) {
  const { env, fetchImpl, ...handlerOptions } = options;
  return createOwnerHandler({
    scope: 'communication-admin',
    ...handlerOptions,
    action: ({ db, body, now }) => createCommunicationsService({
      db,
      now,
      ...(env ? { env } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    }).admin(body),
  });
}
exports.createHandler = createHandler;
exports.handler = createHandler();
