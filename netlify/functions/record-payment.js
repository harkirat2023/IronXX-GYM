'use strict';

const { createOwnerHandler } = require('../lib/owner-handler');
const { createMembershipService } = require('../lib/membership-service');

function createHandler(options = {}) {
  return createOwnerHandler({
    scope: 'record-payment',
    ...options,
    action: ({ db, body, now }) => createMembershipService({ db, now }).recordPayment(body),
  });
}

exports.createHandler = createHandler;
exports.handler = createHandler();
