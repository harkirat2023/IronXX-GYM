'use strict';
const { createOwnerHandler } = require('../lib/owner-handler');
const { createMembershipService } = require('../lib/membership-service');
function createHandler(options = {}) {
  return createOwnerHandler({ scope: 'update-member-id', ...options, action: ({ db, body, now }) => createMembershipService({ db, now }).updateMemberId(body) });
}
exports.createHandler = createHandler;
exports.handler = createHandler();
