'use strict';
const { createOwnerHandler } = require('../lib/owner-handler');
const { createCommunicationsService } = require('../lib/communications-service');

function createHandler(options = {}) {
  return createOwnerHandler({ scope: 'communication-admin', ...options, action: ({ db, body, now }) => createCommunicationsService({ db, now }).admin(body) });
}
exports.createHandler = createHandler;
exports.handler = createHandler();
