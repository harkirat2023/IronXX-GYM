'use strict';

const { cleanSingleLine, cleanMultiline, normalizeIndianPhone, isValidEmail } = require('./lead-validation');

const DEFAULTS = Object.freeze({
  clubName: 'IRONX FITNESS CLUB – UNISEX',
  phone: '9779767776',
  address: 'Shastri Nagar, Opposite 199 Store, Batala, Punjab.',
  timings: 'Monday–Saturday, 5:30 AM–9:30 PM',
  ladiesTiming: '12 PM–2 PM',
  closedDay: 'Closed',
  aboutTitle: 'Built for strength. Driven by discipline.',
  aboutBody:
    'IRONX FITNESS CLUB is a unisex gym in Batala, Punjab, for people who are serious about showing up and getting stronger. Train with us Monday to Saturday, with a dedicated ladies-only timing every afternoon.',
});

function safeHttpUrl(value, max = 1500) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > max) return '';
  if (/^\/(?!\/)/.test(raw)) return raw;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    if (url.username || url.password) return '';
    return url.toString();
  } catch (_) {
    return '';
  }
}

function safeAbsoluteHttpUrl(value, max = 1500) {
  const url = safeHttpUrl(value, max);
  return /^https?:\/\//i.test(url) ? url : '';
}

function normalizeStringArray(value, maxItems, maxLength) {
  let items = [];
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') items = value.split(/\r?\n|;/);
  return items
    .map((item) => cleanSingleLine(typeof item === 'string' ? item : '', maxLength))
    .filter(Boolean)
    .slice(0, maxItems);
}

function normalizeFacilities(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const title = cleanSingleLine(item.title, 80);
      const description = cleanSingleLine(item.description, 240);
      if (!title) return null;
      return {
        title,
        description,
        imageUrl: safeHttpUrl(item.imageUrl || item.image, 1000),
      };
    })
    .filter(Boolean)
    .slice(0, 12);
}

function normalizeTrainers(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const name = cleanSingleLine(item.name, 80);
      if (!name) return null;
      return {
        name,
        role: cleanSingleLine(item.role || item.specialization, 80),
        bio: cleanSingleLine(item.bio, 280),
        imageUrl: safeHttpUrl(item.imageUrl || item.image, 1000),
      };
    })
    .filter(Boolean)
    .slice(0, 12);
}

function normalizeGallery(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const imageUrl = safeHttpUrl(item.imageUrl || item.url || item.image, 1500);
      if (!imageUrl) return null;
      return {
        imageUrl,
        caption: cleanSingleLine(item.caption || item.title, 140),
      };
    })
    .filter(Boolean)
    .slice(0, 30);
}

function normalizeTestimonials(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const name = cleanSingleLine(item.name, 80);
      const message = cleanMultiline(item.message || item.quote, 600).replace(/\n+/g, ' ');
      if (!name || !message) return null;
      let rating = Number(item.rating);
      if (!Number.isFinite(rating)) rating = 5;
      rating = Math.min(5, Math.max(1, Math.round(rating)));
      return { name, message, rating };
    })
    .filter(Boolean)
    .slice(0, 20);
}

function normalizeSocials(contact) {
  const socials = (contact && typeof contact.socials === 'object' && contact.socials) || {};
  return {
    instagram: safeAbsoluteHttpUrl(socials.instagram, 500),
    facebook: safeAbsoluteHttpUrl(socials.facebook, 500),
    youtube: safeAbsoluteHttpUrl(socials.youtube, 500),
  };
}

function normalizeGymInfo(gymInfo, siteContent) {
  const gym = gymInfo && typeof gymInfo === 'object' ? gymInfo : {};
  const site = siteContent && typeof siteContent === 'object' ? siteContent : {};
  const contact = site.contact && typeof site.contact === 'object' ? site.contact : {};

  const phone = cleanSingleLine(gym.phone, 24) || DEFAULTS.phone;
  const address = cleanSingleLine(gym.address, 300) || DEFAULTS.address;
  const clubName = cleanSingleLine(gym.clubName, 120) || DEFAULTS.clubName;

  const configuredWhatsapp = cleanSingleLine(contact.whatsapp || gym.whatsapp, 24);
  let whatsappDigits = normalizeIndianPhone(configuredWhatsapp || phone);
  if (/^[6-9]\d{9}$/.test(whatsappDigits)) whatsappDigits = `91${whatsappDigits}`;
  else if (/^91[6-9]\d{9}$/.test(whatsappDigits)) {
    // already normalized with country code
  } else if (!/^\d{10,15}$/.test(whatsappDigits)) whatsappDigits = '';

  const rawEmail = cleanSingleLine(gym.email || contact.email, 254).toLowerCase();
  const email = isValidEmail(rawEmail) ? rawEmail : '';

  const mapQuery = encodeURIComponent(`${clubName}, ${address}`);
  const mapUrl =
    safeAbsoluteHttpUrl(contact.mapUrl, 1000) || `https://www.google.com/maps/search/?api=1&query=${mapQuery}`;

  return {
    clubName,
    phone,
    address,
    timings: cleanSingleLine(gym.timings, 160) || DEFAULTS.timings,
    ladiesTiming: cleanSingleLine(gym.ladiesTiming, 100) || DEFAULTS.ladiesTiming,
    closedDay: cleanSingleLine(gym.closedDay, 80) || DEFAULTS.closedDay,
    email,
    whatsapp: whatsappDigits ? `+${whatsappDigits}` : '',
    whatsappUrl: whatsappDigits ? `https://wa.me/${whatsappDigits}` : '',
    mapUrl,
    socials: normalizeSocials(contact),
  };
}

function normalizePlan(doc) {
  const raw = doc && typeof doc.data === 'function' ? doc.data() : doc && doc.data;
  const data = raw && typeof raw === 'object' ? raw : {};
  // Older owner-created documents may use different field names. Missing
  // visibility fields remain public for backward compatibility; an explicit
  // false in any supported visibility flag always keeps a plan private.
  if (data.active === false || data.isActive === false || data.public === false || data.published === false || data.visible === false) return null;

  const name = cleanSingleLine(data.name || data.planName || data.title, 80);
  const days = Number(data.days ?? data.durationDays ?? data.validityDays);
  const price = Number(data.price ?? data.amount);

  if (!name || !Number.isFinite(days) || days < 1 || days > 3650) return null;
  if (!Number.isFinite(price) || price < 0 || price > 10000000) return null;

  const id = typeof doc.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(doc.id) ? doc.id : '';
  if (!id) return null;

  const order = Number.isFinite(Number(data.order)) ? Number(data.order) : days;

  return {
    id,
    name,
    days: Math.round(days),
    price: Math.round(price * 100) / 100,
    durationLabel: cleanSingleLine(data.durationLabel || data.validityLabel, 40),
    benefits: normalizeStringArray(data.benefits || data.features, 12, 140),
    order,
    popular: data.popular === true,
    promotionEnabled: data.promotionEnabled === true,
  };
}

function normalizePlans(docs) {
  if (!Array.isArray(docs)) return [];
  return docs
    .map(normalizePlan)
    .filter(Boolean)
    .sort((a, b) => a.order - b.order || a.days - b.days || a.name.localeCompare(b.name));
}

function normalizeSite(siteContent) {
  const site = siteContent && typeof siteContent === 'object' ? siteContent : {};
  const about = site.about && typeof site.about === 'object' ? site.about : {};

  return {
    heroImageUrl: safeHttpUrl(site.heroImageUrl, 1200),
    aboutImageUrl: safeHttpUrl(site.aboutImageUrl, 1200),
    about: {
      title: cleanSingleLine(about.title, 140) || DEFAULTS.aboutTitle,
      body: cleanMultiline(about.body, 900) || DEFAULTS.aboutBody,
    },
    facilities: normalizeFacilities(site.facilities),
    trainers: normalizeTrainers(site.trainers),
    gallery: normalizeGallery(site.gallery),
    testimonials: normalizeTestimonials(site.testimonials),
  };
}

function buildPublicSiteData({ gymInfo, siteContent, plans, plansUnavailable }) {
  const site = siteContent && typeof siteContent === 'object' ? siteContent : {};
  return {
    gym: normalizeGymInfo(gymInfo, site),
    site: normalizeSite(site),
    plans: plansUnavailable ? null : normalizePlans(plans),
    meta: {
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      generatedAt: new Date().toISOString(),
    },
  };
}

function docData(snap) {
  if (!snap || snap.exists === false || typeof snap.data !== 'function') return {};
  const data = snap.data();
  return data && typeof data === 'object' ? data : {};
}

async function loadPublicSiteData(db) {
  const [gymResult, siteResult, plansResult] = await Promise.allSettled([
    db.collection('gymInfo').doc('main').get(),
    db.collection('siteContent').doc('main').get(),
    db.collection('plans').get(),
  ]);

  if (gymResult.status === 'rejected' && siteResult.status === 'rejected' && plansResult.status === 'rejected') {
    throw plansResult.reason || new Error('Unable to load public site data');
  }

  const plans = plansResult.status === 'fulfilled'
    ? (Array.isArray(plansResult.value && plansResult.value.docs)
      ? plansResult.value.docs.map((doc) => ({ id: doc.id, data: docData(doc) }))
      : [])
    : null;

  return buildPublicSiteData({
    gymInfo: gymResult.status === 'fulfilled' ? docData(gymResult.value) : {},
    siteContent: siteResult.status === 'fulfilled' ? docData(siteResult.value) : {},
    plans,
    plansUnavailable: plans === null,
  });
}

module.exports = {
  DEFAULTS,
  safeHttpUrl,
  normalizePlan,
  normalizePlans,
  normalizeGymInfo,
  normalizeSite,
  normalizeFacilities,
  normalizeTrainers,
  normalizeGallery,
  normalizeTestimonials,
  buildPublicSiteData,
  loadPublicSiteData,
};
