'use strict';

const { createOwnerHandler } = require('../lib/owner-handler');
const { createMembershipService } = require('../lib/membership-service');

function createHandler(options = {}) {
  return createOwnerHandler({
    scope: 'create-member',
    ...options,
    action: ({ db, body, now }) => createMembershipService({ db, now }).createMember(body),
  });
}

exports.createHandler = createHandler;
exports.handler = createHandler();
