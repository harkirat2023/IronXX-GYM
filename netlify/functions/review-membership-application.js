'use strict';

const crypto = require('node:crypto');
const { createOwnerHandler } = require('../lib/owner-handler');
const { createMembershipService, nextMemberIdFromMembers } = require('../lib/membership-service');
const { cleanSingleLine } = require('../lib/lead-validation');

function createHandler(options = {}) {
  const { env, ...handlerOptions } = options;
  return createOwnerHandler({
    scope: 'review-membership-application',
    ...handlerOptions,
    action: async ({ db, body, now }) => {
      const id = cleanSingleLine(body.applicationDocId, 128);
      const decision = ['approve', 'reject', 'verify-payment', 'reject-payment'].includes(body.decision) ? body.decision : '';
      if (!id || !decision) {
        const e = new Error('Choose an application and a valid decision.');
        e.statusCode = 400; e.code = 'INVALID_INPUT'; throw e;
      }
      const ref = db.collection('membershipApplications').doc(id);
      const snap = await ref.get();
      if (!snap.exists) {
        const e = new Error('Application not found.');
        e.statusCode = 404; e.code = 'APPLICATION_NOT_FOUND'; throw e;
      }
      const application = snap.data() || {};
      if (decision === 'verify-payment' || decision === 'reject-payment') {
        if (application.paymentReport?.status !== 'Verification Pending') {
          const e = new Error('This payment is not awaiting verification.');
          e.statusCode = 409; e.code = 'PAYMENT_NOT_PENDING'; throw e;
        }
        const utr = cleanSingleLine(application.paymentReport?.utr, 80);
        if (decision === 'verify-payment' && !utr) {
          const e = new Error('A UTR is required to verify a UPI payment.');
          e.statusCode = 400; e.code = 'UTR_REQUIRED'; throw e;
        }
        const key = crypto.createHash('sha256').update(utr.toLowerCase()).digest('hex');
        const indexRef = db.collection('verifiedUtrIndex').doc(key);
        if (decision === 'verify-payment') {
          await db.runTransaction(async (tx) => {
            const [fresh, existing] = await Promise.all([tx.get(ref), tx.get(indexRef)]);
            if (!fresh.exists || fresh.data()?.paymentReport?.status !== 'Verification Pending') {
              const e = new Error('Payment state changed; refresh and retry.');
              e.statusCode = 409; e.code = 'PAYMENT_STATE_CHANGED'; throw e;
            }
            if (existing.exists) {
              const e = new Error('This UTR has already been used.');
              e.statusCode = 409; e.code = 'DUPLICATE_UTR'; throw e;
            }
            tx.set(indexRef, { applicationDocId: id, createdAt: new Date(now()).toISOString() });
            tx.update(ref, {
              paymentReport: { ...fresh.data().paymentReport, status: 'Verified', verifiedAt: new Date(now()).toISOString() },
              updatedAt: new Date(now()).toISOString(),
            });
          });
          return { ok: true, paymentStatus: 'Verified' };
        }
        await ref.update({
          paymentReport: { ...application.paymentReport, status: 'Rejected', rejectedAt: new Date(now()).toISOString() },
          updatedAt: new Date(now()).toISOString(),
        });
        return { ok: true, paymentStatus: 'Rejected' };
      }
      if (application.status !== 'Pending') {
        const e = new Error('This application has already been reviewed.');
        e.statusCode = 409; e.code = 'APPLICATION_ALREADY_REVIEWED'; throw e;
      }
      if (decision === 'reject') {
        if (application.paymentReport?.status === 'Verified') {
          const e = new Error('Resolve the verified payment before rejecting this application.');
          e.statusCode = 409; e.code = 'VERIFIED_PAYMENT_REQUIRES_RESOLUTION'; throw e;
        }
        await ref.update({
          status: 'Rejected',
          rejectionReason: cleanSingleLine(body.reason, 300),
          reviewedAt: new Date(now()).toISOString(),
          updatedAt: new Date(now()).toISOString(),
        });
        return { ok: true, status: 'Rejected' };
      }
      const membersPre = await db.collection('members').get();
      const suggestedMemberId = application.pendingMemberId || nextMemberIdFromMembers(membersPre.docs);
      const claim = await db.runTransaction(async (tx) => {
        const current = await tx.get(ref);
        if (!current.exists || current.data()?.status !== 'Pending') return null;
        const assignedMemberId = current.data()?.pendingMemberId || suggestedMemberId;
        tx.update(ref, {
          status: 'Approving',
          pendingMemberId: assignedMemberId,
          approvalStartedAt: new Date(now()).toISOString(),
          updatedAt: new Date(now()).toISOString(),
        });
        return { ...current.data(), pendingMemberId: assignedMemberId };
      });
      if (!claim) {
        const e = new Error('This application is already being reviewed or has been reviewed.');
        e.statusCode = 409; e.code = 'APPLICATION_ALREADY_REVIEWED'; throw e;
      }
      try {
        const memberId = claim.pendingMemberId;
        const verified = claim.paymentReport?.status === 'Verified' ? Number(claim.paymentReport.claimedAmount) || 0 : 0;
        const result = await createMembershipService({ db, now, ...(env ? { env } : {}) }).createMember({
          memberId,
          name: claim.name,
          phone: claim.phone,
          whatsapp: claim.whatsapp || claim.phone,
          whatsappConsent: claim.whatsappConsent === true,
          whatsappMarketingConsent: claim.whatsappMarketingConsent === true,
          whatsappConsentSource: claim.whatsappConsent === true ? 'public_membership_application' : null,
          whatsappConsentAt: claim.whatsappConsentAt || null,
          whatsappMarketingConsentSource: claim.whatsappMarketingConsent === true ? 'public_membership_application' : null,
          whatsappMarketingConsentAt: claim.whatsappMarketingConsentAt || null,
          gender: claim.gender || '',
          emergency: claim.emergencyContact || '',
          address: claim.address || '',
          email: claim.email || '',
          joiningDate: claim.joiningDate,
          planId: claim.planId,
          startDate: claim.joiningDate,
          totalFee: Number(claim.planPrice) || 0,
          amountPaid: verified,
          paymentMethod: 'UPI',
          paymentDate: claim.paymentReport?.paymentDate || claim.joiningDate,
          notes: `Approved from application ${claim.applicationId}`,
          idempotencyKey: `application-${id}`,
        });
        await ref.update({
          status: 'Approved',
          memberDocId: result.memberDocId,
          memberId: result.memberId,
          reviewedAt: new Date(now()).toISOString(),
          updatedAt: new Date(now()).toISOString(),
        });
        return { ok: true, status: 'Approved', memberDocId: result.memberDocId, memberId: result.memberId, receiptNo: result.receiptNo };
      } catch (err) {
        await ref.update({
          status: 'Pending',
          approvalErrorAt: new Date(now()).toISOString(),
          updatedAt: new Date(now()).toISOString(),
        }).catch(() => {});
        throw err;
      }
    },
  });
}
exports.createHandler = createHandler;
exports.handler = createHandler();
