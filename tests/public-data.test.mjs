import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pd = require('../netlify/lib/public-data.js');

function snap(data) {
  return data === undefined
    ? { exists: false, data: () => undefined }
    : { exists: true, data: () => data };
}

function makeDb({ gymInfo, siteContent, plans, fail = [] } = {}) {
  return {
    collection(name) {
      return {
        doc() {
          return {
            async get() {
              if (fail.includes(name)) {
                throw Object.assign(new Error(`${name} unavailable`), { code: 'unavailable' });
              }
              if (name === 'gymInfo') return snap(gymInfo);
              return snap(siteContent);
            },
          };
        },
        async get() {
          if (fail.includes(name)) {
            throw Object.assign(new Error(`${name} unavailable`), { code: 'unavailable' });
          }
          return { docs: (plans || []).map(([id, data]) => ({ id, data: () => data })) };
        },
      };
    },
  };
}

test('safeHttpUrl allows http(s) and root-relative paths only', () => {
  assert.equal(pd.safeHttpUrl('https://example.com/a'), 'https://example.com/a');
  assert.equal(pd.safeHttpUrl('http://example.com/a'), 'http://example.com/a');
  assert.equal(pd.safeHttpUrl(' https://example.com/a b '), 'https://example.com/a%20b');
  assert.equal(pd.safeHttpUrl('/assets/images/hero.jpg'), '/assets/images/hero.jpg');
  assert.equal(pd.safeHttpUrl('javascript:alert(1)'), '');
  assert.equal(pd.safeHttpUrl('JaVaScRiPt:alert(1)'), '');
  assert.equal(pd.safeHttpUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(pd.safeHttpUrl('ftp://example.com/file'), '');
  assert.equal(pd.safeHttpUrl('https://user:pass@example.com'), '');
  assert.equal(pd.safeHttpUrl('//evil.example/x'), '');
  assert.equal(pd.safeHttpUrl(''), '');
  assert.equal(pd.safeHttpUrl(null), '');
  assert.equal(pd.safeHttpUrl(123), '');
  assert.equal(pd.safeHttpUrl('https://example.com/' + 'a'.repeat(2000)), '');
});

test('normalizePlan keeps only valid plans and whitelisted fields', () => {
  const plan = pd.normalizePlan({
    id: 'plan_1',
    data: {
      name: ' Quarterly ',
      days: 90,
      price: 2700,
      durationLabel: ' 3 Months ',
      benefits: 'Locker access\n  Steam bath ; Diet guide ',
      order: 2,
      popular: true,
      active: true,
      createdAt: 'ignored',
      secret: 'must-not-leak',
    },
  });
  assert.deepEqual(plan, {
    id: 'plan_1',
    name: 'Quarterly',
    days: 90,
    price: 2700,
    durationLabel: '3 Months',
    benefits: ['Locker access', 'Steam bath', 'Diet guide'],
    order: 2,
    popular: true,
    promotionEnabled: false,
  });
  assert.deepEqual(Object.keys(plan).sort(), [
    'benefits', 'days', 'durationLabel', 'id', 'name', 'order', 'popular', 'price', 'promotionEnabled',
  ]);
});

test('plan normalization supports existing field aliases and keeps explicit hidden plans private', () => {
  assert.deepEqual(pd.normalizePlan({ id: 'legacy-plan', data: { planName: 'Quarterly', durationDays: 90, amount: 4000, features: ['Gym access'] } }), {
    id: 'legacy-plan', name: 'Quarterly', days: 90, price: 4000, durationLabel: '', benefits: ['Gym access'], order: 90, popular: false, promotionEnabled: false,
  });
  for (const flag of ['active', 'isActive', 'public', 'published', 'visible']) {
    assert.equal(pd.normalizePlan({ id: 'hidden-plan', data: { name: 'Hidden', days: 30, price: 1500, [flag]: false } }), null);
  }
  assert.equal(pd.normalizePlan({ id: 'promo-plan', data: { name: 'Offer', days: 105, price: 4000, promotionEnabled: true } }).promotionEnabled, true);
});

test('normalizePlan rejects hidden or malformed plans', () => {
  const base = { name: 'Monthly', days: 30, price: 1000 };
  assert.equal(pd.normalizePlan({ id: 'p1', data: { ...base, active: false } }), null);
  assert.equal(pd.normalizePlan({ id: 'bad id!', data: base }), null);
  assert.equal(pd.normalizePlan({ id: '', data: base }), null);
  assert.equal(pd.normalizePlan({ id: 'p1', data: { ...base, name: '' } }), null);
  assert.equal(pd.normalizePlan({ id: 'p1', data: { ...base, days: 0 } }), null);
  assert.equal(pd.normalizePlan({ id: 'p1', data: { ...base, days: 3651 } }), null);
  assert.equal(pd.normalizePlan({ id: 'p1', data: { ...base, price: -1 } }), null);
  assert.equal(pd.normalizePlan({ id: 'p1', data: { ...base, price: 'lots' } }), null);
  assert.equal(pd.normalizePlan({ id: 'p1', data: null }), null);
  assert.equal(pd.normalizePlan(null), null);
});

test('normalizePlan defaults optional fields and coerces types safely', () => {
  const plan = pd.normalizePlan({
    id: 'p2',
    data: { name: 'Free Trial', days: 7, price: 0, popular: 'true', benefits: [1, 'One session', null], order: 'nope' },
  });
  assert.equal(plan.durationLabel, '');
  assert.deepEqual(plan.benefits, ['One session']);
  assert.equal(plan.popular, false);
  assert.equal(plan.order, 7);
  assert.equal(plan.price, 0);
});

test('normalizePlans sorts by order, then days, then name and filters invalid entries', () => {
  const docs = [
    { id: 'a', data: { name: 'Monthly', days: 30, price: 1000, order: 2 } },
    { id: 'b', data: { name: 'Yearly', days: 365, price: 9000, order: 4 } },
    { id: 'c', data: { name: 'Quarterly', days: 90, price: 2700, order: 1 } },
    { id: 'd', data: { name: 'Half Yearly', days: 180, price: 5000 } }, // order defaults to 180
    { id: 'e', data: { name: 'Hidden', days: 30, price: 100, active: false } },
  ];
  assert.deepEqual(pd.normalizePlans(docs).map((p) => p.id), ['c', 'a', 'b', 'd']);
  assert.deepEqual(pd.normalizePlans(null), []);
  assert.deepEqual(pd.normalizePlans('nope'), []);
});

test('normalizeGymInfo falls back to verified defaults and hides extra fields', () => {
  const gym = pd.normalizeGymInfo({}, {});
  assert.equal(gym.clubName, 'IRONX FITNESS CLUB – UNISEX');
  assert.equal(gym.phone, '9779767776');
  assert.equal(gym.address, 'Shastri Nagar, Opposite 199 Store, Batala, Punjab.');
  assert.equal(gym.timings, 'Monday–Saturday, 5:30 AM–9:30 PM');
  assert.equal(gym.ladiesTiming, '12 PM–2 PM');
  assert.equal(gym.closedDay, 'Closed');
  assert.equal(gym.email, '');
  assert.equal(gym.whatsapp, '+919779767776');
  assert.equal(gym.whatsappUrl, 'https://wa.me/919779767776');
  assert.match(gym.mapUrl, /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=/);
  assert.deepEqual(gym.socials, { instagram: '', facebook: '', youtube: '' });
});

test('normalizeGymInfo normalizes contact details and drops unsafe links', () => {
  const gym = pd.normalizeGymInfo(
    {
      clubName: 'IRONX FITNESS CLUB',
      phone: '+91 98765 43210',
      address: 'Shastri Nagar, Batala',
      timings: '5 AM - 10 PM',
      ladiesTiming: '12 PM - 2 PM',
      closedDay: 'Sunday closed',
      email: 'Hello@IronxGym.com',
      whatsapp: 'secret-extra-field',
      internalNote: 'not public',
    },
    {
      contact: {
        whatsapp: '0091 91234 56789',
        email: 'fallback@example.com',
        mapUrl: 'https://maps.google.com/?q=ironx',
        socials: {
          instagram: 'https://instagram.com/ironx',
          facebook: 'javascript:alert(1)',
          youtube: '/relative-not-allowed-for-socials',
          extra: 'https://example.com',
        },
      },
    }
  );
  assert.equal(gym.clubName, 'IRONX FITNESS CLUB');
  assert.equal(gym.phone, '+91 98765 43210');
  assert.equal(gym.email, 'hello@ironxgym.com');
  assert.equal(gym.whatsapp, '+919123456789');
  assert.equal(gym.whatsappUrl, 'https://wa.me/919123456789');
  assert.equal(gym.mapUrl, 'https://maps.google.com/?q=ironx');
  assert.deepEqual(gym.socials, {
    instagram: 'https://instagram.com/ironx',
    facebook: '',
    youtube: '',
  });
  assert.equal('internalNote' in gym, false);
  assert.equal('whatsapp' in gym.socials, false);
});

test('normalizeGymInfo rejects invalid email and unusable whatsapp numbers', () => {
  const gym = pd.normalizeGymInfo(
    { phone: 'bad', email: 'not-an-email' },
    { contact: { whatsapp: '12345' } }
  );
  assert.equal(gym.email, '');
  assert.equal(gym.whatsapp, '');
  assert.equal(gym.whatsappUrl, '');
  // Empty phone falls back to default phone before whatsapp normalization.
  assert.equal(gym.phone, 'bad');
});

test('normalizeSite returns defaults and sanitized optional sections', () => {
  const site = pd.normalizeSite({});
  assert.equal(site.heroImageUrl, '');
  assert.equal(site.aboutImageUrl, '');
  assert.match(site.about.title, /Built for strength/);
  assert.match(site.about.body, /IRONX FITNESS CLUB/);
  assert.deepEqual(site.facilities, []);
  assert.deepEqual(site.trainers, []);
  assert.deepEqual(site.gallery, []);
  assert.deepEqual(site.testimonials, []);
});

test('normalizeSite sanitizes and validates facilities, trainers, gallery and testimonials', () => {
  const site = pd.normalizeSite({
    heroImageUrl: 'https://cdn.example.com/hero.jpg',
    aboutImageUrl: 'javascript:alert(1)',
    about: { title: 'About <b>IRONX</b>', body: 'Line 1\nLine 2' },
    facilities: [
      { title: 'Strength <script>alert(1)</script>', description: 'Weights & machines', imageUrl: 'https://cdn.example.com/f.jpg', extra: 'x' },
      { title: '', description: 'No title' },
      { title: 'Cardio', description: 'Treadmills', imageUrl: 'javascript:alert(1)' },
      null,
      'string',
    ],
    trainers: [
      { name: 'Coach Aman', role: 'Strength', bio: 'Certified', imageUrl: '/assets/coach.jpg', privatePhone: '999' },
      { name: '', role: 'Nobody' },
    ],
    gallery: [
      { imageUrl: 'https://cdn.example.com/1.jpg', caption: 'Floor' },
      { imageUrl: 'javascript:alert(1)', caption: 'Bad' },
      { caption: 'Missing URL' },
    ],
    testimonials: [
      { name: 'Riya', message: 'Great gym!\nLoved it.', rating: 4 },
      { name: 'Aman', message: 'Friendly trainers', rating: 99 },
      { name: 'Simran', message: 'Good', rating: 0 },
      { name: 'No rating', message: 'Default five', rating: 'abc' },
      { name: '', message: 'No name' },
      { name: 'No message', message: '' },
    ],
  });

  assert.equal(site.heroImageUrl, 'https://cdn.example.com/hero.jpg');
  assert.equal(site.aboutImageUrl, '');
  assert.equal(site.about.title, 'About bIRONX/b');
  assert.equal(site.about.body, 'Line 1\nLine 2');

  assert.equal(site.facilities.length, 2);
  assert.equal(site.facilities[0].title.includes('<'), false);
  assert.equal(site.facilities[0].title.includes('>'), false);
  assert.deepEqual(Object.keys(site.facilities[0]).sort(), ['description', 'imageUrl', 'title']);
  assert.equal(site.facilities[0].imageUrl, 'https://cdn.example.com/f.jpg');
  assert.equal(site.facilities[1].imageUrl, '');

  assert.equal(site.trainers.length, 1);
  assert.deepEqual(site.trainers[0], {
    name: 'Coach Aman',
    role: 'Strength',
    bio: 'Certified',
    imageUrl: '/assets/coach.jpg',
  });

  assert.equal(site.gallery.length, 1);
  assert.deepEqual(site.gallery[0], { imageUrl: 'https://cdn.example.com/1.jpg', caption: 'Floor' });

  assert.equal(site.testimonials.length, 4);
  assert.deepEqual(site.testimonials[0], { name: 'Riya', message: 'Great gym! Loved it.', rating: 4 });
  assert.equal(site.testimonials[1].rating, 5);
  assert.equal(site.testimonials[2].rating, 1);
  assert.equal(site.testimonials[3].rating, 5);
});

test('normalizeSite enforces item limits', () => {
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const site = pd.normalizeSite({
    facilities: many(20, (i) => ({ title: `Facility ${i}` })),
    trainers: many(20, (i) => ({ name: `Trainer ${i}` })),
    gallery: many(40, (i) => ({ imageUrl: `https://cdn.example.com/${i}.jpg` })),
    testimonials: many(30, (i) => ({ name: `Member ${i}`, message: 'Great gym' })),
  });
  assert.equal(site.facilities.length, 12);
  assert.equal(site.trainers.length, 12);
  assert.equal(site.gallery.length, 30);
  assert.equal(site.testimonials.length, 20);
});

test('buildPublicSiteData exposes only whitelisted top-level keys and metadata', () => {
  const data = pd.buildPublicSiteData({
    gymInfo: { clubName: 'IRONX', phone: '9779767776', secret: 'hidden' },
    siteContent: { about: { title: 'Hi', body: 'There' }, secret: 'hidden' },
    plans: [{ id: 'p1', data: { name: 'Monthly', days: 30, price: 1000, secret: 'hidden' } }],
    plansUnavailable: false,
  });
  assert.deepEqual(Object.keys(data).sort(), ['gym', 'meta', 'plans', 'site']);
  assert.equal(data.meta.currency, 'INR');
  assert.equal(data.meta.timezone, 'Asia/Kolkata');
  assert.ok(!Number.isNaN(Date.parse(data.meta.generatedAt)));
  assert.equal(JSON.stringify(data).includes('hidden'), false);
  assert.equal(data.plans.length, 1);
  assert.deepEqual(Object.keys(data.plans[0]).sort(), [
    'benefits', 'days', 'durationLabel', 'id', 'name', 'order', 'popular', 'price', 'promotionEnabled',
  ]);
});

test('buildPublicSiteData returns plans:null when plans are unavailable', () => {
  const data = pd.buildPublicSiteData({
    gymInfo: {},
    siteContent: {},
    plans: null,
    plansUnavailable: true,
  });
  assert.equal(data.plans, null);
  assert.equal(data.gym.phone, '9779767776');
});

test('loadPublicSiteData loads all three sources', async () => {
  const db = makeDb({
    gymInfo: { clubName: 'IRONX FITNESS CLUB', phone: '9779767776', address: 'Batala' },
    siteContent: { about: { title: 'Our gym', body: 'Real about text' }, facilities: [{ title: 'Cardio' }] },
    plans: [['p1', { name: 'Monthly', days: 30, price: 1000 }]],
  });
  const data = await pd.loadPublicSiteData(db);
  assert.equal(data.gym.clubName, 'IRONX FITNESS CLUB');
  assert.equal(data.site.about.title, 'Our gym');
  assert.equal(data.site.facilities.length, 1);
  assert.equal(data.plans.length, 1);
  assert.equal(data.plans[0].id, 'p1');
});

test('loadPublicSiteData keeps gym/site content when only plans fail', async () => {
  const db = makeDb({
    gymInfo: { clubName: 'IRONX FITNESS CLUB' },
    siteContent: { about: { title: 'Our gym', body: 'Real about text' } },
    fail: ['plans'],
  });
  const data = await pd.loadPublicSiteData(db);
  assert.equal(data.plans, null);
  assert.equal(data.gym.clubName, 'IRONX FITNESS CLUB');
  assert.equal(data.site.about.title, 'Our gym');
});

test('loadPublicSiteData keeps plans when gymInfo/siteContent fail', async () => {
  const db = makeDb({
    plans: [['p1', { name: 'Monthly', days: 30, price: 1000 }]],
    fail: ['gymInfo', 'siteContent'],
  });
  const data = await pd.loadPublicSiteData(db);
  assert.equal(data.plans.length, 1);
  assert.equal(data.gym.phone, '9779767776');
  assert.deepEqual(data.site.facilities, []);
});

test('loadPublicSiteData rejects only when every source fails', async () => {
  const db = makeDb({ fail: ['gymInfo', 'siteContent', 'plans'] });
  await assert.rejects(() => pd.loadPublicSiteData(db));
});

test('loadPublicSiteData handles missing documents and an empty plans collection', async () => {
  const db = makeDb({ plans: [] });
  const data = await pd.loadPublicSiteData(db);
  assert.deepEqual(data.plans, []);
  assert.equal(data.gym.clubName, 'IRONX FITNESS CLUB – UNISEX');
  assert.deepEqual(data.site.gallery, []);
});
