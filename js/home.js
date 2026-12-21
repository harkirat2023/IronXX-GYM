/* IRONX FITNESS CLUB — Public homepage behaviour (vanilla ES module) */

// Enables reveal animations only when the module actually loads and runs.
// Without this class, CSS keeps all `.reveal` sections visible for no-JS users.
document.documentElement.classList.add('js');

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const FALLBACK_GYM = Object.freeze({
  clubName: 'IRONX FITNESS CLUB – UNISEX',
  phone: '9779767776',
  address: 'Shastri Nagar, Opposite 199 Store, Batala, Punjab.',
  timings: 'Monday–Saturday, 5:30 AM–9:30 PM',
  ladiesTiming: '12 PM–2 PM',
  closedDay: 'Closed',
  email: '',
  whatsappUrl: 'https://wa.me/919779767776',
  mapUrl: 'https://www.google.com/maps/search/?api=1&query=IRONX%20FITNESS%20CLUB%2C%20Shastri%20Nagar%2C%20Batala%2C%20Punjab',
  socials: { instagram: '', facebook: '', youtube: '' },
});

const EMPTY_SITE = Object.freeze({
  heroImageUrl: '',
  aboutImageUrl: '',
  about: { title: '', body: '' },
  facilities: [],
  trainers: [],
  gallery: [],
  testimonials: [],
});

const SOCIAL_META = {
  instagram: { label: 'Instagram', icon: 'i-instagram' },
  facebook: { label: 'Facebook', icon: 'i-facebook' },
  youtube: { label: 'YouTube', icon: 'i-youtube' },
};

const state = {
  gym: { ...FALLBACK_GYM, socials: { ...FALLBACK_GYM.socials } },
  site: { ...EMPTY_SITE },
  plans: null,
  gallery: [],
  lightboxIndex: 0,
  formStartedAt: Date.now(),
  submitting: false,
};

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* --------------------------------------------------------------------------
   Helpers
   -------------------------------------------------------------------------- */

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[character]));
}

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function safeAssetUrl(value) {
  const raw = asString(value).trim();
  if (!raw || raw.length > 1500) return '';
  if (/^\/(?!\/)/.test(raw)) return raw.replace(/["'<>\\]/g, '');
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    return url.href;
  } catch (_) {
    return '';
  }
}

function safeHttpUrl(value) {
  const raw = asString(value).trim();
  if (!raw || raw.length > 1000) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    return url.href;
  } catch (_) {
    return '';
  }
}

function normalizePhoneDigits(value) {
  let digits = asString(value).replace(/\D/g, '');
  if (digits.startsWith('0091')) digits = digits.slice(4);
  else if (digits.startsWith('091') && digits.length >= 13) digits = digits.slice(3);
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

function telHref(phone) {
  const digits = normalizePhoneDigits(phone);
  if (/^[6-9]\d{9}$/.test(digits)) return `tel:+91${digits}`;
  if (/^91[6-9]\d{9}$/.test(digits)) return `tel:+${digits}`;
  if (/^\d{10,15}$/.test(digits)) return `tel:+${digits}`;
  return '';
}

function formatPhoneDisplay(phone) {
  const raw = asString(phone).trim();
  const digits = normalizePhoneDigits(raw);
  if (/^[6-9]\d{9}$/.test(digits)) return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
  if (raw) return raw;
  return '';
}

function whatsappUrlFor(phone) {
  const digits = normalizePhoneDigits(phone);
  if (/^[6-9]\d{9}$/.test(digits)) return `https://wa.me/91${digits}`;
  if (/^91[6-9]\d{9}$/.test(digits)) return `https://wa.me/${digits}`;
  return '';
}

function validWhatsAppUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return '';
    if (url.hostname !== 'wa.me' && url.hostname !== 'api.whatsapp.com') return '';
    return url.href;
  } catch (_) {
    return '';
  }
}

function whatsappLink(message) {
  const base = state.gym.whatsappUrl || whatsappUrlFor(state.gym.phone);
  if (!base) return '';
  return `${base}?text=${encodeURIComponent(message)}`;
}

function formatMoney(amount) {
  const number = Number(amount);
  if (!Number.isFinite(number)) return '';
  return number.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

function formatDuration(plan) {
  if (plan.durationLabel) return plan.durationLabel;
  const days = Number(plan.days) || 0;
  if (days > 0 && days % 365 === 0) return `${days / 365} ${days / 365 === 1 ? 'Year' : 'Years'}`;
  if (days > 0 && days % 30 === 0) return `${days / 30} ${days / 30 === 1 ? 'Month' : 'Months'}`;
  return `${days} ${days === 1 ? 'Day' : 'Days'}`;
}

function initials(name) {
  const parts = asString(name).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'IX';
  return parts.slice(0, 2).map((part) => Array.from(part)[0] || '').join('').toUpperCase();
}

function iconForFacility(title) {
  const text = asString(title).toLowerCase();
  if (/cardio|zumba|aerob|hiit|endurance|cycling|treadmill/.test(text)) return 'i-heart';
  if (/personal|coach|trainer|guid|consult|diet|nutrition/.test(text)) return 'i-user';
  if (/strength|weight|dumbbell|muscle|power|lifting|functional|cross/.test(text)) return 'i-dumbbell';
  return 'i-spark';
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text == null ? '' : String(text);
}

function setHref(id, href) {
  const el = document.getElementById(id);
  if (el && href) el.setAttribute('href', href);
}

/* --------------------------------------------------------------------------
   Data normalization
   -------------------------------------------------------------------------- */

function normalizeClientGym(raw) {
  const gym = { ...FALLBACK_GYM, socials: { ...FALLBACK_GYM.socials } };
  if (!raw || typeof raw !== 'object') return gym;

  for (const key of ['clubName', 'phone', 'address', 'timings', 'ladiesTiming', 'closedDay', 'email']) {
    const value = asString(raw[key]).trim();
    if (value) gym[key] = value;
  }

  const wa = validWhatsAppUrl(asString(raw.whatsappUrl).trim());
  gym.whatsappUrl = wa || whatsappUrlFor(gym.phone);

  const mapUrl = safeHttpUrl(raw.mapUrl);
  if (mapUrl) gym.mapUrl = mapUrl;

  const socialsRaw = raw.socials && typeof raw.socials === 'object' ? raw.socials : {};
  for (const key of Object.keys(SOCIAL_META)) {
    const url = safeHttpUrl(socialsRaw[key]);
    gym.socials[key] = url;
  }
  return gym;
}

function normalizeClientSite(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ...EMPTY_SITE, about: { ...EMPTY_SITE.about } };
  }
  const aboutRaw = raw.about && typeof raw.about === 'object' ? raw.about : {};

  const facilities = (Array.isArray(raw.facilities) ? raw.facilities : [])
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const title = asString(item.title).trim();
      if (!title) return null;
      return {
        title,
        description: asString(item.description).trim(),
        imageUrl: safeAssetUrl(item.imageUrl),
      };
    })
    .slice(0, 12);

  const trainers = (Array.isArray(raw.trainers) ? raw.trainers : [])
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const name = asString(item.name).trim();
      if (!name) return null;
      return {
        name,
        role: asString(item.role).trim(),
        bio: asString(item.bio).trim(),
        imageUrl: safeAssetUrl(item.imageUrl),
      };
    })
    .slice(0, 12);

  const gallery = (Array.isArray(raw.gallery) ? raw.gallery : [])
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const imageUrl = safeAssetUrl(item.imageUrl);
      if (!imageUrl) return null;
      return { imageUrl, caption: asString(item.caption).trim() };
    })
    .slice(0, 30);

  const testimonials = (Array.isArray(raw.testimonials) ? raw.testimonials : [])
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const name = asString(item.name).trim();
      const message = asString(item.message).trim();
      if (!name || !message) return null;
      let rating = Number(item.rating);
      if (!Number.isFinite(rating)) rating = 5;
      rating = Math.min(5, Math.max(1, Math.round(rating)));
      return { name, message, rating };
    })
    .slice(0, 20);

  return {
    heroImageUrl: safeAssetUrl(raw.heroImageUrl),
    aboutImageUrl: safeAssetUrl(raw.aboutImageUrl),
    about: {
      title: asString(aboutRaw.title).trim(),
      body: asString(aboutRaw.body).trim(),
    },
    facilities,
    trainers,
    gallery,
    testimonials,
  };
}

function normalizeClientPlans(rawPlans) {
  if (!Array.isArray(rawPlans)) return null;
  return rawPlans
    .map((plan) => {
      if (!plan || typeof plan !== 'object') return null;
      const id = asString(plan.id).trim();
      const name = asString(plan.name || plan.planName || plan.title).trim();
      const days = Number(plan.days ?? plan.durationDays ?? plan.validityDays);
      const price = Number(plan.price ?? plan.amount);
      if (!id || !name || !Number.isFinite(days) || days < 1 || !Number.isFinite(price) || price < 0) return null;
      const order = Number.isFinite(Number(plan.order)) ? Number(plan.order) : days;
      return {
        id,
        name,
        days: Math.round(days),
        price: Math.round(price * 100) / 100,
        durationLabel: asString(plan.durationLabel || plan.validityLabel).trim().slice(0, 40),
        benefits: (Array.isArray(plan.benefits || plan.features) ? (plan.benefits || plan.features) : [])
          .map((benefit) => asString(benefit).trim())
          .filter(Boolean)
          .slice(0, 12),
        order,
        popular: plan.popular === true,
        promotionEnabled: plan.promotionEnabled === true,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.order - b.order || a.days - b.days || a.name.localeCompare(b.name));
}

/* --------------------------------------------------------------------------
   Scroll reveal
   -------------------------------------------------------------------------- */

const revealObserver = ('IntersectionObserver' in window && !reducedMotion)
  ? new IntersectionObserver((entries, observer) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.classList.add('is-visible');
        observer.unobserve(entry.target);
      }
    });
  }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' })
  : null;

function observeReveals(root = document) {
  const elements = [];
  if (root instanceof Element && root.matches('.reveal:not(.is-visible)')) elements.push(root);
  if (root && typeof root.querySelectorAll === 'function') {
    elements.push(...root.querySelectorAll('.reveal:not(.is-visible)'));
  }
  elements.forEach((el) => {
    if (revealObserver) revealObserver.observe(el);
    else el.classList.add('is-visible');
  });
}

/* --------------------------------------------------------------------------
   Navigation
   -------------------------------------------------------------------------- */

function initNavigation() {
  const header = $('#siteHeader');
  const navToggle = $('#navToggle');
  const primaryNav = $('#primaryNav');
  const backdrop = $('#navBackdrop');

  const onScroll = () => {
    if (header) header.classList.toggle('is-scrolled', window.scrollY > 24);
  };
  onScroll();
  window.addEventListener('scroll', onScroll, { passive: true });

  if (!navToggle || !primaryNav || !backdrop) return;

  const setNav = (open) => {
    primaryNav.classList.toggle('is-open', open);
    document.body.classList.toggle('nav-open', open);
    navToggle.setAttribute('aria-expanded', String(open));
    navToggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    backdrop.hidden = !open;
  };

  navToggle.addEventListener('click', () => setNav(!primaryNav.classList.contains('is-open')));
  backdrop.addEventListener('click', () => setNav(false));
  primaryNav.addEventListener('click', (event) => {
    if (event.target.closest('a')) setNav(false);
  });

  document.addEventListener('keydown', (event) => {
    const isOpen = primaryNav.classList.contains('is-open');
    if (!isOpen) return;

    if (event.key === 'Escape') {
      setNav(false);
      navToggle.focus();
      return;
    }

    if (event.key === 'Tab') {
      const focusable = [navToggle, ...$$('a[href]', primaryNav)];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });

  const desktopQuery = window.matchMedia('(min-width: 981px)');
  const onDesktopChange = (event) => {
    if (event.matches) setNav(false);
  };
  if (typeof desktopQuery.addEventListener === 'function') desktopQuery.addEventListener('change', onDesktopChange);
  else if (typeof desktopQuery.addListener === 'function') desktopQuery.addListener(onDesktopChange);

  // Active section highlighting in the desktop nav.
  const navLinks = $$('.nav-link', primaryNav);
  const sectionIds = ['home', 'about', 'facilities', 'plans', 'gallery', 'contact'];
  if ('IntersectionObserver' in window) {
    const spy = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const id = entry.target.id;
        navLinks.forEach((link) => {
          const active = link.getAttribute('href') === `#${id}`;
          link.classList.toggle('is-active', active);
          if (active) link.setAttribute('aria-current', 'location');
          else link.removeAttribute('aria-current');
        });
      });
    }, { rootMargin: '-42% 0px -52% 0px', threshold: 0 });
    sectionIds.forEach((id) => {
      const section = document.getElementById(id);
      if (section) spy.observe(section);
    });
  }
}

/* --------------------------------------------------------------------------
   Rendering
   -------------------------------------------------------------------------- */

function renderSocialLinks() {
  const socials = state.gym.socials || {};
  const links = Object.entries(SOCIAL_META)
    .map(([key, meta]) => {
      const url = safeHttpUrl(socials[key]);
      if (!url) return '';
      return `<a class="social-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" aria-label="IRONX FITNESS CLUB on ${escapeHtml(meta.label)}"><svg class="icon" aria-hidden="true"><use href="#${meta.icon}"></use></svg></a>`;
    })
    .join('');

  const contactSocials = $('#contactSocials');
  const footerSocials = $('#footerSocials');
  if (contactSocials) {
    contactSocials.innerHTML = links;
    contactSocials.hidden = !links;
  }
  if (footerSocials) {
    footerSocials.innerHTML = links;
    footerSocials.hidden = !links;
  }
}

function renderGym() {
  const gym = state.gym;
  const site = state.site;

  const heroImage = $('#heroImage');
  if (heroImage && site.heroImageUrl) heroImage.src = site.heroImageUrl;
  const aboutImage = $('#aboutImage');
  if (aboutImage && site.aboutImageUrl) aboutImage.src = site.aboutImageUrl;

  setText('heroTimings', gym.timings);
  setText('heroLadiesTiming', gym.ladiesTiming);
  const shortAddress = gym.address.split(',')[0].trim();
  const heroLocation = /batala/i.test(gym.address) && !/batala/i.test(shortAddress)
    ? `${shortAddress}, Batala`
    : shortAddress;
  setText('heroLocation', heroLocation || gym.address);

  setText('aboutTitle', site.about.title || 'Built for strength. Driven by discipline.');
  setText('aboutBody', site.about.body || FALLBACK_GYM_ABOUT);
  setText('aboutLadiesTiming', gym.ladiesTiming);
  setText('aboutAddress', gym.address);
  setText('aboutTimings', gym.timings);
  setText('aboutLadiesHours', gym.ladiesTiming);
  setText('aboutClosedDay', gym.closedDay);

  setText('contactAddress', gym.address);
  const mapUrl = safeHttpUrl(gym.mapUrl);
  if (mapUrl) {
    setHref('contactAddressLink', mapUrl);
    const mapLink = $('#contactAddressLink');
    if (mapLink) {
      mapLink.target = '_blank';
      mapLink.rel = 'noopener noreferrer';
    }
  }

  const phoneDisplay = formatPhoneDisplay(gym.phone) || gym.phone;
  setText('contactPhone', phoneDisplay);
  setHref('contactPhoneLink', telHref(gym.phone));

  const emailRow = $('#contactEmailRow');
  const emailLink = $('#contactEmailLink');
  if (emailRow && emailLink) {
    if (gym.email) {
      emailRow.hidden = false;
      setText('contactEmail', gym.email);
      emailLink.href = `mailto:${gym.email}`;
    } else {
      emailRow.hidden = true;
    }
  }

  setText('contactTimings', gym.timings);
  setText('contactLadiesTiming', gym.ladiesTiming);
  setText('contactClosedDay', gym.closedDay);

  const generalMessage = "Hi IRONX FITNESS CLUB! I'd like to know more about membership.";
  const whatsappGeneral = whatsappLink(generalMessage);
  const whatsappBtn = $('#whatsappBtn');
  if (whatsappBtn) {
    if (whatsappGeneral) {
      whatsappBtn.href = whatsappGeneral;
      whatsappBtn.hidden = false;
    } else {
      whatsappBtn.hidden = true;
    }
  }

  const galleryWhatsapp = $('#galleryWhatsapp');
  if (galleryWhatsapp && whatsappGeneral) galleryWhatsapp.href = whatsappGeneral;

  const testimonialShare = $('#testimonialShare');
  if (testimonialShare) {
    const shareUrl = whatsappLink("Hi IRONX FITNESS CLUB! I'd like to share my experience at the gym.");
    if (shareUrl) testimonialShare.href = shareUrl;
    else testimonialShare.hidden = true;
  }

  const facilitiesCall = $('#facilitiesCall');
  if (facilitiesCall) facilitiesCall.href = telHref(gym.phone) || '#contact';

  const bannerCall = $('#bannerCall');
  if (bannerCall) {
    bannerCall.href = telHref(gym.phone) || '#contact';
    const label = bannerCall.querySelector('span');
    if (label) label.textContent = `Call ${phoneDisplay || gym.phone}`;
  }

  setText('footerAddress', gym.address);
  const footerPhone = $('#footerPhone');
  if (footerPhone) {
    footerPhone.textContent = phoneDisplay || gym.phone;
    footerPhone.href = telHref(gym.phone) || '#contact';
  }

  const footerEmailRow = $('#footerEmailRow');
  const footerEmail = $('#footerEmail');
  if (footerEmailRow && footerEmail) {
    if (gym.email) {
      footerEmailRow.hidden = false;
      footerEmail.textContent = gym.email;
      footerEmail.href = `mailto:${gym.email}`;
    } else {
      footerEmailRow.hidden = true;
    }
  }

  const footerWhatsapp = $('#footerWhatsapp');
  if (footerWhatsapp) {
    if (whatsappGeneral) {
      footerWhatsapp.href = whatsappGeneral;
      footerWhatsapp.hidden = false;
    } else {
      footerWhatsapp.hidden = true;
    }
  }

  setText('footerTimings', gym.timings);
  setText('footerLadiesTiming', gym.ladiesTiming);
  setText('footerClosedDay', gym.closedDay);

  const yearEl = $('#year');
  if (yearEl) yearEl.textContent = String(new Date().getFullYear());

  renderSocialLinks();
}

const FALLBACK_GYM_ABOUT = 'IRONX FITNESS CLUB is a unisex gym in Batala, Punjab, for people who are serious about showing up and getting stronger. Train with us Monday to Saturday, with a dedicated ladies-only timing every afternoon.';

function renderFacilities() {
  const grid = $('#facilitiesGrid');
  const empty = $('#facilitiesEmpty');
  if (!grid || !empty) return;

  const items = state.site.facilities || [];
  if (!items.length) {
    grid.innerHTML = '';
    grid.hidden = true;
    empty.hidden = false;
    return;
  }

  grid.hidden = false;
  empty.hidden = true;
  grid.innerHTML = items.map((facility, index) => {
    const number = String(index + 1).padStart(2, '0');
    const imageUrl = safeAssetUrl(facility.imageUrl);
    const icon = iconForFacility(facility.title);
    const visual = imageUrl
      ? `<div class="facility-card__media"><img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(facility.title)}" loading="lazy" decoding="async"><span class="facility-card__index">${number}</span></div>`
      : `<div class="facility-card__visual"><span class="facility-card__icon" aria-hidden="true"><svg class="icon"><use href="#${icon}"></use></svg></span><span class="facility-card__index" aria-hidden="true">${number}</span></div>`;
    return `<article class="facility-card reveal" style="--reveal-delay:${Math.min(index, 5) * 70}ms">
      ${visual}
      <div class="facility-card__body">
        <h3 class="facility-card__title">${escapeHtml(facility.title)}</h3>
        <p class="facility-card__desc">${escapeHtml(facility.description || 'Contact us to learn more about this facility.')}</p>
      </div>
    </article>`;
  }).join('');
  observeReveals(grid);
}

function renderPlanOptions() {
  const select = $('#enquiryPlan');
  if (!select) return;
  const previous = select.value;
  const plans = Array.isArray(state.plans) ? state.plans : [];
  select.innerHTML = '<option value="">Not sure yet</option>' + plans.map((plan) => (
    `<option value="${escapeHtml(plan.id)}" data-name="${escapeHtml(plan.name)}">${escapeHtml(plan.name)} — ₹${escapeHtml(formatMoney(plan.price))}</option>`
  )).join('');
  if (previous && Array.from(select.options).some((option) => option.value === previous)) {
    select.value = previous;
  }
}

function plansFallbackHtml(kind) {
  const gym = state.gym;
  const phoneDisplay = formatPhoneDisplay(gym.phone) || gym.phone;
  const call = telHref(gym.phone);
  const wa = whatsappLink('Hi IRONX FITNESS CLUB! I would like to know about current membership plans.');
  const title = kind === 'empty' ? 'No membership plans are available right now' : 'Membership plans could not be loaded';
  const text = kind === 'empty'
    ? `Please contact the gym${phoneDisplay ? ` on ${escapeHtml(phoneDisplay)}` : ''} for current membership options.`
    : `There was a problem loading current plans. Please retry${phoneDisplay ? ` or contact the gym on ${escapeHtml(phoneDisplay)}` : ''}.`;

  return `<div class="plans-fallback" role="status">
    <span class="plans-fallback__icon" aria-hidden="true"><svg class="icon"><use href="#i-info"></use></svg></span>
    <h3>${escapeHtml(title)}</h3>
    <p>${text}</p>
    <div class="plans-fallback__actions">
      ${call ? `<a class="btn-primary" href="${escapeHtml(call)}"><svg class="icon" aria-hidden="true"><use href="#i-phone"></use></svg> Call the gym</a>` : ''}
      ${wa ? `<a class="btn-outline" href="${escapeHtml(wa)}" target="_blank" rel="noopener noreferrer"><svg class="icon" aria-hidden="true"><use href="#i-whatsapp"></use></svg> WhatsApp us</a>` : ''}
      ${kind !== 'empty' ? '<button class="btn-outline plans-retry" type="button">Retry</button>' : ''}
    </div>
  </div>`;
}

function renderPlans() {
  const grid = $('#plansGrid');
  if (!grid) return;
  grid.setAttribute('aria-busy', 'false');
  grid.classList.remove('is-fallback');

  if (!Array.isArray(state.plans)) {
    grid.classList.add('is-fallback');
    grid.innerHTML = plansFallbackHtml('unavailable');
    return;
  }

  if (state.plans.length === 0) {
    grid.classList.add('is-fallback');
    grid.innerHTML = plansFallbackHtml('empty');
    return;
  }

  const groups = [
    { key: 'monthly', title: 'Monthly', icon: 'i-dumbbell', accepts: (days) => days < 75 },
    { key: 'quarterly', title: 'Quarterly', icon: 'i-flame', accepts: (days) => days >= 75 && days < 160 },
    { key: 'half-yearly', title: 'Half-Yearly', icon: 'i-spark', accepts: (days) => days >= 160 && days < 300 },
    { key: 'annual', title: 'Annual', icon: 'i-crown', accepts: (days) => days >= 300 },
  ].map((group) => {
    const options = state.plans.filter((plan) => group.accepts(plan.days));
    const regular = options.filter((plan) => !plan.promotionEnabled).sort((a, b) => a.days - b.days);
    const promotional = options.filter((plan) => plan.promotionEnabled).sort((a, b) => a.days - b.days);
    const primary = regular[0] || null;
    const variants = promotional.filter((plan) => plan.id !== primary?.id);
    const visibleOptions = [...(primary ? [primary] : []), ...variants];
    return { ...group, options: visibleOptions, initial: visibleOptions[0] || null };
  }).filter((group) => group.options.length);

  grid.innerHTML = groups.map((group, index) => {
    const plan = group.initial;
    const offer = plan.promotionEnabled;
    const daysLabel = `${plan.days} days validity`;
    const benefits = plan.benefits.length
      ? `<ul class="plan-card__benefits">${plan.benefits.map((benefit) => `<li><svg class="icon" aria-hidden="true"><use href="#i-check"></use></svg><span>${escapeHtml(benefit)}</span></li>`).join('')}</ul>`
      : '<div class="plan-card__benefits plan-card__benefits--empty" aria-hidden="true"></div>';
    const options = group.options.length > 1 ? `<label class="plan-card__option-label">Choose validity<select class="plan-card__option" aria-label="${escapeHtml(group.title)} plan validity" data-plan-group="${group.key}">${group.options.map((option) => `<option value="${escapeHtml(option.id)}">${escapeHtml(option.name)}${option.promotionEnabled ? ' · Bonus validity' : ''}</option>`).join('')}</select></label>` : '';
    return `<article class="plan-card reveal${plan.popular ? ' plan-card--popular' : ''}" data-plan-card="${group.key}" style="--reveal-delay:${Math.min(index, 3) * 80}ms">
      <span class="plan-card__badge" data-plan-badge${offer || plan.popular ? '' : ' hidden'}>${offer ? 'Bonus validity' : 'Popular'}</span>
      <div class="plan-card__icon" aria-hidden="true"><svg class="icon"><use href="#${group.icon}"></use></svg></div>
      <p class="plan-card__eyebrow">${group.title}</p>
      <h3 class="plan-card__name" data-plan-name>${escapeHtml(plan.name)}</h3>
      ${options}
      <div class="plan-card__price"><span class="plan-card__currency">₹</span><span class="plan-card__amount" data-plan-price>${escapeHtml(formatMoney(plan.price))}</span></div>
      <p class="plan-card__validity" data-plan-validity>${escapeHtml(daysLabel)}</p>
      <span class="plan-card__offer-note" data-plan-offer${offer ? '' : ' hidden'}>${offer ? `Offer · ${escapeHtml(plan.days)} days total` : ''}</span>
      <div data-plan-benefits>${benefits}</div>
      <button class="btn-primary plan-join-btn" type="button" data-plan-id="${escapeHtml(plan.id)}">Apply Now <svg class="icon" aria-hidden="true"><use href="#i-arrow"></use></svg></button>
    </article>`;
  }).join('');
  observeReveals(grid);
}

function selectPlan(plan) {
  const selected = $('#applicationPlanId');
  const summary = $('#applicationSelectedPlan');
  if (selected) selected.value = plan.id;
  if (summary) summary.textContent = `${plan.name} · ${plan.days} days validity · ₹${formatMoney(plan.price)}`;
  const select = $('#enquiryPlan');
  if (select && Array.from(select.options).some((option) => option.value === plan.id)) {
    select.value = plan.id;
  }
  const formSection = $('#membershipApplication');
  if (formSection) formSection.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
  window.setTimeout(() => {
    const nameInput = $('#membershipApplicationForm [name="name"]');
    if (nameInput) nameInput.focus({ preventScroll: true });
  }, reducedMotion ? 0 : 700);
}

function renderTrainers() {
  const section = $('#trainers');
  const grid = $('#trainersGrid');
  if (!section || !grid) return;
  const items = state.site.trainers || [];
  if (!items.length) {
    section.hidden = true;
    grid.innerHTML = '';
    return;
  }
  section.hidden = false;
  grid.innerHTML = items.map((trainer, index) => {
    const imageUrl = safeAssetUrl(trainer.imageUrl);
    const media = imageUrl
      ? `<img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(trainer.name)}" loading="lazy" decoding="async">`
      : `<span class="trainer-card__monogram" aria-hidden="true">${escapeHtml(initials(trainer.name))}</span>`;
    return `<article class="trainer-card reveal" style="--reveal-delay:${Math.min(index, 5) * 70}ms">
      <div class="trainer-card__media">${media}</div>
      <div class="trainer-card__body">
        <h3 class="trainer-card__name">${escapeHtml(trainer.name)}</h3>
        <p class="trainer-card__role">${escapeHtml(trainer.role)}</p>
        <p class="trainer-card__bio">${escapeHtml(trainer.bio)}</p>
      </div>
    </article>`;
  }).join('');
  observeReveals(section);
}

function renderGallery() {
  const grid = $('#galleryGrid');
  const empty = $('#galleryEmpty');
  if (!grid || !empty) return;

  state.gallery = (state.site.gallery || []).filter((item) => safeAssetUrl(item.imageUrl));
  if (!state.gallery.length) {
    grid.hidden = true;
    grid.innerHTML = '';
    empty.hidden = false;
    return;
  }

  grid.hidden = false;
  empty.hidden = true;
  grid.dataset.count = String(Math.min(3, state.gallery.length));
  grid.innerHTML = state.gallery.map((item, index) => {
    const imageUrl = safeAssetUrl(item.imageUrl);
    const caption = item.caption || `Inside IRONX FITNESS CLUB — photo ${index + 1}`;
    return `<button type="button" class="gallery-item reveal" data-index="${index}" style="--reveal-delay:${Math.min(index, 5) * 60}ms" aria-label="View photo: ${escapeHtml(caption)}">
      <img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(item.caption || `IRONX FITNESS CLUB gallery photo ${index + 1}`)}" loading="lazy" decoding="async">
      <span class="gallery-item__zoom" aria-hidden="true"><svg class="icon"><use href="#i-arrow"></use></svg></span>
      ${item.caption ? `<span class="gallery-item__caption">${escapeHtml(item.caption)}</span>` : ''}
    </button>`;
  }).join('');
  observeReveals(grid);
}

function initLightbox() {
  const dialog = $('#galleryDialog');
  const image = $('#lightboxImage');
  const caption = $('#lightboxCaption');
  const counter = $('#lightboxCounter');
  const closeBtn = $('#lightboxClose');
  const prevBtn = $('#lightboxPrev');
  const nextBtn = $('#lightboxNext');
  const grid = $('#galleryGrid');
  if (!dialog || !image || !caption || !counter || !grid) return;

  const update = () => {
    const total = state.gallery.length;
    if (!total) return;
    state.lightboxIndex = ((state.lightboxIndex % total) + total) % total;
    const item = state.gallery[state.lightboxIndex];
    const imageUrl = safeAssetUrl(item.imageUrl);
    image.src = imageUrl;
    image.alt = item.caption || `IRONX FITNESS CLUB gallery photo ${state.lightboxIndex + 1}`;
    caption.textContent = item.caption || 'IRONX FITNESS CLUB';
    counter.textContent = `${state.lightboxIndex + 1} / ${total}`;
    const multiple = total > 1;
    if (prevBtn) prevBtn.hidden = !multiple;
    if (nextBtn) nextBtn.hidden = !multiple;
  };

  const open = (index) => {
    state.lightboxIndex = index;
    update();
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    document.body.classList.add('lightbox-open');
  };

  const close = () => {
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else dialog.removeAttribute('open');
    document.body.classList.remove('lightbox-open');
  };

  grid.addEventListener('click', (event) => {
    const item = event.target.closest('.gallery-item');
    if (!item) return;
    const index = Number(item.dataset.index);
    if (Number.isInteger(index) && index >= 0 && index < state.gallery.length) open(index);
  });

  if (closeBtn) closeBtn.addEventListener('click', close);
  if (prevBtn) prevBtn.addEventListener('click', () => { state.lightboxIndex -= 1; update(); });
  if (nextBtn) nextBtn.addEventListener('click', () => { state.lightboxIndex += 1; update(); });

  dialog.addEventListener('click', (event) => {
    if (event.target === dialog || event.target.classList.contains('lightbox__inner')) close();
  });
  dialog.addEventListener('close', () => document.body.classList.remove('lightbox-open'));
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') { state.lightboxIndex -= 1; update(); }
    else if (event.key === 'ArrowRight') { state.lightboxIndex += 1; update(); }
  });
}

function renderTestimonials() {
  const grid = $('#testimonialsGrid');
  const empty = $('#testimonialsEmpty');
  if (!grid || !empty) return;
  const items = state.site.testimonials || [];
  if (!items.length) {
    grid.hidden = true;
    grid.innerHTML = '';
    empty.hidden = false;
    return;
  }

  grid.hidden = false;
  empty.hidden = true;
  grid.innerHTML = items.map((item, index) => {
    const stars = Array.from({ length: 5 }, (_, starIndex) => (
      `<svg class="icon${starIndex < item.rating ? '' : ' is-empty'}" aria-hidden="true"><use href="#i-star"></use></svg>`
    )).join('');
    return `<article class="testimonial-card reveal" style="--reveal-delay:${Math.min(index, 5) * 70}ms">
      <div class="testimonial-card__top">
        <span class="testimonial-card__quote" aria-hidden="true"><svg class="icon"><use href="#i-quote"></use></svg></span>
        <span class="testimonial-card__stars" role="img" aria-label="${item.rating} out of 5 stars">${stars}</span>
      </div>
      <p class="testimonial-card__message">${escapeHtml(item.message)}</p>
      <footer class="testimonial-card__footer">
        <span class="testimonial-card__avatar" aria-hidden="true">${escapeHtml(initials(item.name))}</span>
        <span>
          <span class="testimonial-card__name">${escapeHtml(item.name)}</span>
          <span class="testimonial-card__label">IRONX member story</span>
        </span>
      </footer>
    </article>`;
  }).join('');
  observeReveals(grid);
}

function renderAll() {
  renderGym();
  renderFacilities();
  renderPlanOptions();
  renderPlans();
  renderTrainers();
  renderGallery();
  renderTestimonials();
}

async function loadPublicData() {
  let data = null;
  let failed = false;
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch('/api/public-site-data', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Request failed with status ${response.status}`);
    data = await response.json();
  } catch (_) {
    failed = true;
  } finally {
    window.clearTimeout(timeoutId);
  }

  if (failed || !data || typeof data !== 'object') {
    state.gym = { ...FALLBACK_GYM, socials: { ...FALLBACK_GYM.socials } };
    state.site = { ...EMPTY_SITE, about: { ...EMPTY_SITE.about } };
    state.plans = null;
  } else {
    state.gym = normalizeClientGym(data.gym);
    state.site = normalizeClientSite(data.site);
    state.plans = normalizeClientPlans(data.plans);
  }
  renderAll();
}

/* --------------------------------------------------------------------------
   Enquiry form
   -------------------------------------------------------------------------- */

const ERROR_IDS = {
  name: 'nameError',
  phone: 'phoneError',
  email: 'emailError',
  planInterest: 'planInterestError',
  message: 'messageError',
  consent: 'consentError',
};

function initEnquiryForm() {
  const form = $('#enquiryForm');
  const formWrap = $('#enquiryFormWrap');
  const successBox = $('#enquirySuccess');
  const successText = $('#enquirySuccessText');
  const resetBtn = $('#enquiryReset');
  const submitBtn = $('#enquirySubmit');
  const formError = $('#formError');
  if (!form || !formWrap || !successBox || !submitBtn || !formError) return;

  const clearFieldError = (field) => {
    const input = form.elements[field];
    const errorEl = document.getElementById(ERROR_IDS[field]);
    if (input && input.closest) {
      const wrapper = input.closest('.form-field');
      if (wrapper) wrapper.classList.remove('has-error');
      input.removeAttribute('aria-invalid');
    }
    if (errorEl) errorEl.textContent = '';
  };

  const setFieldError = (field, message) => {
    if (!(field in ERROR_IDS)) return;
    const input = form.elements[field];
    const errorEl = document.getElementById(ERROR_IDS[field]);
    if (input && input.closest) {
      const wrapper = input.closest('.form-field');
      if (wrapper) wrapper.classList.add('has-error');
      input.setAttribute('aria-invalid', 'true');
    }
    if (errorEl) errorEl.textContent = message;
  };

  const clearAllErrors = () => {
    Object.keys(ERROR_IDS).forEach(clearFieldError);
    formError.textContent = '';
    formError.hidden = true;
  };

  const showFormError = (message) => {
    formError.textContent = message || '';
    formError.hidden = !message;
  };

  const collect = () => {
    const select = form.elements.planInterest;
    const selectedOption = select && select.selectedOptions ? select.selectedOptions[0] : null;
    return {
      name: String(form.elements.name.value || '').trim(),
      phone: String(form.elements.phone.value || '').trim(),
      email: String(form.elements.email.value || '').trim(),
      planInterest: selectedOption && selectedOption.dataset.name ? selectedOption.dataset.name : '',
      planId: select ? select.value : '',
      message: String(form.elements.message.value || '').trim(),
      consent: Boolean(form.elements.consent.checked),
    };
  };

  const validateClient = (payload) => {
    const errors = {};
    const name = payload.name;
    const nameLetters = (name.match(/\p{L}/gu) || []).length;
    if (name.length < 2 || nameLetters < 2) errors.name = 'Please enter your full name.';
    else if (!/^[\p{L}\p{M} .'\-]+$/u.test(name)) errors.name = "Name can contain letters, spaces, apostrophes and hyphens only.";

    const phone = normalizePhoneDigits(payload.phone);
    if (!/^[6-9]\d{9}$/.test(phone)) errors.phone = 'Enter a valid 10-digit Indian mobile number.';

    if (payload.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(payload.email.toLowerCase())) {
      errors.email = 'Enter a valid email address or leave this field blank.';
    }
    if (payload.message.length < 5) errors.message = 'Please tell us a little about what you are looking for.';
    if (!payload.consent) errors.consent = 'Please agree to be contacted about your enquiry.';
    return errors;
  };

  const setSubmitting = (busy) => {
    state.submitting = busy;
    submitBtn.disabled = busy;
    submitBtn.classList.toggle('is-loading', busy);
    submitBtn.setAttribute('aria-busy', String(busy));
    const label = submitBtn.querySelector('.enquiry-submit__label');
    if (label) label.textContent = busy ? 'Sending…' : 'Send Enquiry';
  };

  const showSuccess = (message) => {
    if (successText) successText.textContent = message || 'Thank you! Your enquiry has been received. Our team at IRONX FITNESS CLUB will contact you soon.';
    formWrap.hidden = true;
    successBox.hidden = false;
    successBox.setAttribute('tabindex', '-1');
    successBox.focus({ preventScroll: true });
    successBox.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'nearest' });
  };

  const resetForm = () => {
    form.reset();
    clearAllErrors();
    state.formStartedAt = Date.now();
    successBox.hidden = true;
    formWrap.hidden = false;
    const nameInput = form.elements.name;
    if (nameInput) nameInput.focus({ preventScroll: true });
  };

  Object.keys(ERROR_IDS).forEach((field) => {
    const input = form.elements[field];
    if (!input) return;
    const eventName = input.type === 'checkbox' || input.tagName === 'SELECT' ? 'change' : 'input';
    input.addEventListener(eventName, () => clearFieldError(field));
  });

  if (resetBtn) resetBtn.addEventListener('click', resetForm);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.submitting) return;
    clearAllErrors();

    const payload = collect();
    const errors = validateClient(payload);
    const errorKeys = Object.keys(errors);
    if (errorKeys.length) {
      errorKeys.forEach((field) => setFieldError(field, errors[field]));
      const first = form.elements[errorKeys[0]];
      if (first && typeof first.focus === 'function') first.focus();
      return;
    }

    const requestBody = {
      name: payload.name,
      phone: payload.phone,
      email: payload.email,
      planInterest: payload.planInterest,
      message: payload.message,
      consent: payload.consent,
      website: String(form.elements.website.value || ''),
      formStartedAt: state.formStartedAt,
    };

    setSubmitting(true);
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 15000);

    try {
      const response = await fetch('/api/submit-public-lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      let data = null;
      try {
        data = await response.json();
      } catch (_) {
        data = null;
      }

      if (response.ok && data && data.ok) {
        showSuccess(asString(data.message));
        return;
      }

      if (response.status === 422 && data && data.fields && typeof data.fields === 'object') {
        const fieldEntries = Object.entries(data.fields);
        let firstInvalid = null;
        let hadFieldError = false;

        fieldEntries.forEach(([field, message]) => {
          if (field === 'form') {
            showFormError(String(message));
            return;
          }
          if (field in ERROR_IDS) {
            setFieldError(field, String(message));
            hadFieldError = true;
            if (!firstInvalid) firstInvalid = form.elements[field];
          }
        });

        if (data.fields.form) state.formStartedAt = Date.now();
        if (!hadFieldError && !data.fields.form) {
          showFormError(asString(data.error) || 'Please check your details and try again.');
        }
        if (firstInvalid && typeof firstInvalid.focus === 'function') firstInvalid.focus();
        return;
      }

      const safeMessage = data && typeof data.error === 'string' && response.status < 500
        ? data.error
        : (response.status === 429
          ? 'Too many enquiries right now. Please try again in a little while or call us directly.'
          : `We could not send your enquiry right now. Please try again shortly or call us on ${formatPhoneDisplay(state.gym.phone) || state.gym.phone}.`);
      showFormError(safeMessage);
    } catch (_) {
      showFormError(`We could not reach the server. Please check your connection and try again, or call us on ${formatPhoneDisplay(state.gym.phone) || state.gym.phone}.`);
    } finally {
      window.clearTimeout(timeoutId);
      setSubmitting(false);
    }
  });

  window.addEventListener('pageshow', (event) => {
    if (event.persisted) state.formStartedAt = Date.now();
  });
}

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */

function init() {
  initNavigation();
  initLightbox();
  initEnquiryForm();

  const applicationForm = $('#membershipApplicationForm');
  if (applicationForm) {
    const message = $('#applicationMessage');
    const paymentPreference = applicationForm.elements.paymentPreference;
    const joiningDate = applicationForm.elements.joiningDate;
    if (joiningDate && !joiningDate.value) {
      const localToday = new Date();
      joiningDate.value = `${localToday.getFullYear()}-${String(localToday.getMonth() + 1).padStart(2, '0')}-${String(localToday.getDate()).padStart(2, '0')}`;
    }
    paymentPreference.addEventListener('change', () => { $('#applicationUpi').hidden = paymentPreference.value !== 'UPI'; });
    applicationForm.addEventListener('reset', (event) => {
      if (!window.confirm('Clear the membership application?')) event.preventDefault();
      else window.setTimeout(() => { $('#applicationPlanId').value = ''; $('#applicationSelectedPlan').textContent = 'Choose a plan above to begin.'; }, 0);
    });
    applicationForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const submit = applicationForm.querySelector('[type="submit"]');
      const body = Object.fromEntries(new FormData(applicationForm).entries());
      body.termsAccepted = applicationForm.elements.termsAccepted.checked;
      body.whatsappConsent = applicationForm.elements.whatsappConsent.checked;
      body.whatsappMarketingConsent = applicationForm.elements.whatsappMarketingConsent.checked;
      body.claimedAmount = Number(body.claimedAmount) || 0;
      if (!body.planId) { message.textContent = 'Choose a current membership plan first.'; message.hidden = false; return; }
      submit.disabled = true; submit.textContent = 'Submitting…'; message.hidden = true;
      try {
        const response = await fetch('/api/submit-membership-application', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || 'Could not submit the application.');
        message.className = 'form-message form-message--success';
        message.textContent = `Application received. Reference: ${result.applicationId}. The owner must review and approve it before membership starts.`;
        message.hidden = false;
        applicationForm.elements.name.value = ''; applicationForm.elements.phone.value = ''; applicationForm.elements.whatsapp.value = '';
        applicationForm.elements.email.value = ''; applicationForm.elements.joiningDate.value = '';
        applicationForm.elements.claimedAmount.value = ''; applicationForm.elements.utr.value = '';
        applicationForm.elements.paymentDate.value = ''; applicationForm.elements.notes.value = '';
        applicationForm.elements.termsAccepted.checked = false; applicationForm.elements.whatsappConsent.checked = false; applicationForm.elements.whatsappMarketingConsent.checked = false;
      } catch (err) { message.className = 'form-message form-message--error'; message.textContent = err.message || 'Could not submit. Please contact the gym.'; message.hidden = false; }
      finally { submit.disabled = false; submit.textContent = 'Submit Application'; }
    });
  }

  const plansGrid = $('#plansGrid');
  if (plansGrid) {
    plansGrid.addEventListener('change', (event) => {
      const select = event.target.closest('.plan-card__option');
      if (!select) return;
      const plan = state.plans.find((item) => item.id === select.value);
      const card = select.closest('[data-plan-card]');
      if (!plan || !card) return;
      card.querySelector('[data-plan-name]').textContent = plan.name;
      card.querySelector('[data-plan-price]').textContent = formatMoney(plan.price);
      card.querySelector('[data-plan-validity]').textContent = `${plan.days} days validity`;
      const badge = card.querySelector('[data-plan-badge]');
      badge.hidden = !(plan.promotionEnabled || plan.popular);
      badge.textContent = plan.promotionEnabled ? 'Bonus validity' : 'Popular';
      const offerNote = card.querySelector('[data-plan-offer]');
      offerNote.hidden = !plan.promotionEnabled;
      offerNote.textContent = plan.promotionEnabled ? `Offer · ${plan.days} days total` : '';
      const benefits = card.querySelector('[data-plan-benefits]');
      benefits.innerHTML = plan.benefits.length
        ? `<ul class="plan-card__benefits">${plan.benefits.map((benefit) => `<li><svg class="icon" aria-hidden="true"><use href="#i-check"></use></svg><span>${escapeHtml(benefit)}</span></li>`).join('')}</ul>`
        : '<div class="plan-card__benefits plan-card__benefits--empty" aria-hidden="true"></div>';
      card.querySelector('.plan-join-btn').dataset.planId = plan.id;
    });
    plansGrid.addEventListener('click', (event) => {
      if (event.target.closest('.plans-retry')) { loadPublicData(); return; }
    });
    plansGrid.addEventListener('click', (event) => {
      const button = event.target.closest('.plan-join-btn');
      if (!button || !Array.isArray(state.plans)) return;
      const plan = state.plans.find((item) => item.id === button.dataset.planId);
      if (plan) selectPlan(plan);
    });
  }

  observeReveals(document);
  loadPublicData();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}
