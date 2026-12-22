'use strict';

const { createOwnerHandler } = require('../lib/owner-handler');
const { createMembershipService } = require('../lib/membership-service');

function createHandler(options = {}) {
  return createOwnerHandler({
    scope: 'record-adjustment',
    ...options,
    action: ({ db, body, claims, now }) => {
      const uid = claims && (claims.user_id || claims.uid || claims.sub);
      return createMembershipService({ db, now }).applyAdjustment({
        ...body,
        createdByUid: typeof uid === 'string' && uid ? uid : null,
      });
    },
  });
}

exports.createHandler = createHandler;
exports.handler = createHandler();
