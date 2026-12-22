import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function parseRuleBlocks(source) {
  const blocks = new Map();
  const re = /match\s+\/([A-Za-z0-9_{}*=]+)(?:\/\{[A-Za-z]+\})?\s*\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(source))) {
    blocks.set(m[1], m[2]);
  }
  return blocks;
}

function allowsIn(block) {
  const out = [];
  const re = /allow\s+([a-z,\s]+)\s*:\s*if\s+([^;]+);/g;
  let m;
  while ((m = re.exec(block))) {
    out.push({
      actions: m[1].split(',').map((s) => s.trim()).filter(Boolean).sort(),
      condition: m[2].trim(),
    });
  }
  return out;
}

test('Firestore rules enforce the strict server-signed owner claim', () => {
  const rules = read('firestore.rules');
  assert.match(rules, /rules_version\s*=\s*'2';/);
  assert.match(rules, /service cloud\.firestore\s*\{/);
  assert.match(rules, /function isOwner\(\)\s*\{\s*return request\.auth != null\s*&& request\.auth\.token\.owner == true;\s*\}/);
  // The owner claim must be compared strictly to boolean true — never truthy
  // checks, string comparisons, email/uid allowlists or auth != null alone.
  const ownerFn = rules.match(/function isOwner\(\)\s*\{([\s\S]*?)\}/);
  assert.ok(ownerFn, 'isOwner() helper must exist');
  assert.equal(ownerFn[1].includes('request.auth.token.owner == true'), true);
  assert.equal(/token\.owner\s*!=/.test(rules), false);
  assert.equal(/token\.email/.test(rules), false);
  assert.equal(/token\.uid/.test(rules), false);
  // No collection may be opened with a bare `request.auth != null` condition.
  const withoutHelper = rules.replace(ownerFn[0], '');
  assert.equal(withoutHelper.includes('request.auth != null'), false);
});

test('Firestore rules cover every collection with the intended owner/deny policy and default deny', () => {
  const rules = read('firestore.rules');
  const blocks = parseRuleBlocks(rules);

  const ownerReadWrite = [
    'members', 'plans', 'attendance', 'expenses', 'staff', 'salaryPayments',
    'leads', 'gymInfo', 'siteContent', 'staffAttendance', 'staffTasks', 'reminders',
  ];
  for (const col of ownerReadWrite) {
    assert.ok(blocks.has(col), `missing rules for ${col}`);
    const allows = allowsIn(blocks.get(col));
    assert.deepEqual(allows, [{ actions: ['read', 'write'], condition: 'isOwner()' }], col);
  }

  for (const col of ['conversations', 'aiLogs', 'payments', 'membershipPeriods', 'membershipAdjustments']) {
    assert.ok(blocks.has(col), `missing rules for ${col}`);
    assert.deepEqual(allowsIn(blocks.get(col)), [
      { actions: ['read'], condition: 'isOwner()' },
      { actions: ['write'], condition: 'false' },
    ], col);
  }
  // Only trusted backend code (Admin SDK) may write payment, adjustment and membership history.
  assert.equal(/payments[\s\S]*allow\s+write\s*:\s*if\s+isOwner/.test(rules), false);
  assert.equal(/membershipPeriods[\s\S]*allow\s+write\s*:\s*if\s+isOwner/.test(rules), false);
  assert.equal(/membershipAdjustments[\s\S]*allow\s+write\s*:\s*if\s+isOwner/.test(rules), false);

  for (const col of ['memberIdIndex', 'membershipOperationKeys', 'leadRateLimits', 'leadDedupe']) {
    assert.ok(blocks.has(col), `missing rules for ${col}`);
    assert.deepEqual(allowsIn(blocks.get(col)), [
      { actions: ['read', 'write'], condition: 'false' },
    ], col);
  }

  // Every allow statement is scoped to a known collection and no block was added
  // without updating this test's explicit policy table.
  for (const col of ['messageLogs', 'communicationJobs', 'communicationUsage', 'communicationCampaigns', 'communicationTemplates', 'communicationWebhookEvents']) {
    assert.ok(blocks.has(col), `missing rules for ${col}`);
    assert.deepEqual(allowsIn(blocks.get(col)), [{ actions: ['read', 'write'], condition: 'false' }], col);
  }
  assert.deepEqual(allowsIn(blocks.get('communicationSettings')), [
    { actions: ['read'], condition: 'isOwner()' }, { actions: ['write'], condition: 'false' },
  ]);
  const known = new Set([
    ...ownerReadWrite, 'conversations', 'aiLogs', 'payments', 'membershipPeriods', 'membershipAdjustments',
    'memberIdIndex', 'membershipOperationKeys', 'leadRateLimits', 'leadDedupe', 'membershipApplications', 'applicationDedupe', 'verifiedUtrIndex', 'communicationSettings', 'messageLogs', 'communicationJobs', 'communicationUsage', 'communicationCampaigns', 'communicationTemplates', 'communicationWebhookEvents', '{document=**}',
  ]);
  for (const name of blocks.keys()) {
    assert.equal(known.has(name), true, `unexpected rules block: ${name}`);
  }

  // Default deny for any other collection/document path.
  assert.ok(blocks.has('{document=**}'), 'catch-all default deny block is required');
  const catchAll = allowsIn(blocks.get('{document=**}'));
  assert.equal(catchAll.length > 0, true);
  for (const allow of catchAll) {
    assert.equal(allow.condition, 'false', 'catch-all must deny every operation');
  }
  // Count of allow statements to catch stray unconditional access.
  const allAllows = [...rules.matchAll(/allow\s+/g)].length;
  let total = 0;
  for (const name of blocks.keys()) total += allowsIn(blocks.get(name)).length;
  assert.equal(allAllows, total, 'every allow statement must live in a parsed match block');
  for (const allow of allowsIn(blocks.get('{document=**}'))) {
    assert.deepEqual(allow.actions, ['read', 'write']);
  }
});

test('Firebase deploy configuration requires Firestore only and frontend has no Storage dependency', () => {
  const config = JSON.parse(read('firebase.json'));
  assert.equal(config.firestore.rules, 'firestore.rules');
  assert.equal(Object.hasOwn(config, 'storage'), false);
  assert.doesNotMatch(read('dashboard.html'), /firebase-storage/);
  assert.doesNotMatch(read('js/app.js'), /firebase\.storage\(|storage\.ref\(/);
  assert.doesNotMatch(read('js/firebase-config.js'), /storageBucket/);
});

test('netlify.toml keeps API routing and blocks repository internals from static serving', () => {
  const toml = read('netlify.toml');
  const redirects = toml.split(/\[\[redirects\]\]/).slice(1).map((chunk) => {
    const head = chunk.split(/\[\[/)[0];
    const get = (key) => {
      const m = head.match(new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|(true|false|\\d+))`, 'm'));
      if (!m) return undefined;
      if (m[1] !== undefined) return m[1];
      return /^\d+$/.test(m[2]) ? Number(m[2]) : m[2] === 'true';
    };
    return { from: get('from'), to: get('to'), status: get('status'), force: get('force') };
  }).filter((r) => r.from);

  // API routing and clean routes preserved.
  const api = redirects.find((r) => r.from === '/api/*');
  assert.ok(api, 'API proxy redirect is required');
  assert.equal(api.to, '/.netlify/functions/:splat');
  assert.equal(api.status, 200);
  for (const [from, to] of [
    ['/owner-login', '/owner-login.html'],
    ['/owner-login/', '/owner-login.html'],
    ['/dashboard', '/dashboard.html'],
    ['/dashboard/', '/dashboard.html'],
  ]) {
    const r = redirects.find((x) => x.from === from);
    assert.ok(r, `missing clean route ${from}`);
    assert.equal(r.to, to);
    assert.equal(r.status, 200);
  }

  // Internal files must return 404 from the publish root.
  const mustBlock = [
    '/netlify/*', '/tests/*', '/scripts/*', '/README.md', '/PROJECT_AUDIT.md',
    '/FIREBASE_SETUP.md', '/SECURITY_ARCHITECTURE.md', '/MEMBERSHIP_LIFECYCLE.md',
    '/ENVIRONMENT_VARIABLES.md', '/TESTING_REPORT.md', '/DATABASE_SCHEMA.md', '/IMPLEMENTATION_REPORT.md', '/.env.example',
    '/firebase.json', '/firestore.rules', '/storage.rules', '/netlify.toml',
    '/package.json', '/package-lock.json', '/.gitignore',
  ];
  for (const from of mustBlock) {
    const r = redirects.find((x) => x.from === from);
    assert.ok(r, `missing static block redirect for ${from}`);
    assert.equal(r.to, '/404.html', from);
    assert.equal(r.status, 404, from);
    assert.equal(r.force, true, `${from} must use force = true because the file exists in the publish root`);
  }

  // Security headers remain configured.
  assert.match(toml, /X-Content-Type-Options\s*=\s*"nosniff"/);
  assert.match(toml, /X-Frame-Options\s*=\s*"DENY"/);
  assert.match(toml, /Referrer-Policy\s*=\s*"strict-origin-when-cross-origin"/);
});

test('function classification matches the implementation files', () => {
  const toml = read('netlify.toml');
  const files = fs.readdirSync(path.join(ROOT, 'netlify', 'functions'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => f.replace(/\.js$/, ''))
    .sort();

  const ownerOnly = ['communication-admin', 'convert-lead', 'create-member', 'record-adjustment', 'record-payment', 'renew-membership', 'review-membership-application', 'send-whatsapp', 'update-member-id'];
  const publicFns = ['ai-chat', 'public-site-data', 'submit-public-lead', 'submit-membership-application'];
  const systemFns = ['process-communications', 'whatsapp-webhook'];
  assert.deepEqual(files, [...ownerOnly, ...publicFns, ...systemFns].sort());

  for (const name of ownerOnly) {
    const src = read(`netlify/functions/${name}.js`);
    assert.match(src, /createOwnerHandler\(/, `${name} must use the shared owner handler`);
    // Wrappers must not parse or trust raw request bodies/claims themselves.
    assert.equal(/event\.body|JSON\.parse|request\.auth|claims\.owner/.test(src), false, name);
    if (name === 'send-whatsapp') assert.match(src, /whatsapp/);
    else if (name === 'communication-admin') assert.match(src, /createCommunicationsService/);
    else assert.match(src, /createMembershipService/);
  }
  for (const name of publicFns) {
    const src = read(`netlify/functions/${name}.js`);
    assert.equal(src.includes('createOwnerHandler'), false, `${name} must not be wired to the owner handler`);
  }
  assert.equal(/Public \(no auth\):\s+public-site-data, submit-public-lead, submit-membership-application, ai-chat/.test(toml), true);
  assert.equal(/Owner-only \(Bearer\):\s+communication-admin, create-member, renew-membership, record-payment, record-adjustment, convert-lead, review-membership-application, send-whatsapp, update-member-id/.test(toml), true);
  assert.match(read('firestore.rules'), /match \/communicationJobs\/\{doc\} \{ allow read, write: if false; \}/);
  assert.match(read('firestore.rules'), /match \/communicationSettings\/\{doc\} \{ allow read: if isOwner\(\); allow write: if false; \}/);
});

test('client assets never contain admin credentials or owner-claim assignment logic', () => {
  const clientFiles = [
    ...fs.readdirSync(path.join(ROOT, 'js')).filter((f) => f.endsWith('.js')).map((f) => `js/${f}`),
    ...fs.readdirSync(ROOT).filter((f) => f.endsWith('.html')),
  ];
  const forbidden = [
    /PRIVATE KEY/,
    /FIREBASE_SERVICE_ACCOUNT/,
    /GOOGLE_APPLICATION_CREDENTIALS/,
    /setCustomUserClaims/,
    /firebase-admin/,
    /OPENAI_API_KEY/,
    /sk-[A-Za-z0-9]{20,}/,
  ];
  for (const rel of clientFiles) {
    const src = read(rel);
    for (const re of forbidden) {
      assert.equal(re.test(src), false, `${rel} matches forbidden pattern ${re}`);
    }
  }
  // Owner claim is only assigned/removed by the admin script.
  const script = read('scripts/set-owner-claim.js');
  assert.match(script, /setCustomUserClaims/);
  assert.match(script, /revokeRefreshTokens/);
});
