'use strict';

const { createOwnerHandler } = require('../lib/owner-handler');
const { createMembershipService } = require('../lib/membership-service');

function createHandler(options = {}) {
  return createOwnerHandler({
    scope: 'renew-membership',
    ...options,
    action: ({ db, body, now }) => createMembershipService({ db, now }).renewMembership(body),
  });
}

exports.createHandler = createHandler;
exports.handler = createHandler();
