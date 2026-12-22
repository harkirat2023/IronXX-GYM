/**
 * Local-only browser harness for IRONX dashboard verification.
 *
 * Serves the real dashboard HTML/CSS/JS with an injected Firebase compat shim
 * backed by the in-memory fake Firestore used by tests, and routes /api/* to
 * the real Netlify Function handlers with an injected owner session. No live
 * Firebase project, credentials, network messaging or deploy is touched.
 *
 * Usage: node scripts/browser-harness-server.mjs [port]
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createFakeFirestore } from '../tests/helpers/fake-firestore.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { CONFIRMED_PLANS } = require('./seed-membership-plans.js');
const { todayInIst, addDaysIso, calculateExpiryDate, computePaymentStatus, roundMoney } = require('../netlify/lib/membership.js');
const { buildFinancialLedger } = require('../netlify/lib/finance.js');

const PORT = Number(process.argv[2] || process.env.HARNESS_PORT || 4173);
const OWNER_CLAIM = { owner: true, uid: 'owner-harness', user_id: 'owner-harness', email: 'owner@ironx.local' };

function buildSeed() {
  const today = todayInIst(new Date());
  const nowIso = new Date().toISOString();
  const plans = {};
  for (const plan of CONFIRMED_PLANS) {
    plans[plan.id] = {
      name: plan.name,
      days: plan.days,
      price: plan.price,
      durationLabel: plan.name,
      benefits: [],
      order: plan.order,
      active: true,
      popular: false,
      promotionEnabled: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }
  const seed = {
    plans,
    members: {},
    membershipPeriods: {},
    payments: {},
    membershipAdjustments: {},
    leads: {},
    attendance: {},
    expenses: {},
    membershipApplications: {},
    staff: {},
    salaryPayments: {},
    gymInfo: { main: { gymName: 'IRONX FITNESS CLUB', phone: '9876543210', whatsapp: '9876543210', address: 'Batala, Punjab' } },
    siteContent: { main: {} },
  };

  function planById(planId) {
    const plan = CONFIRMED_PLANS.find((p) => p.id === planId);
    if (!plan) throw new Error(`Unknown plan ${planId}`);
    return plan;
  }

  function addPayment({ memberDocId, memberId, memberName, plan, periodId, amount, method = 'Cash', date, receiptNo, paymentType = 'New Membership', notes = '', startDate, expiryDate, suffix = '1' }) {
    const payId = `pay_${memberDocId}_${suffix}`;
    seed.payments[payId] = {
      memberDocId,
      memberId,
      memberName,
      amount,
      method,
      date,
      notes: notes || `${paymentType} – ${plan.name}`,
      receiptNo: receiptNo || `R-HARNESS-${payId.toUpperCase()}`,
      shiftNo: '',
      periodId,
      planId: plan.id,
      planName: plan.name,
      startDate,
      expiryDate,
      paymentType,
      createdAt: `${date}T09:00:00.000Z`,
    };
    return payId;
  }

  function addMemberWithPeriod({ docId, memberId, name, phone, planId, startOffset, payments = [], inactive = false, notes = '' }) {
    const plan = planById(planId);
    const startDate = addDaysIso(today, startOffset);
    const expiryDate = calculateExpiryDate(startDate, plan.days);
    const periodId = `period_${docId}`;
    const paymentIds = [];
    let paid = 0;
    payments.forEach((pay, index) => {
      const amount = Number(pay.amount) || 0;
      paid = roundMoney(paid + amount);
      const payDate = addDaysIso(today, pay.offset != null ? pay.offset : startOffset);
      paymentIds.push(addPayment({
        memberDocId: docId,
        memberId,
        memberName: name,
        plan,
        periodId,
        amount,
        method: pay.method,
        date: payDate,
        receiptNo: pay.receiptNo,
        paymentType: pay.type || 'New Membership',
        notes: pay.notes || '',
        startDate,
        expiryDate,
        suffix: String(index + 1),
      }));
    });
    seed.membershipPeriods[periodId] = {
      memberDocId: docId,
      memberId,
      planId: plan.id,
      planName: plan.name,
      duration: plan.days,
      durationLabel: plan.name,
      startDate,
      expiryDate,
      amount: plan.price,
      amountPaid: Math.min(plan.price, paid),
      paymentStatus: computePaymentStatus(plan.price, paid),
      membershipStatus: 'Active',
      paymentIds,
      renewedFromPeriodId: null,
      lifecycleStatus: startDate > today ? 'Scheduled' : 'Current',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const member = {
      memberId,
      name,
      fatherName: '',
      phone,
      whatsapp: phone,
      whatsappNormalized: `91${phone}`,
      whatsappConsent: false,
      whatsappMarketingConsent: false,
      emergency: '',
      gender: 'Male',
      dob: '',
      joiningDate: startDate,
      address: '',
      plan: plan.name,
      planId: plan.id,
      startDate,
      expiryDate,
      totalFee: plan.price,
      amountPaid: Math.min(plan.price, paid),
      pendingBalance: roundMoney(Math.max(0, plan.price - paid)),
      notes,
      currentPeriodId: periodId,
      membershipStatus: 'Active',
      status: 'Active',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    if (inactive) Object.assign(member, { inactive: true, active: false, archivedAt: nowIso, membershipStatus: 'Inactive', status: 'Inactive' });
    seed.members[docId] = member;
    return { periodId, startDate, expiryDate };
  }

  // 1. Legacy ₹1,499 record with no membership period history: preserved as-is.
  const legacyStart = addDaysIso(today, -60);
  const legacyExpiry = calculateExpiryDate(legacyStart, 30);
  seed.members.legacy1 = {
    memberId: 'M0001',
    name: 'Legacy Member',
    fatherName: '',
    phone: '9876500001',
    whatsapp: '9876500001',
    whatsappConsent: false,
    whatsappMarketingConsent: false,
    emergency: '',
    gender: 'Male',
    dob: '',
    joiningDate: legacyStart,
    address: '',
    plan: '1 Month',
    startDate: legacyStart,
    expiryDate: legacyExpiry,
    totalFee: 1499,
    amountPaid: 1499,
    pendingBalance: 0,
    notes: 'Preserved legacy ₹1,499 record (no period history)',
    membershipStatus: 'Expired',
    status: 'Expired',
    createdAt: `${legacyStart}T09:00:00.000Z`,
    updatedAt: `${legacyStart}T09:00:00.000Z`,
  };
  seed.payments.legacyPay1 = {
    memberDocId: 'legacy1',
    memberId: 'M0001',
    memberName: 'Legacy Member',
    amount: 1499,
    method: 'Cash',
    date: legacyStart,
    notes: 'Legacy membership payment – 1 Month',
    receiptNo: 'R-LEGACY-1499',
    periodId: null,
    planName: '1 Month',
    startDate: legacyStart,
    expiryDate: legacyExpiry,
    paymentType: 'New Membership',
    createdAt: `${legacyStart}T09:00:00.000Z`,
  };

  // 2. Active members covering paid, partial and pending states.
  addMemberWithPeriod({
    docId: 'activeFull', memberId: 'M0101', name: 'Aarav Sharma', phone: '9876550101',
    planId: 'plan-1-month', startOffset: -5, payments: [{ amount: 1500, method: 'Cash', offset: -5 }],
  });
  addMemberWithPeriod({
    docId: 'activePartial', memberId: 'M0102', name: 'Priya Verma', phone: '9876550102',
    planId: 'plan-3-months', startOffset: -10, payments: [{ amount: 1500, method: 'UPI', offset: -10 }],
  });
  addMemberWithPeriod({
    docId: 'pendingZero', memberId: 'M0103', name: 'Rohan Mehta', phone: '9876550103',
    planId: 'plan-1-month', startOffset: 0, payments: [],
  });
  addMemberWithPeriod({
    docId: 'discountCase', memberId: 'M0111', name: 'Dev Patel', phone: '9876550111',
    planId: 'plan-3-months', startOffset: -1, payments: [{ amount: 1000, method: 'UPI', offset: -1 }],
  });

  // 3. Lifecycle status examples: Expiring Soon, Expired, Upcoming, Inactive.
  addMemberWithPeriod({
    docId: 'expiringSoon', memberId: 'M0104', name: 'Sneha Kapoor', phone: '9876550104',
    planId: 'plan-1-month', startOffset: -28, payments: [{ amount: 1500, method: 'Cash', offset: -28 }],
  });
  addMemberWithPeriod({
    docId: 'expiredMember', memberId: 'M0105', name: 'Vikram Singh', phone: '9876550105',
    planId: 'plan-1-month', startOffset: -40, payments: [{ amount: 750, method: 'Cash', offset: -40 }],
  });
  addMemberWithPeriod({
    docId: 'inactiveMember', memberId: 'M0107', name: 'Karan Malhotra', phone: '9876550107',
    planId: 'plan-1-month', startOffset: -10, payments: [{ amount: 1500, method: 'Cash', offset: -10 }],
    inactive: true,
  });

  // 4. Upcoming member: expired period + scheduled future period.
  const upcomingOldStart = addDaysIso(today, -50);
  const upcomingOldExpiry = calculateExpiryDate(upcomingOldStart, 30);
  const upcomingPlan = planById('plan-1-month');
  seed.membershipPeriods.period_upcoming_old = {
    memberDocId: 'upcomingMember', memberId: 'M0106',
    planId: upcomingPlan.id, planName: upcomingPlan.name, duration: upcomingPlan.days, durationLabel: upcomingPlan.name,
    startDate: upcomingOldStart, expiryDate: upcomingOldExpiry,
    amount: 1500, amountPaid: 1500, paymentStatus: 'Paid', membershipStatus: 'Expired',
    paymentIds: ['pay_upcoming_old_1'], renewedFromPeriodId: null, lifecycleStatus: 'Current', createdAt: nowIso, updatedAt: nowIso,
  };
  seed.payments.pay_upcoming_old_1 = {
    memberDocId: 'upcomingMember', memberId: 'M0106', memberName: 'Neha Gupta',
    amount: 1500, method: 'Cash', date: upcomingOldStart, notes: 'New Membership – 1 Month',
    receiptNo: 'R-HARNESS-UPCOMING-OLD', shiftNo: '', periodId: 'period_upcoming_old',
    planId: upcomingPlan.id, planName: upcomingPlan.name, startDate: upcomingOldStart, expiryDate: upcomingOldExpiry,
    paymentType: 'New Membership', createdAt: `${upcomingOldStart}T09:00:00.000Z`,
  };
  const upcomingNewStart = addDaysIso(today, 5);
  const upcomingNewExpiry = calculateExpiryDate(upcomingNewStart, 30);
  seed.membershipPeriods.period_upcoming_new = {
    memberDocId: 'upcomingMember', memberId: 'M0106',
    planId: upcomingPlan.id, planName: upcomingPlan.name, duration: upcomingPlan.days, durationLabel: upcomingPlan.name,
    startDate: upcomingNewStart, expiryDate: upcomingNewExpiry,
    amount: 1500, amountPaid: 0, paymentStatus: 'Pending', membershipStatus: 'Upcoming',
    paymentIds: [], renewedFromPeriodId: 'period_upcoming_old', lifecycleStatus: 'Scheduled', createdAt: nowIso, updatedAt: nowIso,
  };
  seed.members.upcomingMember = {
    memberId: 'M0106', name: 'Neha Gupta', fatherName: '', phone: '9876550106', whatsapp: '9876550106',
    whatsappConsent: false, whatsappMarketingConsent: false, emergency: '', gender: 'Female', dob: '',
    joiningDate: upcomingOldStart, address: '', plan: upcomingPlan.name, planId: upcomingPlan.id,
    startDate: upcomingNewStart, expiryDate: upcomingNewExpiry, totalFee: 3000, amountPaid: 1500, pendingBalance: 1500,
    notes: 'Scheduled renewal example', currentPeriodId: 'period_upcoming_new', membershipStatus: 'Upcoming', status: 'Upcoming',
    createdAt: nowIso, updatedAt: nowIso,
  };

  // 5. Renewal test subject: active, fully paid, ready for renewal.
  addMemberWithPeriod({
    docId: 'renewReady', memberId: 'M0108', name: 'Isha Nair', phone: '9876550108',
    planId: 'plan-1-month', startOffset: -2, payments: [{ amount: 1500, method: 'Cash', offset: -2 }],
  });

  // 6. Consolidated multi-payment receipt example.
  addMemberWithPeriod({
    docId: 'multiPay', memberId: 'M0110', name: 'Arjun Rao', phone: '9876550110',
    planId: 'plan-6-months', startOffset: -10,
    payments: [
      { amount: 3000, method: 'Cash', offset: -10, type: 'New Membership' },
      { amount: 4500, method: 'UPI', offset: -2, type: 'Balance Payment', notes: 'Second installment' },
    ],
  });

  // 7. Full-waiver example: unpaid 3 Months period, used for waiver statement.
  addMemberWithPeriod({
    docId: 'waiverCase', memberId: 'M0109', name: 'Meera Joshi', phone: '9876550109',
    planId: 'plan-3-months', startOffset: -3, payments: [],
  });

  // 8. One pending public application so Applications/dashboard counts render.
  seed.membershipApplications.app1 = {
    applicationId: 'IA-HARNESS-001',
    name: 'Simran Kaur',
    phone: '9876550200',
    whatsapp: '9876550200',
    email: 'simran@example.test',
    planId: 'plan-1-month',
    planName: '1 Month',
    planPrice: 1500,
    joiningDate: today,
    notes: 'Harness application example',
    status: 'Pending',
    paymentReport: { status: 'Verification Pending', claimedAmount: 1500, utr: 'HARNESSUTR001' },
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  // Align stored member summary/status fields with the canonical ledger.
  const list = (collection) => Object.entries(seed[collection]).map(([id, data]) => ({ id, ...data }));
  const ledger = buildFinancialLedger({
    members: list('members'),
    periods: list('membershipPeriods'),
    payments: list('payments'),
    adjustments: list('membershipAdjustments'),
    today,
  });
  for (const enriched of ledger.members) {
    const current = seed.members[enriched.id];
    if (!current) continue;
    current.totalFee = enriched.finance.totalFee;
    current.amountPaid = enriched.finance.amountPaid;
    current.pendingBalance = enriched.finance.pendingBalance;
    current.membershipStatus = enriched.finance.membershipStatus;
    current.status = enriched.finance.membershipStatus;
    if (enriched.finance.currentPeriod) current.currentPeriodId = enriched.finance.currentPeriod.id;
  }
  return { seed, today };
}

let db = createFakeFirestore({ seed: buildSeed().seed, idPrefix: 'harness' });
const handlers = new Map();

function getFunctionHandler(name) {
  if (!handlers.has(name)) {
    const mod = require(`../netlify/functions/${name}.js`);
    handlers.set(name, mod.createHandler({
      getDb: () => db,
      getAuth: () => ({}),
      verifyIdToken: async () => ({ ...OWNER_CLAIM }),
    }));
  }
  return handlers.get(name);
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function compareValues(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a == null ? '' : a).localeCompare(String(b == null ? '' : b));
}

function runQuery(query) {
  const store = db.dump();
  let entries = Object.entries(store[query.collection] || {}).map(([id, data]) => ({ id, data }));
  for (const [field, op, value] of query.filters || []) {
    if (op !== '==') continue;
    entries = entries.filter((entry) => entry.data && entry.data[field] === value);
  }
  const orders = Array.isArray(query.orderBy) ? query.orderBy : [];
  if (orders.length) {
    entries.sort((a, b) => {
      for (const order of orders) {
        const diff = compareValues(a.data?.[order.field], b.data?.[order.field]) * (order.direction === 'desc' ? -1 : 1);
        if (diff !== 0) return diff;
      }
      return String(a.id).localeCompare(String(b.id));
    });
  }
  const boundField = orders[0]?.field;
  if (query.startAt != null || query.endAt != null) {
    entries = entries.filter((entry) => {
      const value = boundField ? entry.data?.[boundField] : entry.id;
      const text = String(value == null ? '' : value);
      if (query.startAt != null && text < String(query.startAt)) return false;
      if (query.endAt != null && text > String(query.endAt)) return false;
      return true;
    });
  }
  if (query.limit != null) entries = entries.slice(0, Math.max(0, Number(query.limit) || 0));
  return entries.map((entry) => ({ id: entry.id, data: entry.data }));
}

async function handleFirestore(req, res) {
  const raw = await readBody(req);
  let payload;
  try { payload = JSON.parse(raw.toString('utf8') || '{}'); } catch (_) { return json(res, 400, { error: 'Invalid JSON.' }); }
  try {
    switch (payload.op) {
      case 'query':
        return json(res, 200, { docs: runQuery(payload.query || {}) });
      case 'get': {
        const snap = await db.collection(payload.collection).doc(payload.id).get();
        return json(res, 200, { exists: snap.exists, id: payload.id, data: snap.exists ? snap.data() : null });
      }
      case 'set':
      case 'update':
      case 'delete':
      case 'add': {
        const collection = db.collection(payload.collection);
        if (payload.op === 'add') {
          const ref = await collection.add(payload.data || {});
          return json(res, 200, { id: ref.id });
        }
        const ref = collection.doc(payload.id);
        if (payload.op === 'set') await ref.set(payload.data || {}, { merge: Boolean(payload.merge) });
        else if (payload.op === 'update') await ref.update(payload.data || {});
        else await ref.delete();
        return json(res, 200, { ok: true });
      }
      default:
        return json(res, 400, { error: 'Unknown Firestore op.' });
    }
  } catch (err) {
    return json(res, 500, { error: err && err.message ? err.message : 'Firestore harness error.' });
  }
}

function mimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
  }[ext] || 'application/octet-stream';
}

function serveDashboardHtml(res) {
  let html = fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8');
  html = html
    .replace(/<script src="https:\/\/www\.gstatic\.com\/firebasejs\/10\.12\.0\/firebase-app-compat\.js"><\/script>\s*<script src="https:\/\/www\.gstatic\.com\/firebasejs\/10\.12\.0\/firebase-auth-compat\.js"><\/script>\s*<script src="https:\/\/www\.gstatic\.com\/firebasejs\/10\.12\.0\/firebase-firestore-compat\.js"><\/script>/, '<script src="/__harness/firebase-shim.js"></script>')
    .replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/jspdf@2\.5\.2\/dist\/jspdf\.umd\.min\.js" defer><\/script>/, '<script src="/__harness/jspdf.js" defer></script>');
  const body = Buffer.from(html, 'utf8');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
  res.end(body);
}

async function serveJsPdf(res) {
  const cache = path.join(os.tmpdir(), 'opencode', 'jspdf.umd.min.js');
  try {
    if (!fs.existsSync(cache) || fs.statSync(cache).size < 1000) {
      const response = await fetch('https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.writeFileSync(cache, buffer);
    }
    const data = fs.readFileSync(cache);
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': data.length });
    res.end(data);
  } catch (err) {
    const msg = `window.jspdf = { jsPDF: function(){ throw new Error('jsPDF unavailable in harness: ${String(err && err.message ? err.message : err).replace(/'/g, '')}'); } };`;
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
    res.end(msg);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || `localhost:${PORT}`}`);
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === '/__harness/firestore' && req.method === 'POST') return await handleFirestore(req, res);
    if (pathname === '/__harness/state' && req.method === 'GET') return json(res, 200, db.dump());
    if (pathname === '/__harness/reset' && req.method === 'POST') {
      db = createFakeFirestore({ seed: buildSeed().seed, idPrefix: 'harness' });
      return json(res, 200, { ok: true });
    }
    if (pathname === '/__harness/firebase-shim.js') {
      const data = fs.readFileSync(path.join(ROOT, 'scripts', 'browser-harness-shim.js'));
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': data.length });
      return res.end(data);
    }
    if (pathname === '/__harness/jspdf.js') return await serveJsPdf(res);

    if (pathname.startsWith('/api/')) {
      const name = pathname.slice('/api/'.length).replace(/[^A-Za-z0-9_-]/g, '');
      let handler;
      try {
        handler = getFunctionHandler(name);
      } catch (_) {
        return json(res, 404, { error: 'Function not found.' });
      }
      const rawBody = req.method === 'POST' ? await readBody(req) : '';
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) headers[key] = Array.isArray(value) ? value.join(', ') : String(value || '');
      const event = {
        httpMethod: req.method,
        headers,
        body: rawBody.toString('utf8'),
        isBase64Encoded: false,
        path: pathname,
        queryStringParameters: Object.fromEntries(url.searchParams.entries()),
      };
      const result = await handler(event);
      const responseHeaders = { ...(result.headers || {}) };
      const body = result.body == null ? '' : String(result.body);
      responseHeaders['Content-Length'] = Buffer.byteLength(body);
      res.writeHead(Number(result.statusCode) || 200, responseHeaders);
      return res.end(body);
    }

    if (pathname === '/' || pathname === '/dashboard' || pathname === '/dashboard.html' || pathname === '/dashboard/') return serveDashboardHtml(res);

    // Serve repository static files with traversal protection.
    const relative = pathname.replace(/^\/+/, '');
    const filePath = path.resolve(ROOT, relative);
    if (!filePath.startsWith(ROOT + path.sep) && filePath !== ROOT) {
      res.writeHead(403); return res.end('Forbidden');
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found');
    }
    const data = fs.readFileSync(filePath);
    res.writeHead(200, { 'Content-Type': mimeType(filePath), 'Cache-Control': 'no-store', 'Content-Length': data.length });
    return res.end(data);
  } catch (err) {
    console.error('Harness error:', err && err.message ? err.message : err);
    if (!res.headersSent) json(res, 500, { error: 'Harness error.' });
    else res.end();
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`IRONX browser harness listening on http://127.0.0.1:${PORT}/dashboard`);
  });
}

export { server, PORT };
