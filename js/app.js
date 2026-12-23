/* IRONX FITNESS CLUB — Owner dashboard (Firebase compat SDK, ES module) */
import { firebaseConfig } from './firebase-config.js';
import {
  todayInIst,
  addDaysIso,
  calculateExpiryDate,
  daysRemaining,
  deriveMemberStatus,
  deriveMembershipStatus,
  computePaymentStatus,
  suggestRenewalStartDate,
} from './membership.js';
import * as Finance from './finance.js';

const IST_TZ = 'Asia/Kolkata';
const LOGIN_URL = '/owner-login';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const content = () => $('#content');

let auth = null;
let db = null;
let currentView = 'dashboard';
let shellReady = false;
let lastFocusedEl = null;
let ownerDenied = false;

/* --------------------------------------------------------------------------
   Safe output + formatting helpers
   -------------------------------------------------------------------------- */

const ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape a value for HTML text or a quoted attribute. */
function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch]);
}

/** Escape text and keep line breaks inside HTML. */
function escLines(value) {
  return esc(value).replace(/\r?\n/g, '<br>');
}

function memberInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] || 'M').slice(0, 2)).toUpperCase();
}

/** Allow only http(s) URLs or root-relative paths (for href/src attributes). */
function safeUrl(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw || raw.length > 1500) return '';
  if (/^\/(?!\/)/.test(raw)) return raw.replace(/["'<>\\\s]/g, '');
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    if (url.username || url.password) return '';
    return url.href;
  } catch (_) {
    return '';
  }
}

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanMultiline(value, max) {
  return String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function optionList(values, selected) {
  return values
    .map((value) => `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(value)}</option>`)
    .join('');
}

function money(n) { return '₹' + Number(n || 0).toLocaleString('en-IN'); }

/** Today's date (YYYY-MM-DD) in the gym's timezone (Asia/Kolkata). */
function today() {
  return todayInIst(new Date());
}

function currentMonth() { return today().slice(0, 7); }

/** Random request key used to make membership/payment writes idempotent. */
function randomKey() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (_) { /* fall through */ }
  return 'k' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}

/** Format a date-only string (DD-MM-YYYY) or an ISO timestamp (in IST). */
function fmtDate(value) {
  if (!value) return '';
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s.slice(8, 10)}-${s.slice(5, 7)}-${s.slice(0, 4)}`;
  const d = new Date(s);
  if (isNaN(d)) return s;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const map = {};
  parts.forEach((part) => { map[part.type] = part.value; });
  return `${map.day}-${map.month}-${map.year}`;
}

/** Format an ISO timestamp as DD-MM-YYYY, hh:mm am/pm in IST. */
function fmtDateTime(value) {
  if (!value) return '';
  const d = new Date(value);
  if (isNaN(d)) return String(value);
  const time = new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TZ, hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(d);
  return `${fmtDate(value)}, ${time}`;
}

function memberStatusBadge(member) {
  const status = member.membershipStatus || Finance.deriveLifecycleStatus({
    startDate: member.startDate,
    expiryDate: member.expiryDate,
    inactive: Finance.isInactiveMember(member),
    today: today(),
  });
  return statusBadge(status);
}

function statusBadge(status) {
  const cls = String(status || 'Inactive').toLowerCase().replace(/\s+/g, '-');
  return `<span class="badge badge--${esc(cls)}">${esc(status)}</span>`;
}

function paymentStatusBadge(status) {
  const key = Finance.paymentStatusKey(status);
  const label = Finance.paymentStatusLabel(status);
  return `<span class="badge badge--${esc(key.toLowerCase())}">${esc(label)}</span>`;
}

/** Call an owner-only Netlify Function with the current Firebase ID token. */
async function authorizedPost(path, payload, options = {}) {
  const user = auth && auth.currentUser;
  if (!user) {
    const err = new Error('Your session has expired. Please sign in again.');
    err.status = 401;
    err.code = 'NOT_SIGNED_IN';
    throw err;
  }
  const token = await user.getIdToken(options.refresh === true);
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify(payload || {}),
    });
  } catch (_) {
    const err = new Error('Network error. Check your internet connection and try again.');
    err.status = 0;
    err.code = 'NETWORK_ERROR';
    throw err;
  }
  let data = {};
  try { data = await res.json(); } catch (_) { data = {}; }
  if (!res.ok) {
    const err = new Error(data && data.error ? String(data.error) : 'The request could not be completed.');
    err.status = res.status;
    err.code = data && data.code ? String(data.code) : `HTTP_${res.status}`;
    if (data && data.fields) err.fields = data.fields;
    if (data && data.minStartDate) err.minStartDate = data.minStartDate;
    if (data && Number.isFinite(Number(data.currentPrice))) err.currentPrice = Number(data.currentPrice);
    if (data && data.details) err.details = data.details;
    throw err;
  }
  return data;
}

function friendlyError(err, fallback) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (err && typeof err.status === 'number' && err.status > 0) {
    if (err.status === 401) return 'Your session has expired. Please sign in again.';
    if (err.status === 403) {
      if (['TEST_RECIPIENT_NOT_ALLOWED', 'NO_WHATSAPP_CONSENT', 'NO_MARKETING_CONSENT'].includes(code) && err.message) return err.message;
      return 'Owner access is required to do that.';
    }
    if (err.status === 429) return 'Too many requests. Please wait a moment and try again.';
    if (err.message) return err.message;
  }
  if (code === 'permission-denied') return 'Your account does not have permission to do that.';
  if (code === 'unauthenticated') return 'Your session has expired. Please sign in again.';
  if (code === 'unavailable' || code === 'failed-precondition' || code === 'deadline-exceeded') {
    return 'The service is temporarily unavailable. Check your connection and try again.';
  }
  return fallback || 'Something went wrong. Please try again.';
}

function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = String(message == null ? '' : message);
  el.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => el.classList.remove('show'), 3400);
}

/* --------------------------------------------------------------------------
   Modal helpers
   -------------------------------------------------------------------------- */

function showModal(html, options = {}) {
  const modal = $('#modal');
  const body = $('#modalBody');
  if (!modal || !body) return;
  const card = modal.querySelector('.modal-content');
  if (card) {
    card.classList.remove('modal-content--renewal', 'modal-content--due', 'modal-content--receipt', 'modal-content--wide');
    if (options.size) card.classList.add(`modal-content--${options.size}`);
  }
  lastFocusedEl = document.activeElement;
  body.innerHTML = html;
  modal.classList.toggle('modal--member', html.includes('id="memberForm"'));
  modal.classList.toggle('modal--payment', html.includes('id="payForm"'));
  modal.classList.remove('hidden');
  const first = body.querySelector('input:not([type="hidden"]), select, textarea, button');
  if (first && typeof first.focus === 'function') {
    try { first.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
  }
}

function closeModal() {
  const modal = $('#modal');
  const body = $('#modalBody');
  if (!modal || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  modal.classList.remove('modal--member', 'modal--payment');
  const card = modal.querySelector('.modal-content');
  if (card) card.classList.remove('modal-content--renewal', 'modal-content--due', 'modal-content--receipt', 'modal-content--wide');
  if (body) body.innerHTML = '';
  if (lastFocusedEl && document.contains(lastFocusedEl) && typeof lastFocusedEl.focus === 'function') {
    try { lastFocusedEl.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
  }
  lastFocusedEl = null;
}

/** Delegate clicks on buttons carrying data-action + data-id inside root. */
function bindActions(root, handler) {
  if (!root) return;
  root.onclick = async (event) => {
    const btn = event.target.closest('button[data-action]');
    if (!btn || btn.disabled || !root.contains(btn)) return;
    try {
      await handler(btn.dataset.action, btn.dataset.id, btn);
    } catch (err) {
      console.error('Dashboard action failed:', btn.dataset.action, err && err.code);
      toast(friendlyError(err, 'Action failed. Please try again.'));
    }
  };
}

/* --------------------------------------------------------------------------
   Mobile menu + shell
   -------------------------------------------------------------------------- */

function setMenu(open) {
  const sidebar = $('#sidebar');
  const toggle = $('#menuToggle');
  if (!sidebar || !toggle) return;
  sidebar.classList.toggle('open', Boolean(open));
  toggle.setAttribute('aria-expanded', String(Boolean(open)));
  toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
}

function bindShell() {
  const modalClose = $('#modalClose');
  if (modalClose) modalClose.addEventListener('click', closeModal);
  const modal = $('#modal');
  if (modal) {
    modal.addEventListener('click', (event) => { if (event.target === modal) closeModal(); });
  }
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && modal && !modal.classList.contains('hidden')) closeModal();
  });

  const logoutBtn = $('#logoutBtn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      logoutBtn.disabled = true;
      try { await auth.signOut(); } catch (_) { /* redirect anyway */ }
      window.location.replace(LOGIN_URL);
    });
  }

  const menuToggle = $('#menuToggle');
  if (menuToggle) {
    menuToggle.addEventListener('click', () => {
      const sidebar = $('#sidebar');
      setMenu(!(sidebar && sidebar.classList.contains('open')));
    });
  }
  const mobileQuery = window.matchMedia('(min-width: 769px)');
  const onWide = (event) => { if (event.matches) setMenu(false); };
  if (typeof mobileQuery.addEventListener === 'function') mobileQuery.addEventListener('change', onWide);
  else if (typeof mobileQuery.addListener === 'function') mobileQuery.addListener(onWide);

  $$('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setMenu(false);
      loadView(btn.dataset.view);
    });
  });
  $('#notificationBtn')?.addEventListener('click', () => loadView('applications'));
  $('#ownerMenu')?.addEventListener('click', () => {
    const user = auth.currentUser;
    showModal(`<h3>Owner profile</h3><p>${esc(user?.email || 'Owner')}</p><div class="modal-actions"><button type="button" class="btn btn-outline" id="profileLogout">Logout</button><button type="button" class="btn btn-gold" id="profileClose">Close</button></div>`);
    $('#profileLogout').onclick = () => $('#logoutBtn')?.click(); $('#profileClose').onclick = closeModal;
  });
  let searchTimer = null;
  $('#globalSearch')?.addEventListener('input', (event) => {
    clearTimeout(searchTimer);
    const query = String(event.target.value || '').trim();
    const resultBox = $('#globalSearchResults');
    if (!resultBox) return;
    if (query.length < 2) { resultBox.hidden = true; return; }
    searchTimer = setTimeout(async () => {
      try {
        const [nameSnap, idSnap, phoneSnap, receiptSnap] = await Promise.all([
          db.collection('members').orderBy('name').startAt(query).endAt(`${query}\uf8ff`).limit(5).get(),
          db.collection('members').where('memberId', '==', query.toUpperCase()).limit(3).get(),
          db.collection('members').where('phone', '==', query).limit(3).get(),
          db.collection('payments').where('receiptNo', '==', query).limit(3).get(),
        ]);
        const unique = new Map();
        [...nameSnap.docs, ...idSnap.docs, ...phoneSnap.docs].forEach((d) => unique.set(d.id, { id: d.id, ...d.data() }));
        const memberResults = [...unique.values()].slice(0, 6);
        resultBox.innerHTML = `${memberResults.map((m) => `<button type="button" data-search-member="${esc(m.id)}"><b>${esc(m.name)}</b><small>${esc(m.memberId)} · ${esc(m.phone)}</small></button>`).join('')}${receiptSnap.docs.map((d) => `<button type="button" data-search-payment="${esc(d.id)}"><b>Receipt ${esc(d.data().receiptNo)}</b><small>${esc(d.data().memberName || '')} · ${esc(money(d.data().amount))}</small></button>`).join('')}${!memberResults.length && !receiptSnap.size ? '<p>No matching members or receipts.</p>' : ''}`;
        resultBox.hidden = false;
        resultBox.querySelectorAll('[data-search-member]').forEach((btn) => btn.onclick = () => { resultBox.hidden = true; viewMember(btn.dataset.searchMember); });
        resultBox.querySelectorAll('[data-search-payment]').forEach((btn) => btn.onclick = () => { resultBox.hidden = true; loadView('payments'); });
      } catch (_) { resultBox.innerHTML = '<p>Search unavailable. Try again.</p>'; resultBox.hidden = false; }
    }, 250);
  });
  document.addEventListener('click', (event) => { if (!event.target.closest('.global-search-wrap')) { const box = $('#globalSearchResults'); if (box) box.hidden = true; } });
}

/* --------------------------------------------------------------------------
   Auth guard + view routing
   -------------------------------------------------------------------------- */

function bindAuth() {
  auth.onAuthStateChanged(async (user) => {
    const loader = $('#authLoader');
    const shell = $('#appShell');
    if (!user) {
      if (shell) shell.classList.remove('active');
      if (loader) loader.hidden = false;
      window.location.replace(ownerDenied ? `${LOGIN_URL}?error=not-owner` : LOGIN_URL);
      return;
    }

    // Verify the server-signed owner claim before loading any gym data.
    let owner = false;
    try {
      const tokenResult = await user.getIdTokenResult(true);
      owner = Boolean(tokenResult && tokenResult.claims && tokenResult.claims.owner === true);
    } catch (err) {
      console.error('Token claim check failed:', err && err.code);
    }
    if (!owner) {
      ownerDenied = true;
      if (shell) shell.classList.remove('active');
      if (loader) loader.hidden = false;
      const text = $('#authLoaderText');
      if (text) text.textContent = 'This account is not authorised for owner access.';
      try { await auth.signOut(); } catch (_) { /* ignore */ }
      window.location.replace(`${LOGIN_URL}?error=not-owner`);
      return;
    }

    if (loader) loader.hidden = true;
    if (shell) shell.classList.add('active');
    const userInfo = $('#userInfo');
    if (userInfo) userInfo.textContent = user.email || 'Signed in';
    const ownerAvatar = $('#ownerAvatar');
    if (ownerAvatar) ownerAvatar.textContent = String(user.displayName || user.email || 'O').trim().slice(0, 1).toUpperCase();
    mountOwnerAssistant();
    if (!shellReady) {
      shellReady = true;
      loadView('dashboard');
    }
  }, (err) => {
    const text = $('#authLoaderText');
    if (text) text.textContent = 'We could not verify your session. Check your connection and reload the page.';
    const spinner = $('.auth-loader__spinner');
    if (spinner) spinner.hidden = true;
    console.error('Auth state error:', err && err.code);
  });
}

let ownerAssistantMounted = false;
function mountOwnerAssistant() {
  if (ownerAssistantMounted || !document.body) return;
  ownerAssistantMounted = true;
  const root = document.createElement('section');
  root.id = 'ownerAssistant';
  root.className = 'owner-assistant';
  root.innerHTML = `<button type="button" class="owner-assistant-launch" id="ownerAssistantLaunch" aria-label="Open IRONX AI Assistant">✣ <span>AI Assistant</span></button>
    <div class="owner-assistant-panel" id="ownerAssistantPanel" hidden>
      <header><div><strong>☷ &nbsp;IRONX AI Assistant</strong><small>Owner Business Assistant</small></div><button type="button" id="ownerAssistantClose" aria-label="Close assistant">×</button></header>
      <div class="owner-assistant-messages" id="ownerAssistantMessages" aria-live="polite"><div class="owner-assistant-bubble assistant">Hello! I can help you manage your gym, track pending payments, analyze revenue and monitor memberships.<br><br>What would you like to know?</div><small>Suggested questions</small><div class="owner-assistant-suggestions">${['Who has pending payments?','Which memberships expire this week?','How much did we earn this month?','Show staff salary expenses','Compare monthly member growth','What is our net income?'].map((q) => `<button type="button" data-owner-question="${esc(q)}">♧ &nbsp;${esc(q)} <span>›</span></button>`).join('')}</div></div>
      <div class="owner-assistant-footer"><button type="button" id="ownerAssistantClear" class="owner-assistant-clear">Clear chat</button><form id="ownerAssistantForm"><input id="ownerAssistantInput" placeholder="Ask about your gym…" maxlength="1000" autocomplete="off"><button type="submit" aria-label="Send question">➤</button></form></div>
    </div>`;
  document.body.appendChild(root);
  const panel = $('#ownerAssistantPanel'); const messages = $('#ownerAssistantMessages'); const input = $('#ownerAssistantInput'); const form = $('#ownerAssistantForm'); let busy = false;
  const open = () => { panel.hidden = false; $('#ownerAssistantLaunch').hidden = true; input.focus(); };
  const close = () => { panel.hidden = true; $('#ownerAssistantLaunch').hidden = false; };
  $('#ownerAssistantLaunch').addEventListener('click', open); $('#ownerAssistantClose').addEventListener('click', close);
  const append = (text, role) => { const bubble = document.createElement('div'); bubble.className = `owner-assistant-bubble ${role}`; bubble.textContent = text; messages.appendChild(bubble); messages.scrollTop = messages.scrollHeight; return bubble; };
  const send = async (question) => {
    const text = String(question || '').trim(); if (!text || busy) return;
    open(); append(text, 'owner'); input.value = ''; busy = true;
    const loading = append('Checking verified gym records…', 'assistant loading');
    form.querySelector('button').disabled = true;
    try { const data = await authorizedPost('/api/ai-chat', { mode: 'owner', message: text }, { refresh: true }); loading.textContent = String(data.reply || 'No reply was returned.'); }
    catch (err) { loading.textContent = friendlyError(err, 'The owner assistant is unavailable. Check Firebase and OpenAI setup, then retry.'); }
    finally { busy = false; form.querySelector('button').disabled = false; input.focus(); }
  };
  form.addEventListener('submit', (event) => { event.preventDefault(); send(input.value); });
  root.querySelectorAll('[data-owner-question]').forEach((button) => button.addEventListener('click', () => send(button.dataset.ownerQuestion)));
  $('#ownerAssistantClear').addEventListener('click', () => { messages.innerHTML = '<div class="owner-assistant-bubble assistant">Conversation cleared. Your next question will retrieve fresh data from Firestore.</div>'; });
}

const VIEW_TITLES = {
  dashboard: 'Dashboard',
  members: 'Members',
  leads: 'Leads & Enquiries',
  plans: 'Membership Plans',
  website: 'Website Content',
  payments: 'Payments',
  attendance: 'Attendance',
  dailyregister: 'Daily Register',
  expenses: 'Expenses',
  staff: 'Staff & Salary',
  reports: 'Reports',
  settings: 'Gym Info',
};

function loadView(view) {
  currentView = view;
  $$('.nav-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === view));
  const title = $('#viewTitle');
  if (title) title.textContent = VIEW_TITLES[view] || view;
  renderView(view);
}

async function renderView(view) {
  const c = $('#content');
  if (!c) return;
  c.innerHTML = '<p class="loading-note">Loading…</p>';
  try {
    switch (view) {
      case 'dashboard': await renderDashboard(); break;
      case 'members': await renderMembers(); break;
      case 'applications': await renderApplications(); break;
      case 'communications': await renderCommunications(); break;
      case 'leads': await renderLeads(); break;
      case 'plans': await renderPlans(); break;
      case 'website': await renderWebsite(); break;
      case 'payments': await renderPayments(); break;
      case 'attendance': await renderAttendance(); break;
      case 'dailyregister': await renderDailyRegister(); break;
      case 'expenses': await renderExpenses(); break;
      case 'staff': await renderStaff(); break;
      case 'reports': await renderReports(); break;
      case 'settings': await renderSettings(); break;
      default: c.innerHTML = '<div class="card"><h3>Page not found</h3><p>Choose a section from the menu.</p></div>';
    }
  } catch (err) {
    console.error('View render failed:', view, err && err.code);
    c.innerHTML = `<div class="card">
      <h3>Could not load this page</h3>
      <p class="error-text">${esc(friendlyError(err, 'Something went wrong while loading data. Check your connection and try again.'))}</p>
      <button class="btn btn-gold" id="retryViewBtn" type="button" style="max-width:220px;margin-top:10px">Try again</button>
    </div>`;
    const retry = $('#retryViewBtn');
    if (retry) retry.addEventListener('click', () => renderView(view));
  }
}

/* --------------------------------------------------------------------------
   Canonical financial ledger (single source of truth for every module)
   -------------------------------------------------------------------------- */

let ledgerCache = null;
let reportCache = null;

function invalidateLedger() {
  ledgerCache = null;
  reportCache = null;
}

/**
 * Load members, periods, payments and audited adjustments and join them with
 * the canonical finance engine (`js/finance.js`). Every view uses this ledger
 * so pending balances, statuses, dates and receipts always agree.
 */
async function loadLedger({ fresh = true } = {}) {
  if (!fresh && ledgerCache) return ledgerCache;
  const [membersSnap, periodsSnap, paymentsSnap, adjustmentsSnap] = await Promise.all([
    db.collection('members').get(),
    db.collection('membershipPeriods').get(),
    db.collection('payments').get(),
    db.collection('membershipAdjustments').get().catch(() => ({ docs: [] })),
  ]);
  const ledger = Finance.buildFinancialLedger({
    members: membersSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
    periods: periodsSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
    payments: paymentsSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
    adjustments: adjustmentsSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
    today: today(),
  });
  ledgerCache = ledger;
  return ledger;
}

function periodsForMember(ledger, memberDocId) {
  return (ledger.periods || []).filter((p) => p.memberDocId === memberDocId && p.lifecycleStatus !== 'Cancelled');
}

function memberOutstandingForRenewal(member) {
  return member && member.finance ? member.finance.due : 0;
}

function currentMemberIdFor(memberDocId, fallback = '') {
  const member = ledgerCache && ledgerCache.memberMap ? ledgerCache.memberMap.get(memberDocId) : null;
  return (member && member.memberId) || fallback || '';
}

function currentMemberNameFor(memberDocId, fallback = '') {
  const member = ledgerCache && ledgerCache.memberMap ? ledgerCache.memberMap.get(memberDocId) : null;
  return (member && member.name) || fallback || '';
}

async function renderApplications() {
  const snap = await db.collection('membershipApplications').orderBy('createdAt', 'desc').get();
  const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const pending = rows.filter((r) => r.status === 'Pending').length;
  const navCount = $('#applicationsNavCount');
  if (navCount) { navCount.textContent = String(pending); navCount.hidden = pending === 0; }
  content().innerHTML = `<div class="section-toolbar"><div><h3>Membership Applications</h3><p class="field-help">Customer requests remain inactive until approved.</p></div><span class="badge badge--expiring-soon">${pending} pending</span></div>
    <div class="search-bar"><input id="applicationSearch" placeholder="Search name, phone or reference" aria-label="Search applications"><select id="applicationStatus" aria-label="Filter application status"><option value="">All statuses</option><option>Pending</option><option>Approved</option><option>Rejected</option></select></div>
    <div class="card table-scroll"><table id="applicationTable"><thead><tr><th>Reference</th><th>Submitted</th><th>Name</th><th>Phone</th><th>Plan</th><th>Join date</th><th>Payment</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows.length ? rows.map((r) => `<tr data-status="${esc(r.status)}"><td>${esc(r.applicationId)}</td><td>${esc(fmtDate(String(r.createdAt || '').slice(0, 10)))}</td><td>${esc(r.name)}</td><td>${esc(r.phone)}</td><td>${esc(r.planName)} · ${esc(money(r.planPrice))}</td><td>${esc(fmtDate(r.joiningDate))}</td><td>${esc(r.paymentReport?.status || 'Not Paid')}${r.paymentReport?.utr ? `<small> · ${esc(r.paymentReport.utr)}</small>` : ''}</td><td>${statusBadge(r.status)}</td><td><div class="row-actions"><button class="btn btn-sm" type="button" data-app-view="${esc(r.id)}">View</button>${r.paymentReport?.status === 'Verification Pending' ? `<button class="btn btn-sm btn-success" type="button" data-app-action="verify-payment" data-id="${esc(r.id)}">Verify UPI</button><button class="btn btn-sm btn-danger" type="button" data-app-action="reject-payment" data-id="${esc(r.id)}">Reject UPI</button>` : ''}${r.status === 'Pending' ? `<button class="btn btn-sm btn-success" type="button" data-app-action="approve" data-id="${esc(r.id)}">Approve</button><button class="btn btn-sm btn-danger" type="button" data-app-action="reject" data-id="${esc(r.id)}">Reject</button>` : ''}</div></td></tr>`).join('') : '<tr><td colspan="9">No applications received.</td></tr>'}</tbody></table></div>`;
  const filter = () => { const q = ($('#applicationSearch')?.value || '').toLowerCase(); const st = $('#applicationStatus')?.value || ''; $$('#applicationTable tbody tr').forEach((tr) => { tr.hidden = !tr.textContent.toLowerCase().includes(q) || Boolean(st && tr.dataset.status !== st); }); };
  $('#applicationSearch').addEventListener('input', filter); $('#applicationStatus').addEventListener('change', filter);
  content().onclick = async (event) => {
    const viewBtn = event.target.closest('[data-app-view]');
    if (viewBtn) { const r = rows.find((x) => x.id === viewBtn.dataset.appView); if (r) showModal(`<h3>Application ${esc(r.applicationId)}</h3><div class="member-summary">${[['Name',r.name],['Phone',r.phone],['WhatsApp',r.whatsapp],['Email',r.email],['Plan',r.planName],['Price',money(r.planPrice)],['Joining date',fmtDate(r.joiningDate)],['Payment status',r.paymentReport?.status],['Reported amount',money(r.paymentReport?.claimedAmount)],['UTR',r.paymentReport?.utr],['Notes',r.notes]].map(([k,v])=>`<div><span>${esc(k)}</span><strong>${esc(v || '—')}</strong></div>`).join('')}</div>`); return; }
    const actionBtn = event.target.closest('[data-app-action]'); if (!actionBtn) return;
    const decision = actionBtn.dataset.appAction; const row = rows.find((x) => x.id === actionBtn.dataset.id); if (!row) return;
    if (['reject', 'verify-payment', 'reject-payment'].includes(decision) && !confirm(`${decision === 'verify-payment' ? 'Verify the reported UPI payment for' : decision === 'reject-payment' ? 'Reject the reported UPI payment for' : 'Reject'} ${row.applicationId}?`)) return;
    const reason = decision === 'reject' ? (prompt('Optional rejection reason:') || '') : '';
    actionBtn.disabled = true;
    try { const result = await authorizedPost('/api/review-membership-application', { applicationDocId: row.id, decision, reason, idempotencyKey: randomKey() }); invalidateLedger(); toast(decision === 'approve' ? `Approved and registered as ${result.memberId}.` : decision === 'verify-payment' ? 'UPI payment marked verified.' : decision === 'reject-payment' ? 'UPI payment report rejected.' : 'Application rejected.'); await renderApplications(); }
    catch (err) { toast(friendlyError(err, 'Could not review application.')); actionBtn.disabled = false; }
  };
}

async function renderCommunications() {
  let claim;
  if (!auth.currentUser) { content().innerHTML = '<div class="card"><h3>Sign in required</h3><p>Sign in to your owner account to access private WhatsApp communication settings and records.</p></div>'; return; }
  try { claim = await auth.currentUser?.getIdTokenResult(true); }
  catch (_) { content().innerHTML = '<div class="card"><h3>WhatsApp Communications</h3><p>Your sign-in session expired. Sign in again to continue.</p></div>'; return; }
  if (!claim?.claims?.owner) { content().innerHTML = '<div class="card"><h3>Owner access required</h3><p>This account is signed in, but its refreshed Firebase token does not contain the server-issued <code>owner: true</code> claim. Communication records stay private. Ask the project administrator to assign the owner claim, then sign in again.</p></div>'; return; }
  let data;
  try { data = await authorizedPost('/api/communication-admin', { action: 'load' }, { refresh: true }); }
  catch (err) { content().innerHTML = `<div class="card"><h3>WhatsApp Communications could not load</h3><p>${esc(friendlyError(err, 'The secure communications service is unavailable.'))}</p><button class="btn btn-gold" id="commRetry" type="button">Retry</button></div>`; $('#commRetry').onclick = () => renderCommunications(); return; }
  const settings = data.settings; const diag = data.diagnostics || {}; const effectiveMode = data.effectiveMode || settings.mode || 'manual'; const counts = data.counts || {}; const ledger = await loadLedger();
  const members = ledger.members;
  const periods = ledger.periods;
  const todayStr = today(); const jobs = data.jobs || []; const campaigns = data.campaigns || []; const templates = data.templates || [];
  const activeFor = (m) => periods.filter((p) => p.memberDocId === m.id && p.startDate <= todayStr && p.expiryDate >= todayStr).sort((a,b) => b.startDate.localeCompare(a.startDate))[0] || null;
  const expiring = members.filter((m) => { const p = activeFor(m); const days = p ? daysRemaining(p.expiryDate, todayStr) : null; return p && !Finance.isInactiveMember(m) && days >= 0 && days <= 7; });
  const pendingMembers = members.filter((m) => m.finance.due > 0 && !Finance.isInactiveMember(m));
  const acceptedCount = counts.accepted != null ? (counts.accepted + (counts.sent || 0) + (counts.delivered || 0) + (counts.read || 0)) : jobs.filter((j) => j.providerMode === 'cloud' && ['Accepted','Submitted','Sent','Delivered','Read'].includes(j.status)).length;
  const deliveredCount = counts.delivered != null ? ((counts.delivered || 0) + (counts.read || 0)) : jobs.filter((j) => j.providerMode === 'cloud' && ['Delivered','Read'].includes(j.status)).length;
  const scheduledCount = counts.queued != null ? ((counts.queued || 0) + (counts.processing || 0)) : jobs.filter((j) => ['Queued','Processing'].includes(j.status)).length;
  const failedCount = counts.failed != null ? ((counts.failed || 0) + (counts.deliveryUnknown || 0)) : jobs.filter((j) => ['Failed','Delivery Unknown'].includes(j.status)).length;
  const apiStatusLabel = diag.outboundReady ? 'Cloud API Ready' : diag.connectionReady ? 'Connection Ready (Sending Disabled or Template Missing)' : 'Not Configured';
  let activeTab = 'overview';
  const statusBadge = (status) => `<span class="badge badge--${esc(String(status || '').toLowerCase().replace(/\s+/g,'-'))}">${esc(status || '—')}</span>`;
  const typeNames = { welcome:'Welcome', expiry_7d:'7-day expiry reminder', renewal_3d:'3-day renewal reminder', renewal_confirmation:'Renewal confirmation', payment_confirmation:'Payment confirmation', pending_payment:'Pending payment reminder', expired_membership:'Expired membership', promotion:'Promotional offer', test:'Test message' };
  content().innerHTML = `<header class="comm-head"><div><h2><span>◉</span> WhatsApp Communications</h2><p>IRONX FITNESS CLUB · Owner Portal · API: ${esc(apiStatusLabel)} · Test mode: ${diag.testMode ? 'ON' : 'OFF'}</p></div><span class="comm-mode comm-mode--${esc(effectiveMode)}">${esc(effectiveMode)} mode</span></header>
    <div class="comm-kpis"><article><span>Accepted by provider</span><strong class="is-good">${acceptedCount}</strong><small>API accepted ≠ delivered</small></article><article><span>Delivered</span><strong class="is-good">${deliveredCount}</strong><small>Meta webhook confirmed only</small></article><article><span>Scheduled messages</span><strong class="is-warn">${scheduledCount}</strong><small>Queued / processing</small></article><article><span>Failed / unknown</span><strong class="is-bad">${failedCount}</strong><small>Unknown is not auto-retried</small></article><article><span>Expiring within 7 days</span><strong class="is-warn">${expiring.length}</strong><small>Active periods</small></article><article><span>Pending payment members</span><strong class="is-bad">${pendingMembers.length}</strong><small>Owner-triggered reminders</small></article><article><span>Estimated monthly expenditure</span><strong>${esc(money(data.usage?.estimatedSpend || 0))}</strong><small>Configured estimate; not Meta invoice</small></article></div>
    <nav class="comm-tabs" aria-label="WhatsApp communications sections">${[['overview','Overview'],['automation','Automation'],['campaigns','Campaigns'],['templates','Message Templates'],['history','Message History'],['settings','Settings']].map(([id,label])=>`<button type="button" data-comm-tab="${id}" class="${id==='overview'?'active':''}">${label}</button>`).join('')}</nav>
    <section class="comm-panel" data-comm-panel="overview"><div class="comm-grid"><article class="comm-card"><h3>Automated communications</h3>${Object.entries({welcome:'After successful member registration',expiry_7d:'Seven days before expiry',renewal_3d:'Three days before expiry',renewal_confirmation:'After successful renewal',payment_confirmation:'After recorded payment',pending_payment:'Owner-triggered or configured schedule',expired_membership:'Optional after expiry'}).map(([key,label])=>`<div class="comm-toggle-row"><div><strong>${esc(typeNames[key] || key)}</strong><small>${esc(label)}</small></div><span class="comm-switch ${settings.automations?.[key]?'on':''}" aria-label="${settings.automations?.[key]?'Enabled':'Disabled'}"></span></div>`).join('')}</article><article class="comm-card"><h3>Connection &amp; Quick Actions</h3><div class="diagnostic-row"><span>API status</span><strong class="${diag.outboundReady?'is-good':'is-warn'}">${esc(apiStatusLabel)}</strong></div><div class="diagnostic-row"><span>Effective provider mode</span><strong>${esc(effectiveMode)}${diag.providerMode && diag.providerMode !== settings.mode ? ` (env: ${esc(diag.providerMode)})` : ''}</strong></div><div class="diagnostic-row"><span>Test mode</span><strong class="${diag.testMode?'is-warn':''}">${diag.testMode ? `Enabled (${Number(diag.testRecipientCount) || 0} allowlisted)` : 'Disabled'}</strong></div><div class="diagnostic-row"><span>Default template</span><strong>${esc(diag.defaultTemplateName || 'Not set')} (${esc(diag.templateLanguage || 'en_US')})</strong></div><button class="btn comm-wide" id="commQuickTestConn" type="button">Test Connection</button><button class="btn btn-gold comm-wide" data-comm-go="campaigns" type="button">＋ Create Offer Campaign</button><button class="btn comm-wide" data-comm-go="automation" type="button">Send Pending Payment Reminders</button><button class="btn comm-wide" data-comm-go="history" type="button">View Failed Messages (${failedCount})</button><button class="btn comm-wide" data-comm-go="settings" type="button">Cloud Settings &amp; Test Send</button><div id="commQuickTestResult" class="field-help"></div><p class="field-help">Mock and Manual records are not Cloud deliveries. API acceptance does not confirm delivery.</p></article></div><article class="comm-card"><h3>Recent communications</h3>${historyTable(jobs.slice(0,8), members, typeNames, statusBadge)}</article></section>
    <section class="comm-panel" data-comm-panel="automation" hidden><div class="comm-grid"><article class="comm-card"><h3>Automation controls</h3><form id="commAutomationForm">${Object.entries({welcome:'Welcome message',expiry_7d:'Expiry reminder',renewal_3d:'Renewal reminder',renewal_confirmation:'Renewal confirmation',payment_confirmation:'Payment confirmation',pending_payment:'Pending payment reminder',expired_membership:'Expired membership'}).map(([key,label])=>`<label class="comm-control"><input type="checkbox" name="${key}"${settings.automations?.[key]?' checked':''}><span>${label}</span></label>`).join('')}<div class="form-row"><div class="form-group"><label>Reminder days (comma separated)</label><input name="reminderDays" value="${esc(settings.reminderDays.join(','))}" placeholder="7,3"></div><div class="form-group"><label>Send time (IST)</label><input name="sendingTime" type="time" value="${esc(settings.sendingTime)}"></div></div><button class="btn btn-gold" type="submit">Save automation</button></form></article><article class="comm-card"><h3>Pending Payment Reminders</h3><p>Only members with a positive outstanding balance are shown. Each send rechecks consent and current member status.</p><div class="table-scroll"><table><thead><tr><th>Member</th><th>WhatsApp</th><th>Plan</th><th>Fees</th><th>Received</th><th>Pending</th><th>Action</th></tr></thead><tbody>${pendingMembers.length?pendingMembers.map((m)=>`<tr><td>${esc(m.memberId)} · ${esc(m.name)}</td><td>${esc(m.whatsapp || m.phone || '—')}</td><td>${esc(activeFor(m)?.planName || m.finance.displayPlanName || m.plan || '—')}</td><td>${esc(money(m.finance.netFee))}</td><td>${esc(money(m.finance.received))}</td><td>${esc(money(m.finance.due))}</td><td><button class="btn btn-sm" data-wa-member="${esc(m.id)}" data-wa-type="pending_payment" type="button">Prepare</button></td></tr>`).join(''):'<tr><td colspan="7">No members have pending payment balances.</td></tr>'}</tbody></table></div><button class="btn btn-gold" id="sendPendingBatch" type="button" ${pendingMembers.length?'':'disabled'}>Prepare reminders for all eligible members</button></article></div><article class="comm-card"><h3>Expiring memberships · next 7 days</h3><div class="table-scroll"><table><thead><tr><th>Member</th><th>Plan</th><th>Expiry</th><th>Days left</th><th>WhatsApp</th></tr></thead><tbody>${expiring.length?expiring.map((m)=>{const p=activeFor(m);return `<tr><td>${esc(m.name)} (${esc(m.memberId)})</td><td>${esc(p.planName)}</td><td>${esc(fmtDate(p.expiryDate))}</td><td>${daysRemaining(p.expiryDate,todayStr)}</td><td><button class="btn btn-sm" data-wa-member="${esc(m.id)}" data-wa-type="expiry_7d" type="button">Prepare reminder</button></td></tr>`}).join(''):'<tr><td colspan="5">No active memberships expire within seven days.</td></tr>'}</tbody></table></div><p class="field-help">Advance renewals suppress reminders. Netlify runs the scheduler daily at 10:00 AM IST on published deploys; use Run Due Messages for manual catch-up.</p><button class="btn btn-outline" id="runDueMessages" type="button">Run Due Messages</button></article></section>
    <section class="comm-panel" data-comm-panel="campaigns" hidden><div class="comm-grid"><article class="comm-card"><h3>Promotional campaigns</h3><form id="campaignForm"><div class="form-group"><label>Campaign name</label><input name="name" required maxlength="80"></div><div class="form-group"><label>Offer title</label><input name="offerTitle" required maxlength="100"></div><div class="form-row"><div class="form-group"><label>Applicable Firestore plan</label><select name="planId" required><option value="">Select plan</option>${(await db.collection('plans').get()).docs.map(d=>`<option value="${esc(d.id)}">${esc(d.data().name)} — ${esc(money(d.data().price))}</option>`).join('')}</select></div><div class="form-group"><label>Offer price (₹)</label><input name="offerPrice" type="number" min="0" step="0.01" value="0"></div></div><div class="form-row"><div class="form-group"><label>Bonus validity (days)</label><input name="bonusValidityDays" type="number" min="0" max="365" value="0"></div><div class="form-group"><label>Target members</label><select name="audience"><option value="7">Expiring within 7 days</option><option value="3">Expiring within 3 days</option><option value="15">Expiring within 15 days</option><option value="selected">Selected members</option></select></div></div><div class="form-row"><div class="form-group"><label>Offer starts</label><input name="startDate" type="date" value="${esc(todayStr)}" required></div><div class="form-group"><label>Offer expires</label><input name="expiryDate" type="date" required></div></div><div class="form-group"><label>Offer description</label><textarea name="description" maxlength="500"></textarea></div><div id="campaignRecipients" class="comm-recipient-list"></div><div id="campaignPreview" class="comm-preview">Choose campaign details to preview the customer message.</div><button class="btn btn-gold" type="submit">Save Draft Campaign</button></form></article><article class="comm-card"><h3>Drafts and campaigns</h3>${campaigns.length?campaigns.map(c=>`<div class="campaign-row"><div><strong>${esc(c.name)}</strong><small>${esc(c.offerTitle)} · ${esc(c.queuedCount || 0)} queued</small></div>${statusBadge(c.state)}${c.state==='Draft'?`<button class="btn btn-sm btn-gold" data-confirm-campaign="${esc(c.id)}" type="button">Confirm and queue</button>`:''}</div>`).join(''):'<p>No campaigns created yet.</p>'}<p class="field-help">Campaigns require explicit confirmation. Only customers with marketing consent are queued. Mock and Manual modes do not send through Meta.</p></article></div></section>
    <section class="comm-panel" data-comm-panel="templates" hidden><article class="comm-card"><h3>Message templates</h3><form id="templateForm"><div class="form-row"><div class="form-group"><label>Message type</label><select name="type">${Object.entries(typeNames).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select></div><div class="form-group"><label>Template name</label><input name="name" maxlength="80"></div></div><div class="form-row"><div class="form-group"><label>Language</label><input name="language" value="en" maxlength="16"></div><div class="form-group"><label>Meta template mapping</label><input name="metaTemplateName" placeholder="Approved template name"></div></div><div class="form-group"><label>Message body (Mock and Manual)</label><textarea name="body" maxlength="3000" placeholder="Use placeholders like {{name}}, {{plan}}, {{expiryDate}}"></textarea></div><label class="comm-control"><input type="checkbox" name="enabled"> Enabled</label><p class="field-help">Changing this copy does not change a Meta-approved template. Cloud mode uses only server-configured approved templates.</p><div class="comm-preview" id="templatePreview">Preview appears here.</div><button class="btn btn-gold" type="submit">Save Template</button></form><div class="table-scroll"><table><thead><tr><th>Type</th><th>Name</th><th>Language</th><th>Meta mapping</th><th>Approval</th><th>Enabled</th><th>Action</th></tr></thead><tbody>${templates.length?templates.map(t=>`<tr><td>${esc(typeNames[t.type] || t.type)}</td><td>${esc(t.name)}</td><td>${esc(t.language)}</td><td>${esc(t.metaTemplateName || '—')}</td><td>${esc(t.approvalStatus || 'Not configured')}</td><td>${t.enabled?'Yes':'No'}</td><td><button class="btn btn-sm" data-edit-template="${esc(t.id)}" type="button">Edit</button></td></tr>`).join(''):'<tr><td colspan="7">No custom templates saved yet.</td></tr>'}</tbody></table></div></article></section>
    <section class="comm-panel" data-comm-panel="history" hidden><article class="comm-card"><h3>Message History</h3><div class="member-table-toolbar"><input id="commHistorySearch" type="search" placeholder="Search member, ID or message"><select id="commHistoryStatus"><option value="">All statuses</option>${['Queued','Processing','Accepted','Submitted','Sent','Delivered','Read','Failed','Skipped','Cancelled','Simulated','Manual Pending','Manually Sent','Delivery Unknown'].map(x=>`<option>${x}</option>`).join('')}</select><select id="commHistoryMode"><option value="">All modes</option><option>mock</option><option>manual</option><option>cloud</option></select><input id="commHistoryFrom" type="date" aria-label="Messages from date"><input id="commHistoryTo" type="date" aria-label="Messages to date"><select id="commHistoryCampaign"><option value="">All campaigns</option>${campaigns.map(c=>`<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select></div><div id="commHistoryTable">${historyTable(jobs,members,typeNames,statusBadge,true)}</div></article></section>
    <section class="comm-panel" data-comm-panel="settings" hidden><div class="comm-grid"><article class="comm-card"><h3>Communication settings</h3><form id="communicationSettingsForm"><div class="form-group"><label>Provider mode</label><select name="mode"><option value="mock"${settings.mode==='mock'?' selected':''}>Mock (no real messages)</option><option value="manual"${settings.mode==='manual'?' selected':''}>Manual (official wa.me)</option><option value="cloud"${settings.mode==='cloud'?' selected':''}>Cloud API (can incur charges)</option></select></div><label class="comm-control"><input type="checkbox" name="automationEnabled"${settings.automationEnabled?' checked':''}> Master automation switch / authorize Cloud sends</label><div class="form-row"><div class="form-group"><label>Daily message limit</label><input name="dailyLimit" type="number" min="1" max="500" value="${esc(settings.dailyLimit)}"></div><div class="form-group"><label>Monthly estimated budget (₹; 0 = no cap)</label><input name="monthlyBudget" type="number" min="0" step="0.01" value="${esc(settings.monthlyBudget)}"></div></div><div class="form-row"><div class="form-group"><label>Estimated utility cost / message (₹)</label><input name="utilityCost" type="number" min="0" step="0.0001" value="${esc(settings.estimatedCosts.utility ?? '')}"></div><div class="form-group"><label>Estimated marketing cost / message (₹)</label><input name="marketingCost" type="number" min="0" step="0.0001" value="${esc(settings.estimatedCosts.marketing ?? '')}"></div></div><p class="field-help">Estimates are owner configured and do not guarantee Meta invoices. Missing estimates block Cloud sends when a budget cap is set.</p><button class="btn btn-gold" type="submit">Save settings</button></form></article><article class="comm-card"><h3>Cloud API connection diagnostics</h3>${[['Provider enabled (WHATSAPP_ENABLED)', diag.providerEnabled], ['Access token configured', diag.accessTokenConfigured], ['Phone Number ID configured', diag.phoneNumberIdConfigured], ['Business Account ID configured', diag.businessAccountIdConfigured], ['Template configured', diag.templatesConfigured], ['Webhook App Secret configured', diag.appSecretConfigured], ['Webhook Verify Token configured', diag.verifyTokenConfigured], ['Test mode enabled', diag.testMode]].map(([label,value])=>`<div class="diagnostic-row"><span>${esc(label)}</span>${value?'<strong class="is-good">Yes</strong>':'<strong class="is-warn">No</strong>'}</div>`).join('')}<div class="diagnostic-row"><span>Graph API version</span><strong>${esc(diag.graphApiVersion || 'v27.0')}</strong></div><div class="diagnostic-row"><span>Default template</span><strong>${esc(diag.defaultTemplateName || 'Not set')} (${esc(diag.templateLanguage || 'en_US')})</strong></div><div class="diagnostic-row"><span>Allowlisted test recipients</span><strong>${esc((diag.testRecipientsMasked || []).join(', ') || `${Number(diag.testRecipientCount) || 0} configured`)}</strong></div><button class="btn comm-wide" id="commTestConnectionBtn" type="button">Test Connection</button><div id="commTestConnOutput" class="field-help"></div><hr style="border-color:rgba(255,255,255,.08);margin:14px 0"><h4>Send Test Message</h4><form id="commSendTestForm"><div class="form-group"><label>Test recipient mobile (must be allowlisted in test mode)</label><input name="recipient" type="tel" placeholder="9876543210 or +919876543210" required></div><div class="form-row"><div class="form-group"><label>Template name</label><input name="templateName" value="${esc(diag.defaultTemplateName || 'hello_world')}" placeholder="hello_world" required></div><div class="form-group"><label>Language</label><input name="language" value="${esc(diag.templateLanguage || 'en_US')}" placeholder="en_US" required></div></div><button class="btn btn-gold comm-wide" type="submit">Send Test Message</button></form><div id="commSendTestOutput" class="field-help"></div><p class="field-help">Credential values are never returned to the browser. API acceptance is recorded as <strong>Accepted</strong>, not Delivered.</p></article></div></section>`;

  const go = (tab) => { activeTab = tab; content().querySelectorAll('[data-comm-panel]').forEach(p=>p.hidden=p.dataset.commPanel!==tab); content().querySelectorAll('[data-comm-tab]').forEach(b=>b.classList.toggle('active',b.dataset.commTab===tab)); };
  content().querySelectorAll('[data-comm-tab]').forEach(b=>b.addEventListener('click',()=>go(b.dataset.commTab)));
  content().querySelectorAll('[data-comm-go]').forEach(b=>b.addEventListener('click',()=>go(b.dataset.commGo)));
  $('#communicationSettingsForm').addEventListener('submit', async (event) => {
    event.preventDefault(); const fd = new FormData(event.currentTarget); const mode = String(fd.get('mode') || 'manual');
    if (mode === 'cloud' && event.currentTarget.elements.automationEnabled.checked && !confirm('This explicitly authorizes chargeable Cloud API sends. Continue?')) return;
    const payload = { mode, automationEnabled: event.currentTarget.elements.automationEnabled.checked, dailyLimit: Number(fd.get('dailyLimit')), monthlyBudget: Number(fd.get('monthlyBudget')), estimatedCosts: { utility: fd.get('utilityCost') === '' ? null : Number(fd.get('utilityCost')), marketing: fd.get('marketingCost') === '' ? null : Number(fd.get('marketingCost')) } };
    try { await authorizedPost('/api/communication-admin', { action: 'save-settings', settings: payload }); toast('WhatsApp settings saved.'); await renderCommunications(); } catch (err) { toast(friendlyError(err, 'Could not save WhatsApp settings.')); }
  });
  $('#commAutomationForm').addEventListener('submit', async (event) => {
    event.preventDefault(); const fd = new FormData(event.currentTarget); const automations = {}; for (const key of Object.keys(settings.automations)) automations[key] = fd.has(key);
    const reminderDays = String(fd.get('reminderDays') || '').split(',').map(v=>Number(v.trim())).filter(n=>Number.isInteger(n)&&n>=1&&n<=30);
    try { await authorizedPost('/api/communication-admin', { action:'save-settings', settings:{ mode:settings.mode, automationEnabled:settings.automationEnabled, automations, reminderDays, sendingTime:fd.get('sendingTime'), dailyLimit:settings.dailyLimit, monthlyBudget:settings.monthlyBudget, estimatedCosts:settings.estimatedCosts } }); toast('Automation settings saved.'); await renderCommunications(); } catch(err){toast(friendlyError(err,'Could not save automation settings.'));}
  });
  const sendOne = async (memberDocId,type) => { try { const result = await authorizedPost('/api/send-whatsapp',{memberDocId,type,idempotencyKey:randomKey()}); if(result.url) window.open(result.url,'_blank','noopener,noreferrer'); toast(result.mode==='mock'?'Mock message simulated; no customer message sent.':result.mode==='manual'?'WhatsApp opened. Press Send there; delivery is not confirmed.':result.status==='Accepted'||result.status==='Submitted'?'Cloud message accepted by Meta. Delivery is not yet confirmed.':`Message status: ${result.status}`); await renderCommunications(); } catch(err){toast(friendlyError(err,'Could not prepare the WhatsApp message.'));} };
  const runConnectionTest = async (btn, out) => {
    if (btn) btn.disabled = true;
    if (out) out.textContent = 'Checking Meta Graph API connection…';
    try {
      const res = await authorizedPost('/api/communication-admin', { action: 'test-connection' }, { refresh: true });
      const msg = `Connected (${res.graphApiVersion}). Sender: ${res.verifiedName || 'Verified sender'} ${res.displayPhoneNumber ? `(${res.displayPhoneNumber})` : ''}. Quality: ${res.qualityRating || '—'}. Webhook ready: ${res.webhookReady ? 'Yes' : 'No'}.`;
      if (out) out.textContent = msg;
      toast('WhatsApp Cloud API connection succeeded.');
    } catch (err) {
      const msg = friendlyError(err, 'Cloud API connection test failed.');
      if (out) out.textContent = msg;
      toast(msg);
    } finally {
      if (btn) btn.disabled = false;
    }
  };
  $('#commTestConnectionBtn')?.addEventListener('click', (e) => runConnectionTest(e.currentTarget, $('#commTestConnOutput')));
  $('#commQuickTestConn')?.addEventListener('click', (e) => runConnectionTest(e.currentTarget, $('#commQuickTestResult')));
  $('#commSendTestForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const recipient = String(fd.get('recipient') || '').trim();
    const templateName = String(fd.get('templateName') || '').trim();
    const language = String(fd.get('language') || 'en_US').trim();
    if (!confirm(`Send a real Meta WhatsApp test message using template "${templateName}" (${language}) to ${recipient}?`)) return;
    const btn = form.querySelector('button[type="submit"]');
    const out = $('#commSendTestOutput');
    if (btn) btn.disabled = true;
    if (out) out.textContent = 'Submitting test message to Meta…';
    try {
      const res = await authorizedPost('/api/communication-admin', { action: 'send-test', recipient, templateName, language, idempotencyKey: randomKey() }, { refresh: true });
      const msg = `Status: ${res.status}. Meta ID: ${res.providerMessageId || '—'}. Delivery is NOT confirmed until a webhook event arrives.`;
      if (out) out.textContent = msg;
      toast('Test message accepted by Meta (delivery pending).');
      await renderCommunications();
    } catch (err) {
      const msg = friendlyError(err, 'Test message failed.');
      if (out) out.textContent = msg;
      toast(msg);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  content().querySelectorAll('[data-wa-member]').forEach(b=>b.addEventListener('click',()=>sendOne(b.dataset.waMember,b.dataset.waType||'expiry_7d')));
  $('#sendPendingBatch')?.addEventListener('click',async()=>{const eligible=pendingMembers.filter(m=>m.whatsappConsent===true);if(!eligible.length){toast('No pending members have service communication consent.');return;}if(!confirm(`Prepare reminders for ${eligible.length} eligible members?`))return;for(const m of eligible)await sendOne(m.id,'pending_payment');});
  $('#runDueMessages')?.addEventListener('click',async()=>{try{const result=await authorizedPost('/api/communication-admin',{action:'run-due',limit:25});toast(`${result.processed} due jobs processed; ${result.discovered} reminders discovered.`);await renderCommunications();}catch(err){toast(friendlyError(err,'Could not run due messages.'));}});
  $('#campaignForm').elements.audience.addEventListener('change',renderCampaignRecipients);
  function renderCampaignRecipients(){const range=$('#campaignForm').elements.audience.value;const candidate=members.filter(m=>{if(m.whatsappMarketingConsent!==true||Finance.isInactiveMember(m))return false;const p=activeFor(m);if(!p)return false;const days=daysRemaining(p.expiryDate,todayStr);return range==='selected'||(days>=0&&days<=Number(range));}).slice(0,500);$('#campaignRecipients').innerHTML=`<strong>Marketing consent recipients (${candidate.length})</strong>${candidate.length?candidate.map(m=>`<label class="comm-recipient"><input type="checkbox" value="${esc(m.id)}" ${range==='selected'?'':'checked'}><span>${esc(m.memberId)} · ${esc(m.name)} · expires ${esc(fmtDate(activeFor(m).expiryDate))}</span></label>`).join(''):'<p>No eligible recipients. No opted-out or non-consented customers are shown.</p>'}`;}
  renderCampaignRecipients();
  $('#campaignForm').addEventListener('input',()=>{const fd=new FormData($('#campaignForm'));const count=$$('#campaignRecipients input[type=checkbox]:checked').length;const unit=Number(settings.estimatedCosts?.marketing);const estimate=Number.isFinite(unit)?unit*count:null;const remaining=settings.monthlyBudget>0&&estimate!=null?Math.max(0,settings.monthlyBudget-estimate):null;$('#campaignPreview').textContent=`Hello member, ${fd.get('offerTitle')||'Your offer'}: ${fd.get('description')||''} Offer price ₹${fd.get('offerPrice')||'0'}; ${fd.get('bonusValidityDays')||'0'} bonus days. Available until ${fd.get('expiryDate')||'—'}. Contact IRONX FITNESS CLUB for details.\n\nRecipients selected: ${count}\nEstimated campaign cost: ${estimate==null?'configure a marketing cost estimate':money(estimate)}\nRemaining configured monthly budget after this campaign: ${remaining==null?'not available':money(remaining)}\nSending mode: ${settings.mode}`;});
  $('#campaignForm').addEventListener('submit',async(e)=>{e.preventDefault();const form=e.currentTarget;const fd=new FormData(form);const recipients=$$('#campaignRecipients input[type=checkbox]:checked').map(x=>x.value);if(!recipients.length){toast('Select at least one marketing-consented recipient.');return;}try{const created=await authorizedPost('/api/communication-admin',{action:'create-campaign',campaign:{name:fd.get('name'),offerTitle:fd.get('offerTitle'),planId:fd.get('planId'),offerPrice:fd.get('offerPrice'),bonusValidityDays:fd.get('bonusValidityDays'),description:fd.get('description'),startDate:fd.get('startDate'),expiryDate:fd.get('expiryDate'),audience:fd.get('audience'),recipients}});toast(`Draft campaign saved (${created.campaignId}). Review and confirm it below.`);await renderCommunications();}catch(err){toast(friendlyError(err,'Could not save campaign.'));}});
  content().querySelectorAll('[data-confirm-campaign]').forEach(b=>b.addEventListener('click',async()=>{if(!confirm('Confirm this promotional campaign and queue the currently eligible recipients?'))return;try{const result=await authorizedPost('/api/communication-admin',{action:'confirm-campaign',campaignId:b.dataset.confirmCampaign});toast(`Campaign ${result.state}: ${result.queued} queued, ${result.excluded} excluded.`);await renderCommunications();}catch(err){toast(friendlyError(err,'Could not confirm campaign.'));}}));
  $('#templateForm').addEventListener('submit',async(e)=>{e.preventDefault();const fd=new FormData(e.currentTarget);try{await authorizedPost('/api/communication-admin',{action:'save-template',template:{type:fd.get('type'),name:fd.get('name'),language:fd.get('language'),body:fd.get('body'),metaTemplateName:fd.get('metaTemplateName'),enabled:fd.has('enabled')}});toast('Template saved. Meta approval remains managed in WhatsApp Manager.');await renderCommunications();}catch(err){toast(friendlyError(err,'Could not save template.'));}});
  $('#templateForm').addEventListener('input',()=>{const fd=new FormData($('#templateForm'));$('#templatePreview').textContent=String(fd.get('body')||'Preview appears here.').replaceAll('{{name}}','Simran Kaur').replaceAll('{{plan}}','3 Months').replaceAll('{{expiryDate}}','21-01-2027');});
  content().querySelectorAll('[data-edit-template]').forEach(b=>b.addEventListener('click',()=>{const t=templates.find(x=>x.id===b.dataset.editTemplate);if(!t)return;const f=$('#templateForm');for(const key of ['type','name','language','body','metaTemplateName'])if(t[key]!=null)f.elements[key].value=t[key];f.elements.enabled.checked=t.enabled===true;}));
  const filterHistory=()=>{$$('#commHistoryTable tbody tr').forEach(row=>{const q=($('#commHistorySearch').value||'').toLowerCase(),st=$('#commHistoryStatus').value,mode=$('#commHistoryMode').value,from=$('#commHistoryFrom').value,to=$('#commHistoryTo').value,campaign=$('#commHistoryCampaign').value;const date=row.dataset.date||'';row.hidden=!row.textContent.toLowerCase().includes(q)||(st&&row.dataset.status!==st)||(mode&&row.dataset.mode!==mode)||(from&&date<from)||(to&&date>to)||(campaign&&row.dataset.campaign!==campaign);});};
  ['commHistorySearch','commHistoryStatus','commHistoryMode','commHistoryFrom','commHistoryTo','commHistoryCampaign'].forEach(id=>{const el=$('#'+id);el.addEventListener(id==='commHistorySearch'?'input':'change',filterHistory);});
  content().querySelectorAll('[data-job-action]').forEach(b=>b.addEventListener('click',async()=>{const action=b.dataset.jobAction;try{if(action==='manual')await authorizedPost('/api/communication-admin',{action:'manual-status',jobId:b.dataset.jobId,status:'Manually Sent'});else await authorizedPost('/api/communication-admin',{action,jobId:b.dataset.jobId});toast(action==='manual'?'Marked manually sent; no provider delivery confirmation is recorded.':'Message '+(action==='retry'?'queued for retry':'cancelled')+'.');await renderCommunications();}catch(err){toast(friendlyError(err,'Could not update message.'));}}));
}

function historyTable(jobs, members, typeNames, badge, actions = false) {
  return `<div class="table-scroll"><table><thead><tr><th>Date &amp; Time</th><th>Member ID</th><th>Name</th><th>Message Type</th><th>Mode</th><th>Status</th><th>Meta ID</th><th>Attempts</th>${actions?'<th>Actions</th>':''}</tr></thead><tbody>${jobs.length?jobs.map(j=>{const m=members.find(x=>x.id===j.memberDocId)||{};const mode=j.providerMode||j.mode||'—';const canRetry=['Failed','Skipped'].includes(j.status)&&(Number(j.attemptCount)||0)<3;return `<tr data-status="${esc(j.status)}" data-mode="${esc(mode)}" data-date="${esc(String(j.createdAt||'').slice(0,10))}" data-campaign="${esc(j.campaignId||'')}"><td>${esc(fmtDateTime(j.createdAt))}</td><td>${esc(j.memberId||m.memberId||'—')}</td><td>${esc(m.name||j.memberName||'')}</td><td>${esc(typeNames[j.type]||j.type||'')}</td><td>${esc(mode)}${mode==='mock'?'<small>Simulated only</small>':''}</td><td>${badge(j.status)}${j.sanitizedError?`<small>${esc(j.sanitizedError)}${j.errorDetail?`: ${esc(j.errorDetail)}`:''}</small>`:''}</td><td><small>${esc(j.providerMessageId||'—')}</small></td><td>${Number(j.attemptCount)||0}</td>${actions?`<td>${j.status==='Manual Pending'?`<button class="btn btn-sm" data-job-action="manual" data-job-id="${esc(j.id)}" type="button">Mark manually sent</button>`:''}${canRetry?`<button class="btn btn-sm" data-job-action="retry" data-job-id="${esc(j.id)}" type="button">Retry</button>`:''}${['Queued','Failed'].includes(j.status)?`<button class="btn btn-sm" data-job-action="cancel" data-job-id="${esc(j.id)}" type="button">Cancel</button>`:''}</td>`:''}</tr>`}).join(''):`<tr><td colspan="${actions?9:8}">No messages recorded yet.</td></tr>`}</tbody></table></div>`;
}

/* --------------------------------------------------------------------------
   Dashboard overview
   -------------------------------------------------------------------------- */

async function renderDashboard() {
  const [ledger, leadsSnap, attSnap, expSnap, applicationsSnap] = await Promise.all([
    loadLedger(),
    db.collection('leads').get(),
    db.collection('attendance').where('date', '==', today()).get(),
    db.collection('expenses').get(),
    db.collection('membershipApplications').where('status', '==', 'Pending').get(),
  ]);

  const members = ledger.members;
  const payArr = ledger.payments;
  const leadsArr = leadsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const expArr = expSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

  const todayStr = today();
  const month = $('#dashMonth')?.value || currentMonth();
  const in7 = addDaysIso(todayStr, 7);
  const liveMembers = members.filter((m) => !Finance.isInactiveMember(m));
  const leadsToFollow = leadsArr.filter((l) => l.status !== 'Joined' && l.status !== 'Not Interested' && l.followUpDate && l.followUpDate <= todayStr);
  const active = liveMembers.filter((m) => ['Active', 'Expiring Soon'].includes(m.finance.membershipStatus)).length;
  const expiredMembers = liveMembers.filter((m) => m.finance.membershipStatus === 'Expired');
  const expired = expiredMembers.length;
  const selectedDate = new Date(`${month}-01T12:00:00`);
  const selectedEnd = `${month}-${String(new Date(selectedDate.getFullYear(), selectedDate.getMonth() + 1, 0).getDate()).padStart(2, '0')}`;
  const newThisMonth = liveMembers.filter((m) => String(m.joiningDate || m.createdAt || '').slice(0, 7) === month).length;
  const monthlyPayments = payArr.filter((p) => Finance.isPaymentRevenue(p) && String(p.date || '') >= `${month}-01` && String(p.date || '') <= selectedEnd);
  const monthPay = Finance.fromPaise(monthlyPayments.reduce((sum, p) => sum + Finance.toPaise(p.amount), 0));
  const pending = Finance.fromPaise(liveMembers.reduce((sum, m) => sum + m.finance.duePaise, 0));
  const monthExp = expArr.filter((e) => String(e.date || '') >= `${month}-01` && String(e.date || '') <= selectedEnd).reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const alerts = liveMembers
    .filter((m) => {
      const expiry = m.finance.displayExpiryDate || m.expiryDate || '';
      return m.finance.membershipStatus !== 'Upcoming' && expiry && expiry >= todayStr && expiry <= in7;
    })
    .sort((a, b) => String(a.finance.displayExpiryDate || '').localeCompare(String(b.finance.displayExpiryDate || '')));
  const recentPayments = payArr.slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 5);
  const pendingApps = applicationsSnap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 5);
  const pendingAppCount = applicationsSnap.size;
  const notificationDot = $('#notificationDot');
  if (notificationDot) notificationDot.hidden = pendingAppCount === 0;
  const months = Array.from({ length: 7 }, (_, i) => { const d = new Date(`${month}-01T12:00:00`); d.setMonth(d.getMonth() - (6 - i)); return d.toISOString().slice(0, 7); });
  const trend = months.map((m) => Finance.fromPaise(payArr.filter((p) => Finance.isPaymentRevenue(p) && String(p.date || '').startsWith(m)).reduce((sum, p) => sum + Finance.toPaise(p.amount), 0)));
  const maxTrend = Math.max(...trend, 1);
  const bars = trend.map((v, i) => { const x = 42 + i * 88; const h = Math.max(2, (v / maxTrend) * 132); return `<rect x="${x}" y="${166 - h}" width="48" height="${h}" rx="5" fill="url(#chartGold)"/><text x="${x + 24}" y="188" text-anchor="middle" class="chart-label">${esc(new Date(`${months[i]}-01T12:00:00`).toLocaleDateString('en-IN', { month: 'short' }))}</text>`; }).join('');
  const points = trend.map((v, i) => `${66 + i * 88},${164 - (v / maxTrend) * 132}`).join(' ');
  const kpi = (symbol, label, value, view, tone = '', filter = '') => `<button class="dash-kpi ${tone}" type="button" data-dash-view="${view}"${filter ? ` data-filter="${filter}"` : ''}><span class="dash-kpi__icon">${symbol}</span><span class="dash-kpi__copy"><span>${label}</span><strong>${value}</strong></span></button>`;
  const render = () => {
    content().innerHTML = `<div class="dash-head"><div><span class="eyebrow">OWNER PORTAL</span><h1>Dashboard</h1></div><label class="month-select">Month <input id="dashMonth" type="month" value="${esc(month)}"></label><div class="dash-actions"><button class="btn btn-gold" id="dashAddMember" type="button">＋ Add Member</button><button class="btn btn-outline" id="dashPay" type="button">Record Payment</button><button class="btn btn-outline" id="dashReport" type="button">Download Report</button></div></div>
      <div class="dashboard-kpis">${kpi('●', 'Total Members', liveMembers.length, 'members')}${kpi('✓', 'Active Members', active, 'members', '', 'active')}${kpi('×', 'Expired Members', expired, 'members', '', 'expired')}${kpi('＋', 'New This Month', newThisMonth, 'members', '', 'new')}${kpi('₹', 'Monthly Collection', esc(money(monthPay)), 'payments', 'is-positive')}${kpi('≡', 'Pending Balance', esc(money(pending)), 'members', 'is-warning', 'pending')}${kpi('₹', 'Monthly Expenses', esc(money(monthExp)), 'expenses')}${kpi('↗', 'Monthly Net Income', esc(money(monthPay - monthExp)), 'reports', 'is-positive')}</div>
      <div class="dashboard-panels"><section class="card trend-panel"><div class="panel-heading"><h3>Monthly Collection Trend</h3><span>Last 7 months</span></div><svg class="collection-chart" viewBox="0 0 650 205" role="img" aria-label="Monthly collection chart"><defs><linearGradient id="chartGold" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#f5c451"/><stop offset="1" stop-color="#a87920"/></linearGradient></defs><path class="chart-gridline" d="M35 34H630M35 76H630M35 118H630M35 160H630"/>${bars}<polyline points="${points}" fill="none" stroke="#ffe19a" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg></section>
      <section class="card"><div class="panel-heading"><h3>Expiry Alerts</h3><button class="text-action" data-dash-view="members" data-filter="expiring" type="button">View All →</button></div>${alerts.length ? `<div class="alert-list">${alerts.slice(0, 5).map((m) => `<div class="alert-row"><span class="member-avatar">${esc(memberInitials(m.name))}</span><div><strong>${esc(m.name)}</strong><small>${esc(m.finance.displayPlanName || m.plan || '')} · ${esc(fmtDate(m.finance.displayExpiryDate || m.expiryDate))}</small></div><span class="badge badge--expiring-soon">${esc(daysRemaining(m.finance.displayExpiryDate || m.expiryDate, todayStr))} days</span></div>`).join('')}</div>` : '<div class="empty-box">No memberships expire in the next 7 days.</div>'}<h4 class="dash-subheading">Expired members</h4>${expiredMembers.length ? expiredMembers.slice(0, 3).map((m) => `<div class="alert-row"><span class="member-avatar">${esc(memberInitials(m.name))}</span><div><strong>${esc(m.name)}</strong><small>${esc(m.memberId)} · ${esc(fmtDate(m.finance.displayExpiryDate || m.expiryDate))}</small></div><span class="badge badge--expired">Expired</span></div>`).join('') : '<p class="field-help">No expired memberships.</p>'}</section>
      <section class="card"><div class="panel-heading"><h3>Recent Payments</h3><button class="text-action" data-dash-view="payments" type="button">View All →</button></div>${recentPayments.length ? `<div class="recent-list">${recentPayments.map((p) => { const m = ledger.memberMap.get(p.memberDocId); return `<div><span><strong>${esc((m && m.name) || p.memberName || p.memberId || '')}</strong><small>${esc(fmtDate(p.date))}</small></span><b>${esc(money(p.amount))}</b></div>`; }).join('')}</div>` : '<div class="empty-box">No payments recorded.</div>'}</section></div>
      <div class="dashboard-bottom"><section class="card"><div class="panel-heading"><h3>Pending Applications</h3><button class="btn btn-gold btn-sm" data-dash-view="applications" type="button">Review Applications (${pendingAppCount})</button></div>${pendingApps.length ? pendingApps.map((a) => `<div class="compact-row"><span>${esc(a.name)} · ${esc(a.planName)}</span><span>${esc(fmtDate(a.joiningDate))}</span></div>`).join('') : '<div class="empty-box">No applications awaiting review.</div>'}</section><section class="card"><h3>Follow-up Alerts</h3>${leadsToFollow.length ? leadsToFollow.slice(0, 5).map((l) => `<button class="follow-row" type="button" data-dash-view="leads"><b>${esc(l.name)}</b><span>${esc(l.phone)} · Due ${esc(fmtDate(l.followUpDate))}</span></button>`).join('') : '<p class="field-help">No overdue membership or enquiry follow-ups.</p>'}</section></div>`;
    $('#dashMonth').addEventListener('change', () => renderDashboard());
    $('#dashAddMember').onclick = () => memberForm().catch((err) => toast(friendlyError(err, 'Could not open member form.')));
    $('#dashPay').onclick = () => paymentForm().catch((err) => toast(friendlyError(err, 'Could not open the payment form.')));
    $('#dashReport').onclick = () => exportCSV('payments', `payments-${month}.csv`).catch((err) => toast(friendlyError(err, 'Could not export payments.')));
    content().querySelectorAll('[data-dash-view]').forEach((button) => button.addEventListener('click', () => { if (button.dataset.filter) sessionStorage.setItem('memberFilter', button.dataset.filter); loadView(button.dataset.dashView); }));
  };
  render();
}

/* --------------------------------------------------------------------------
   Leads & enquiries
   -------------------------------------------------------------------------- */

const LEAD_STATUSES = ['New', 'Contacted', 'Interested', 'Joined', 'Not Interested'];
const LEAD_SOURCES = ['Walk-in', 'WhatsApp', 'Phone', 'Social Media', 'Website', 'Other'];

function leadStatusColor(status) {
  if (status === 'Joined') return '#2ecc71';
  if (status === 'Not Interested') return '#e74c3c';
  if (status === 'Contacted') return '#3498db';
  if (status === 'Interested') return '#f5d76e';
  return '#d4af37';
}

async function renderLeads() {
  const snap = await db.collection('leads').get();
  const arr = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

  content().innerHTML = `
    <div class="search-bar">
      <input id="leadSearch" placeholder="Search name, phone or plan" aria-label="Search leads">
      <select id="leadFilter" aria-label="Filter leads by status"><option value="">All Status</option>${LEAD_STATUSES.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}</select>
      <button class="btn btn-gold" id="addLeadBtn" type="button">+ Add Lead</button>
    </div>
    <div class="card"><table id="leadTable">
      <thead><tr><th>Date</th><th>Name</th><th>Phone</th><th>Plan Interest</th><th>Source</th><th>Status</th><th>Follow-up</th><th>Actions</th></tr></thead>
      <tbody>${arr.length ? arr.map((l) => {
        const status = l.status || 'New';
        const source = l.source || '';
        const sourceCell = source === 'Website'
          ? '<span class="badge badge--web">Website</span>'
          : esc(source);
        return `<tr data-status="${esc(status)}">
          <td>${esc(fmtDateTime(l.createdAt))}</td>
          <td>${esc(l.name)}</td>
          <td>${esc(l.phone)}</td>
          <td>${esc(l.planInterest || '')}</td>
          <td>${sourceCell}</td>
          <td><span style="color:${leadStatusColor(status)}">${esc(status)}</span></td>
          <td>${esc(fmtDate(l.followUpDate))}</td>
          <td><div class="row-actions">
            <button class="btn btn-sm" type="button" data-action="view" data-id="${esc(l.id)}">View</button>
            <button class="btn btn-sm" type="button" data-action="edit" data-id="${esc(l.id)}">Edit</button>
            ${status !== 'Joined' && !l.convertedAt ? `<button class="btn btn-sm btn-success" type="button" data-action="convert" data-id="${esc(l.id)}">Convert</button>` : ''}
          </div></td>
        </tr>`;
      }).join('') : '<tr><td colspan="8">No leads or enquiries yet. New website enquiries will appear here.</td></tr>'}</tbody>
    </table></div>`;

  const filter = () => {
    const q = String($('#leadSearch')?.value || '').toLowerCase();
    const st = String($('#leadFilter')?.value || '');
    $$('#leadTable tbody tr').forEach((tr) => {
      const ok = tr.textContent.toLowerCase().includes(q) && (!st || tr.dataset.status === st);
      tr.style.display = ok ? '' : 'none';
    });
  };
  const searchEl = $('#leadSearch');
  const filterEl = $('#leadFilter');
  if (searchEl) searchEl.addEventListener('input', filter);
  if (filterEl) filterEl.addEventListener('change', filter);

  const addBtn = $('#addLeadBtn');
  if (addBtn) addBtn.addEventListener('click', () => leadForm());

  bindActions(content(), async (action, id) => {
    if (action === 'view') await viewLead(id);
    else if (action === 'edit') await editLead(id);
    else if (action === 'convert') await convertLead(id);
  });
}

async function viewLead(id) {
  const d = await db.collection('leads').doc(id).get();
  if (!d.exists) { toast('Lead not found.'); return; }
  const l = { id: d.id, ...d.data() };
  const row = (label, value) => `<p><strong>${esc(label)}:</strong> ${esc(value == null || value === '' ? '—' : value)}</p>`;

  let consentText = '—';
  if (l.consent && typeof l.consent === 'object') {
    if (l.consent.contact) {
      const bits = [l.consent.source || 'Website enquiry form'];
      if (l.consent.textVersion) bits.push(`text ${l.consent.textVersion}`);
      if (l.consent.timestamp) bits.push(fmtDateTime(l.consent.timestamp));
      consentText = `Yes — ${bits.join(', ')}`;
    } else {
      consentText = 'No';
    }
  }

  const history = Array.isArray(l.history) ? l.history : [];
  showModal(`
    <h3>${esc(l.name || 'Lead')}</h3>
    ${row('Phone', l.phone)}
    ${row('Email', l.email)}
    ${row('Plan interest', l.planInterest)}
    ${row('Source', l.source)}
    ${row('Status', l.status || 'New')}
    ${row('Follow-up date', l.followUpDate ? fmtDate(l.followUpDate) : '')}
    ${row('Added', fmtDateTime(l.createdAt))}
    ${row('Contact consent', consentText)}
    ${row('Converted', l.convertedAt ? fmtDateTime(l.convertedAt) : '')}
    <p><strong>Enquiry:</strong><br>${l.enquiry ? escLines(l.enquiry) : '—'}</p>
    <p><strong>Notes:</strong><br>${l.notes ? escLines(l.notes) : '—'}</p>
    <h4>Conversation History</h4>
    <ul>${history.length ? history.map((h) => `<li><b>${esc(h && h.role ? h.role : 'note')}:</b> ${esc(h && h.text ? h.text : '')} <small>(${esc(h && h.date ? h.date : '')})</small></li>`).join('') : '<li>None</li>'}</ul>
    <div style="margin-top:14px"><button class="btn btn-gold" type="button" id="leadModalEdit" style="width:auto">Edit Lead</button></div>
  `);
  const editBtn = $('#leadModalEdit');
  if (editBtn) {
    editBtn.addEventListener('click', () => {
      closeModal();
      leadForm(l).catch((err) => {
        console.error('Lead edit open failed:', err && err.code);
        toast(friendlyError(err, 'Could not open the lead.'));
      });
    });
  }
}

async function editLead(id) {
  const d = await db.collection('leads').doc(id).get();
  if (!d.exists) { toast('Lead not found.'); return; }
  await leadForm({ id: d.id, ...d.data() });
}

async function convertLead(id) {
  const d = await db.collection('leads').doc(id).get();
  if (!d.exists) { toast('Lead not found.'); return; }
  const l = { id: d.id, ...d.data() };
  if (l.status === 'Joined' || l.convertedAt) {
    toast('This lead has already been converted.');
    return;
  }

  const plansSnap = await db.collection('plans').get();
  const plans = plansSnap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }))
    .filter((p) => p.active !== false)
    .sort((a, b) => planSortValue(a) - planSortValue(b)
      || (Number(a.days) || 0) - (Number(b.days) || 0)
      || String(a.name || '').localeCompare(String(b.name || '')));

  if (!plans.length) {
    showModal(`
      <h3>Convert Lead</h3>
      <p>No active membership plans are available. Add a plan in <b>Membership Plans</b> first, then convert this lead so the expiry date and fee are calculated correctly.</p>
      <div class="modal-actions"><button class="btn btn-gold" type="button" id="clCloseOnly">Close</button></div>`);
    const closeBtn = $('#clCloseOnly');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    return;
  }

  const interest = String(l.planInterest || '').trim().toLowerCase();
  const defaultPlan = plans.find((p) => String(p.name || '').trim().toLowerCase() === interest) || plans[0];
  const planOptions = plans.map((p) => {
    const text = `${p.name || 'Unnamed plan'} — ${Number(p.days) || 0} days — ${money(p.price)}`;
    return `<option value="${esc(p.id)}" data-name="${esc(p.name || '')}" data-days="${esc(Number(p.days) || 0)}" data-price="${esc(Number(p.price) || 0)}"${p.id === defaultPlan.id ? ' selected' : ''}>${esc(text)}</option>`;
  }).join('');
  const idempotencyKey = randomKey();

  showModal(`
    <h3>Convert Lead to Member</h3>
    <p><strong>${esc(l.name || 'Lead')}</strong> · ${esc(l.phone || '')}${l.planInterest ? ` · Interested in ${esc(l.planInterest)}` : ''}</p>
    <form id="convertLeadForm" novalidate>
      <div class="form-group">
        <label for="clPlan">Membership Plan</label>
        <select id="clPlan" name="planId" required>${planOptions}</select>
        <span class="field-help">Duration and fee come from the selected plan.</span>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label for="clStart">Membership Start Date</label>
          <input id="clStart" name="startDate" type="date" value="${esc(today())}" required>
        </div>
        <div class="form-group">
          <label for="clExpiry">Expiry Date (calculated, inclusive)</label>
          <input id="clExpiry" name="expiryDate" type="date" readonly tabindex="-1" aria-readonly="true">
        </div>
      </div>
      <div class="renew-summary" id="clSummary"></div>
      <div class="form-row">
        <div class="form-group">
          <label for="clPaid">Amount Paid Now (₹)</label>
          <input id="clPaid" name="amountPaid" type="number" min="0" step="0.01" value="${esc(Number(defaultPlan.price) || 0)}" required>
          <span class="field-help">Leave 0 to record the member with payment pending, or enter a partial amount.</span>
        </div>
        <div class="form-group">
          <label for="clMethod">Payment Method</label>
          <select id="clMethod" name="paymentMethod"><option>Cash</option><option>UPI</option><option>Card</option><option>Bank Transfer</option></select>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label for="clPayDate">Payment Date</label>
          <input id="clPayDate" name="paymentDate" type="date" value="${esc(today())}">
        </div>
        <div class="form-group">
          <label for="clNotes">Payment Notes (optional)</label>
          <input id="clNotes" name="notes" maxlength="300" placeholder="e.g. First month fee">
        </div>
      </div>
      <p id="clMsg" class="status-line" role="status" hidden></p>
      <div class="modal-actions">
        <button type="submit" class="btn btn-gold" id="clSubmit">Confirm Conversion</button>
        <button type="button" class="btn btn-outline" id="clCancel">Cancel</button>
      </div>
    </form>`);

  const form = $('#convertLeadForm');
  const planSel = $('#clPlan');
  const startInput = $('#clStart');
  const expiryInput = $('#clExpiry');
  const paidInput = $('#clPaid');
  const summary = $('#clSummary');
  const msg = $('#clMsg');
  const submitBtn = $('#clSubmit');
  const setMsg = (text, isError) => {
    if (!msg) return;
    msg.textContent = text || '';
    msg.hidden = !text;
    msg.className = 'status-line ' + (isError ? 'error-text' : 'success-text');
  };
  const selectedPlan = () => {
    const opt = planSel && planSel.options[planSel.selectedIndex];
    return opt ? { id: opt.value, name: opt.dataset.name || '', days: Number(opt.dataset.days) || 0, price: Number(opt.dataset.price) || 0 } : null;
  };
  const recalc = () => {
    const p = selectedPlan();
    const days = p ? p.days : 0;
    const expiry = p && startInput ? calculateExpiryDate(startInput.value, days) : '';
    if (expiryInput) expiryInput.value = expiry;
    if (summary && p) {
      summary.innerHTML = `<div><span>Plan</span><strong>${esc(p.name)}</strong></div>
        <div><span>Duration</span><strong>${esc(days)} days</strong></div>
        <div><span>Amount Due</span><strong>${esc(money(p.price))}</strong></div>
        <div><span>Valid Through</span><strong>${expiry ? esc(fmtDate(expiry)) : '—'}</strong></div>`;
    }
    if (paidInput && p) paidInput.max = String(p.price);
  };
  planSel.addEventListener('change', () => {
    const p = selectedPlan();
    if (p && paidInput) paidInput.value = String(p.price);
    setMsg('', false);
    recalc();
  });
  startInput.addEventListener('input', () => { setMsg('', false); recalc(); });
  paidInput.addEventListener('input', () => setMsg('', false));
  $('#clCancel').addEventListener('click', closeModal);
  recalc();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setMsg('', false);
    const p = selectedPlan();
    if (!p || !p.id) { setMsg('Select a membership plan.', true); return; }
    const startDate = String(startInput.value || '');
    const expiry = calculateExpiryDate(startDate, p.days);
    if (!expiry) { setMsg('Select a valid start date.', true); startInput.focus(); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || startDate < '1990-01-01' || startDate > '2100-12-31') {
      setMsg('Enter a valid membership start date.', true); startInput.focus(); return;
    }
    const paid = Number(paidInput.value);
    if (!Number.isFinite(paid) || paid < 0 || paid > p.price) {
      setMsg(`Amount paid must be between 0 and ${money(p.price)}.`, true); paidInput.focus(); return;
    }
    const paymentDate = String($('#clPayDate').value || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) { setMsg('Enter a valid payment date.', true); return; }
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Converting…'; }
    try {
      const res = await authorizedPost('/api/convert-lead', {
        leadId: id,
        planId: p.id,
        startDate,
        amountPaid: paid,
        paymentMethod: String($('#clMethod').value || 'Cash'),
        paymentDate,
        notes: String($('#clNotes').value || '').trim(),
        idempotencyKey,
      });
      invalidateLedger();
      closeModal();
      toast(res && res.memberId
        ? `Lead converted to member ${res.memberId}. Valid through ${fmtDate(res.period && res.period.expiryDate)}. No receipt was generated automatically.`
        : 'Lead converted to a member.');
      await renderLeads();
    } catch (err) {
      console.error('Lead conversion failed:', err && err.code);
      setMsg(friendlyError(err, 'Could not convert the lead. Please try again.'), true);
      if (submitBtn && document.contains(submitBtn)) { submitBtn.disabled = false; submitBtn.textContent = 'Confirm Conversion'; }
    }
  });
}

function leadForm(l = null) {
  const basePlans = ['Monthly', '3 Months', '6 Months', 'Yearly', 'Custom'];
  const plans = l?.planInterest && !basePlans.includes(l.planInterest) ? [l.planInterest, ...basePlans] : basePlans;
  const status = l?.status || 'New';
  const statusList = LEAD_STATUSES.includes(status) ? LEAD_STATUSES : [status, ...LEAD_STATUSES];
  const source = l?.source || 'Walk-in';
  const sourceList = LEAD_SOURCES.includes(source) ? LEAD_SOURCES : [source, ...LEAD_SOURCES];

  showModal(`
    <h3>${l ? 'Edit Lead' : 'Add Lead'}</h3>
    <form id="leadForm">
      <div class="form-row">
        <div class="form-group"><label for="leadName">Name</label><input id="leadName" name="name" value="${esc(l?.name || '')}" maxlength="80" required></div>
        <div class="form-group"><label for="leadPhone">Phone</label><input id="leadPhone" name="phone" value="${esc(l?.phone || '')}" maxlength="24" required></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="leadEmail">Email (optional)</label><input id="leadEmail" name="email" type="email" value="${esc(l?.email || '')}" maxlength="254"></div>
        <div class="form-group"><label for="leadPlan">Interested Plan</label><select id="leadPlan" name="planInterest"><option value=""${!l?.planInterest ? ' selected' : ''}>Not specified</option>${optionList(plans, l?.planInterest || '')}</select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="leadStatus">Status</label><select id="leadStatus" name="status">${optionList(statusList, status)}</select></div>
        <div class="form-group"><label for="leadSource">Source</label><select id="leadSource" name="source">${optionList(sourceList, source)}</select></div>
      </div>
      <div class="form-group"><label for="leadFollowUp">Follow-up Date</label><input id="leadFollowUp" type="date" name="followUpDate" value="${esc(l?.followUpDate || '')}"></div>
      <div class="form-group"><label for="leadEnquiry">Enquiry</label><textarea id="leadEnquiry" name="enquiry" rows="3">${esc(l?.enquiry || '')}</textarea></div>
      <div class="form-group"><label for="leadNotes">Notes</label><textarea id="leadNotes" name="notes" rows="3">${esc(l?.notes || '')}</textarea></div>
      <button type="submit" class="btn btn-gold">${l ? 'Update' : 'Save'}</button>
    </form>`);

  const form = $('#leadForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const fd = new FormData(form);
      const data = {
        name: String(fd.get('name') || '').trim(),
        phone: String(fd.get('phone') || '').trim(),
        email: String(fd.get('email') || '').trim().toLowerCase(),
        planInterest: String(fd.get('planInterest') || '').trim(),
        status: String(fd.get('status') || 'New'),
        source: String(fd.get('source') || 'Walk-in'),
        followUpDate: String(fd.get('followUpDate') || ''),
        enquiry: String(fd.get('enquiry') || '').trim(),
        notes: String(fd.get('notes') || '').trim(),
        updatedAt: new Date().toISOString(),
      };
      if (!data.name || !data.phone) { toast('Name and phone are required.'); return; }
      if (l) {
        await db.collection('leads').doc(l.id).update(data);
        toast('Lead updated');
      } else {
        data.createdAt = data.updatedAt;
        data.history = [];
        await db.collection('leads').add(data);
        toast('Lead added');
      }
      closeModal();
      await renderLeads();
    } catch (err) {
      console.error('Lead save failed:', err && err.code);
      toast(friendlyError(err, 'Could not save the lead.'));
    } finally {
      if (submitBtn && document.contains(submitBtn)) submitBtn.disabled = false;
    }
  });
}

/* --------------------------------------------------------------------------
   Members
   -------------------------------------------------------------------------- */

async function renderMembers() {
  const initialFilter = sessionStorage.getItem('memberFilter') || '';
  sessionStorage.removeItem('memberFilter');
  const ledger = await loadLedger();
  const allPeriods = ledger.periods;
  const arr = ledger.members
    .map((member) => {
      const periods = allPeriods.filter((period) => period.memberDocId === member.id);
      const activePeriod = member.finance.currentPeriod || null;
      const upcomingPeriod = member.finance.upcomingPeriod || null;
      return {
        ...member,
        periods,
        activePeriod,
        upcomingPeriod,
        currentPlanName: member.finance.displayPlanName || member.plan || '—',
        currentExpiry: member.finance.displayExpiryDate || member.expiryDate || '',
        pendingBalance: member.finance.due,
        totalFee: member.finance.totalFee,
        amountPaid: member.finance.received,
        paymentStatus: member.finance.paymentStatusRaw,
        paymentStatusLabel: member.finance.paymentStatus,
        membershipStatus: member.finance.membershipStatus,
      };
    })
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  const activeCount = arr.filter((member) => ['Active', 'Expiring Soon'].includes(member.membershipStatus)).length;
  const expiringCount = arr.filter((member) => member.membershipStatus === 'Expiring Soon').length;
  const expiredCount = arr.filter((member) => member.membershipStatus === 'Expired').length;
  content().innerHTML = `<div class="members-page-head"><div><h3>Members</h3><p>Manage memberships, validity and renewals</p></div><button class="btn btn-gold btn-compact" id="addMemberBtn" type="button">＋ Add Member</button></div>
    <div class="member-stats"><button type="button" data-member-filter=""><span>Total Members</span><strong>${arr.length}</strong></button><button type="button" data-member-filter="active"><span>Active</span><strong class="stat-good">${activeCount}</strong></button><button type="button" data-member-filter="expiring"><span>Expiring Soon</span><strong class="stat-warn">${expiringCount}</strong></button><button type="button" data-member-filter="expired"><span>Expired</span><strong class="stat-bad">${expiredCount}</strong></button></div>
    <div class="member-table-toolbar"><input id="mSearch" type="search" placeholder="Search member name, ID or phone…" aria-label="Search members"><select id="mStatusFilter" aria-label="Filter membership status"><option value="">All membership statuses</option><option value="Active">Active</option><option value="Expiring Soon">Expiring Soon</option><option value="Expired">Expired</option><option value="Upcoming">Upcoming</option><option value="Inactive">Inactive</option></select><select id="mPaymentFilter" aria-label="Filter payment status"><option value="">All payment statuses</option><option value="Pending">Pending</option><option value="Partial">Partially Paid</option><option value="Paid">Fully Paid</option></select></div>
    <div class="card table-scroll members-table-card"><table id="mTable"><thead><tr><th>Member ID</th><th>Name</th><th>Phone</th><th>Plan</th><th>Status</th><th>Expiry</th><th>Payment Status</th><th>Actions</th></tr></thead>
    <tbody>${arr.length ? arr.map((m) => `<tr data-member-status="${esc(m.membershipStatus)}" data-payment-status="${esc(m.paymentStatus)}" data-member-joining="${esc(String(m.joiningDate || '').slice(0, 7))}">
      <td><form class="inline-id-form inline-id-form--always" data-id-form="${esc(m.id)}" data-current-id="${esc(m.memberId || '')}"><input class="inline-id-input" aria-label="Member ID for ${esc(m.name || 'member')}" value="${esc(m.memberId || '')}" maxlength="32" required><button class="row-icon row-icon--gold" type="submit" title="Save member ID" aria-label="Save member ID">✓</button></form></td>
      <td><span class="member-name-cell"><span class="member-avatar" aria-hidden="true">${esc(memberInitials(m.name))}</span>${esc(m.name)}</span></td><td>${esc(m.phone || '—')}</td>
      <td>${esc(m.currentPlanName)}${m.upcomingPeriod ? `<small class="table-subline">Next: ${esc(m.upcomingPeriod.planName)}</small>` : ''}</td>
      <td>${statusBadge(m.membershipStatus)}</td><td>${esc(fmtDate(m.currentExpiry) || '—')}${m.upcomingPeriod ? `<small class="table-subline">Next expiry: ${esc(fmtDate(m.upcomingPeriod.expiryDate))}</small>` : ''}</td>
      <td>${paymentStatusBadge(m.paymentStatus)}<small class="table-subline">Due: ${esc(money(m.pendingBalance))}</small></td>
      <td><div class="member-row-actions"><button class="row-icon" type="button" data-action="view" data-id="${esc(m.id)}" title="View member" aria-label="View member">◉</button><button class="row-icon row-icon--gold" type="button" data-action="renew" data-id="${esc(m.id)}" title="Renew membership" aria-label="Renew membership">↻</button><button class="row-icon" type="button" data-action="edit" data-id="${esc(m.id)}" title="Edit member" aria-label="Edit member">✎</button><button class="row-icon" type="button" data-action="pay-member" data-id="${esc(m.id)}" title="Manage due" aria-label="Manage due">₹</button><button class="row-icon row-icon--danger" type="button" data-action="delete" data-id="${esc(m.id)}" title="Archive member" aria-label="Archive member">▣</button></div></td>
    </tr>`).join('') : '<tr><td colspan="8">No members yet. Add your first member to get started.</td></tr>'}</tbody></table><div class="table-pagination" id="memberPagination"></div></div>`;

  const addBtn = $('#addMemberBtn');
  if (addBtn) {
    addBtn.addEventListener('click', () => {
      memberForm().catch((err) => {
        console.error('Member form open failed:', err && err.code);
        toast(friendlyError(err, 'Could not open the member form.'));
      });
    });
  }
  const search = $('#mSearch');
  const statusFilter = $('#mStatusFilter');
  const paymentFilter = $('#mPaymentFilter');
  if (statusFilter && initialFilter) statusFilter.value = ({ active: 'Active', expiring: 'Expiring Soon', expired: 'Expired', upcoming: 'Upcoming', inactive: 'Inactive' })[initialFilter] || initialFilter;
  let page = 1;
  const pageSize = 10;
  const applyMemberFilters = () => {
    const q = String(search?.value || '').toLowerCase(); const filter = statusFilter?.value || ''; const pay = paymentFilter?.value || '';
    const rows = $$('#mTable tbody tr').filter((tr) => !tr.textContent.toLowerCase().includes(q) ? false : (!filter || tr.dataset.memberStatus === filter) && (!pay || tr.dataset.paymentStatus === pay));
    const totalPages = Math.max(1, Math.ceil(rows.length / pageSize)); page = Math.min(page, totalPages);
    $$('#mTable tbody tr').forEach((tr) => { tr.hidden = true; });
    rows.forEach((tr, index) => { tr.hidden = index < (page - 1) * pageSize || index >= page * pageSize; });
    $('#memberPagination').innerHTML = `<span>Showing ${rows.length ? (page - 1) * pageSize + 1 : 0}–${Math.min(page * pageSize, rows.length)} of ${rows.length} members</span><div><button class="btn btn-sm" data-page="prev" type="button" ${page <= 1 ? 'disabled' : ''}>Previous</button><span>${page} / ${totalPages}</span><button class="btn btn-sm" data-page="next" type="button" ${page >= totalPages ? 'disabled' : ''}>Next</button></div>`;
  };
  search?.addEventListener('input', () => { page = 1; applyMemberFilters(); });
  statusFilter?.addEventListener('change', () => { page = 1; applyMemberFilters(); });
  paymentFilter?.addEventListener('change', () => { page = 1; applyMemberFilters(); });
  content().querySelectorAll('[data-member-filter]').forEach((button) => button.addEventListener('click', () => { statusFilter.value = button.dataset.memberFilter; page = 1; applyMemberFilters(); }));
  $('#memberPagination').addEventListener('click', (event) => { if (event.target.closest('[data-page="prev"]')) page -= 1; if (event.target.closest('[data-page="next"]')) page += 1; applyMemberFilters(); });
  applyMemberFilters();

  // Member ID is an always-visible inline textbox. Saving uses the server
  // transaction (race-safe uniqueness + memberIdIndex update) and keeps the
  // Firestore document ID and historical receipt snapshots untouched.
  content().querySelectorAll('[data-id-form]').forEach((form) => {
    const input = form.querySelector('input');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const memberDocId = form.dataset.idForm;
      const memberId = String(input.value || '').trim();
      const current = String(form.dataset.currentId || '');
      if (!memberId) { toast('Enter a Member ID.'); input.focus(); return; }
      if (memberId === current) { toast('Member ID is unchanged.'); return; }
      const button = form.querySelector('button[type="submit"]');
      if (button) button.disabled = true;
      try {
        await authorizedPost('/api/update-member-id', { memberDocId, memberId, idempotencyKey: randomKey() });
        invalidateLedger();
        toast('Member ID updated. Receipt history keeps its original snapshots.');
        await renderMembers();
      } catch (err) {
        toast(friendlyError(err, 'Could not update member ID.'));
        if (button) button.disabled = false;
      }
    });
  });

  bindActions(content(), async (action, id) => {
    if (action === 'view') await viewMember(id);
    else if (action === 'renew') await renewMember(id);
    else if (action === 'edit') await editMember(id);
    else if (action === 'pay-member') await openManageDue(id);
    else if (action === 'delete') await deleteMember(id);
  });
}

async function viewMember(id) {
  const [ledger, attSnap] = await Promise.all([loadLedger(), db.collection('attendance').get()]);
  const m = ledger.memberMap.get(id);
  if (!m) { toast('Member not found.'); return; }
  const todayStr = today();
  const periods = periodsForMember(ledger, id)
    .slice()
    .sort((a, b) => String(a.startDate || '').localeCompare(String(b.startDate || '')) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  // Payments keep historical snapshots; display joins to the current member
  // identity by immutable document ID while legacy rows still match by ID.
  const payDocs = ledger.payments
    .filter((p) => p.memberDocId === id || p.memberId === id || (m.memberId && p.memberId === m.memberId))
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const adjustments = (ledger.adjustments || [])
    .filter((a) => a.memberDocId === id || (m.memberId && a.memberId === m.memberId))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const attDocs = attSnap.docs
    .map((a) => ({ id: a.id, ...a.data() }))
    .filter((a) => a.memberDocId === id || a.memberId === id || (m.memberId && a.memberId === m.memberId))
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));

  const status = m.finance.membershipStatus;
  const shownExpiry = m.finance.displayExpiryDate || m.expiryDate || '';
  const shownStart = m.finance.displayStartDate || m.startDate || '';
  const currentPlan = m.finance.displayPlanName || m.plan || '—';
  const left = daysRemaining(shownExpiry, todayStr);
  const remainingText = left == null
    ? 'No expiry date recorded'
    : m.finance.membershipStatus === 'Upcoming'
      ? `Starts ${fmtDate(shownStart)}`
      : left < 0
        ? `Expired ${Math.abs(left)} day${Math.abs(left) === 1 ? '' : 's'} ago`
        : left === 0
          ? 'Expires today (valid through today)'
          : `${left} day${left === 1 ? '' : 's'} remaining (valid through ${fmtDate(shownExpiry)})`;
  const periodLabel = (periodId) => {
    const p = periodId ? ledger.periods.find((x) => x.id === periodId) : null;
    return p ? `${esc(p.planName || 'Plan')} (${esc(fmtDate(p.startDate))} – ${esc(fmtDate(p.expiryDate))})` : '—';
  };

  const periodRows = periods.length
    ? periods.map((p) => {
        const pf = p.finance || Finance.computePeriodFinance(p, { payments: ledger.payments, adjustments: ledger.adjustments });
        const pStatus = Finance.deriveLifecycleStatus({ startDate: p.startDate, expiryDate: p.expiryDate, inactive: false, today: todayStr });
        return `<tr>
          <td>${esc(fmtDate(p.startDate))}</td>
          <td>${esc(fmtDate(p.expiryDate))}</td>
          <td>${esc(p.planName || '')}</td>
          <td>${esc(p.duration != null ? `${p.duration} days` : '')}</td>
          <td>${esc(money(pf.netFee))}${pf.adjustments > 0 ? `<small class="table-subline">Fee ${esc(money(pf.fee))} · Adj ${esc(money(pf.adjustments))}</small>` : ''}</td>
          <td>${esc(money(pf.received))}</td>
          <td>${paymentStatusBadge(pf.paymentStatusRaw)}${pf.due > 0 ? `<small class="table-subline">Due: ${esc(money(pf.due))}</small>` : ''}</td>
          <td>${statusBadge(pStatus)}</td>
          <td>${pf.canGenerateReceipt ? `<button class="btn btn-sm btn-outline" type="button" data-view-receipt-period="${esc(p.id)}">${pf.isWaiverSettlement ? 'Waiver Statement' : 'Receipt'}</button>` : '<span class="field-help">Not settled</span>'}</td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="9">No membership periods recorded yet. This legacy member record keeps its original membership fields above; the next renewal will start the period history.</td></tr>';
  const timelinePeriods = [...periods].sort((a, b) => String(a.startDate || '').localeCompare(String(b.startDate || '')));
  const timelineTotalDays = timelinePeriods.reduce((sum, p) => sum + (Number(p.duration) || 0), 0);
  const timelineTotalFees = timelinePeriods.reduce((sum, p) => sum + (p.finance ? p.finance.netFee : (Number(p.amount) || 0)), 0) + (periods.length ? 0 : m.finance.netFee);
  const timelineMarkup = timelinePeriods.length ? `<section class="membership-timeline"><h4>Membership validity timeline</h4><div class="timeline-dates"><span>${esc(fmtDate(timelinePeriods[0].startDate))}</span><span>${esc(fmtDate(timelinePeriods[timelinePeriods.length - 1].expiryDate))}</span></div><div class="timeline-track">${timelinePeriods.map((p) => {
    const isFuture = p.startDate > todayStr; const isActive = p.startDate <= todayStr && p.expiryDate >= todayStr;
    return `<div class="timeline-segment ${isFuture ? 'is-scheduled' : isActive ? 'is-current' : 'is-past'}" title="${esc(p.planName)} · ${esc(fmtDate(p.startDate))} to ${esc(fmtDate(p.expiryDate))}"><strong>${esc(p.duration || 0)} days</strong><span>${isFuture ? 'Upcoming' : isActive ? 'Current plan' : esc(p.planName || 'Past plan')}</span></div>`;
  }).join('')}</div><div class="timeline-totals"><span>Total membership validity <strong>${timelineTotalDays} days</strong></span><span>Total net membership fees <strong>${esc(money(timelineTotalFees))}</strong></span></div></section>` : '';

  const payRows = payDocs.length
    ? payDocs.map((p) => `<tr>
        <td>${esc(fmtDate(p.date))}</td>
        <td>${esc(p.receiptNo || '—')}</td>
        <td>${esc(money(p.amount))}</td>
        <td>${esc(p.method || '')}</td>
        <td>${esc(p.paymentType || 'Payment')}${p.periodId ? ` · ${periodLabel(p.periodId)}` : ''}</td>
        <td>${esc(p.notes || '')}</td>
      </tr>`).join('')
    : '<tr><td colspan="6">No payments recorded for this member yet.</td></tr>';
  const adjustmentRows = adjustments.length
    ? adjustments.map((a) => `<tr><td>${esc(fmtDate(String(a.createdAt || '').slice(0, 10)))}</td><td>${esc(a.type)}</td><td>${esc(money(a.amount))}</td><td>${esc(periodLabel(a.periodId))}</td><td>${esc(a.reason || '')}</td></tr>`).join('')
    : '<tr><td colspan="5">No discounts or waivers recorded for this member.</td></tr>';

  showModal(`
    <div class="member-avatar member-avatar--large" aria-label="${esc(memberInitials(m.name))}">${esc(memberInitials(m.name))}</div>
    <h3>${esc(m.name)} <small>(${esc(m.memberId)})</small> ${statusBadge(status)}</h3>
    <p>Father/Guardian: ${esc(m.fatherName || '')} | Gender: ${esc(m.gender || '')} | DOB: ${esc(fmtDate(m.dob))}</p>
    <p>Phone: ${esc(m.phone)} | Emergency: ${esc(m.emergency || '')}</p>
    <p>Address: ${esc(m.address || '')}</p>
    <div class="member-summary">
      <div><span>Membership Status</span><strong>${statusBadge(status)}</strong></div>
      <div><span>Current Plan</span><strong>${esc(currentPlan)}</strong></div>
      <div><span>Start Date</span><strong>${esc(fmtDate(shownStart))}</strong></div>
      <div><span>Expiry Date</span><strong>${esc(fmtDate(shownExpiry))}</strong></div>
      <div><span>Days Remaining</span><strong>${esc(remainingText)}</strong></div>
      <div><span>Total Fee / Discounts / Paid / Pending</span><strong>${esc(money(m.finance.totalFee))} / ${esc(money(m.finance.adjustments))} / ${esc(money(m.finance.received))} / ${esc(money(m.finance.due))}</strong></div>
      <div><span>Payment Status</span><strong>${paymentStatusBadge(m.finance.paymentStatusRaw)}</strong></div>
    </div>
    ${timelineMarkup}
    <p>Notes: ${m.notes ? escLines(m.notes) : '—'}</p>
    <div class="row-actions" style="margin:12px 0">
      <button class="btn btn-gold btn-sm" type="button" id="memberRenewBtn" style="width:auto">Renew Membership</button>
      <button class="btn btn-outline btn-sm" type="button" id="memberEditFromView">Edit Member</button>
      ${m.finance.due > 0 ? '<button class="btn btn-outline btn-sm" type="button" id="memberDueFromView">Manage Due</button>' : ''}
    </div>
    <h4>Membership History (${periods.length})</h4>
    <div class="table-scroll"><table>
      <thead><tr><th>Start</th><th>Expiry</th><th>Plan</th><th>Duration</th><th>Net Fee</th><th>Paid</th><th>Payment</th><th>Status</th><th>Receipt</th></tr></thead>
      <tbody>${periodRows}</tbody>
    </table></div>
    <h4>Payment History (${payDocs.length})</h4>
    <div class="table-scroll"><table>
      <thead><tr><th>Date</th><th>Reference</th><th>Amount</th><th>Method</th><th>Applied To</th><th>Notes</th></tr></thead>
      <tbody>${payRows}</tbody>
    </table></div>
    <h4>Adjustment Audit (${adjustments.length})</h4>
    <div class="table-scroll"><table>
      <thead><tr><th>Date</th><th>Type</th><th>Amount</th><th>Period</th><th>Reason</th></tr></thead>
      <tbody>${adjustmentRows}</tbody>
    </table></div>
    <h4>Attendance (${attDocs.length})</h4>
    <p>Last 10: ${attDocs.length ? attDocs.slice(0, 10).map((a) => esc(fmtDate(a.date))).join(', ') : 'None'}</p>
  `, { size: 'wide' });

  const renewBtn = $('#memberRenewBtn');
  if (renewBtn) renewBtn.addEventListener('click', () => { closeModal(); renewMember(id); });
  const editBtn = $('#memberEditFromView');
  if (editBtn) editBtn.addEventListener('click', () => { closeModal(); editMember(id); });
  const dueBtn = $('#memberDueFromView');
  if (dueBtn) dueBtn.addEventListener('click', () => { openManageDue(id); });
  content().querySelectorAll('[data-view-receipt-period]').forEach((button) => button.addEventListener('click', () => {
    openPeriodReceipt(id, button.dataset.viewReceiptPeriod).catch((err) => toast(friendlyError(err, 'Could not open receipt.')));
  }));
}

async function renewMember(memberDocId) {
  const [ledger, plansSnap] = await Promise.all([
    loadLedger(),
    db.collection('plans').get(),
  ]);
  const m = ledger.memberMap.get(memberDocId);
  if (!m) { toast('Member not found.'); return; }
  const plans = plansSnap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }))
    .filter((p) => p.active !== false)
    .sort((a, b) => planSortValue(a) - planSortValue(b)
      || (Number(a.days) || 0) - (Number(b.days) || 0)
      || String(a.name || '').localeCompare(String(b.name || '')));

  if (!plans.length) {
    showModal(`
      <h3>Renew Membership</h3>
      <p>No active membership plans are available. Add or re-activate a plan in <b>Membership Plans</b> first, then renew ${esc(m.name || 'this member')}.</p>
      <div class="modal-actions"><button class="btn btn-gold" type="button" id="rnCloseOnly">Close</button></div>`, { size: 'renewal' });
    const closeBtn = $('#rnCloseOnly');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    return;
  }

  const todayStr = today();
  const existingPeriods = periodsForMember(ledger, memberDocId);
  const constraints = Finance.getRenewalConstraints({ member: m, periods: existingPeriods, today: todayStr });
  const baseExpiry = constraints.currentExpiryDate || m.expiryDate || '';
  const minStart = constraints.minStartDate;
  const defaultStart = constraints.defaultStartDate || minStart || todayStr;
  const currentStatus = m.finance.membershipStatus;
  const isCurrentActive = constraints.isCurrentActive;
  const existingOutstanding = m.finance.due;
  const defaultPlan = plans.find((p) => p.id === m.planId) || plans.find((p) => p.name === m.plan) || plans[0];
  const planOptions = plans.map((p) => {
    const text = `${p.name || 'Unnamed plan'} — ${Number(p.days) || 0} days — ${money(p.price)}`;
    return `<option value="${esc(p.id)}" data-name="${esc(p.name || '')}" data-days="${esc(Number(p.days) || 0)}" data-price="${esc(Number(p.price) || 0)}"${p.id === defaultPlan.id ? ' selected' : ''}>${esc(text)}</option>`;
  }).join('');
  const currentPeriod = existingPeriods.filter((p) => p.startDate <= todayStr && p.expiryDate >= todayStr)
    .sort((a, b) => String(b.startDate || '').localeCompare(String(a.startDate || '')))[0] || null;
  const idempotencyKey = randomKey();

  showModal(`
    <h3 class="renew-dialog-title"><span aria-hidden="true">↻</span> Renew Membership</h3>
    <p class="renew-member-caption">${esc(m.memberId || '')} · ${esc(m.name || 'Member')}</p>
    <div class="renew-period-cards">
      <article class="renew-period-card renew-period-card--current"><small>Current Membership</small><strong>${esc(currentPeriod?.planName || m.finance.displayPlanName || m.plan || 'No active plan')}</strong><span>Expires: ${esc(fmtDate(baseExpiry) || '—')}</span><em>${esc(currentStatus)}</em></article>
      <article class="renew-period-card renew-period-card--next"><small>New Membership</small><strong id="rnNextName">${esc(defaultPlan.name || 'Membership')}</strong><span>Starts: <b id="rnNextStart">${esc(fmtDate(defaultStart) || '—')}</b></span><em>Scheduled after current expiry</em></article>
    </div>
    <form id="renewForm" novalidate>
      <div class="form-group">
        <label for="rnPlan">Select renewal plan</label>
        <select id="rnPlan" name="planId" required>${planOptions}</select>
      </div>
      <div class="renew-facts" id="rnSummary"></div>
      <div class="form-group">
        <label for="rnPaid">Amount paid now (₹)</label>
        <div class="renew-paid-control"><input id="rnPaid" name="amountPaid" type="number" min="0" step="0.01" value="0" required><button type="button" class="btn btn-outline" id="rnPayFull">Pay Full</button></div>
      </div>
      <div class="renew-financial-summary" id="rnFinancialSummary"></div>
      <div class="form-group" id="rnMethodGroup" hidden>
        <label for="rnMethod">Payment Method</label><select id="rnMethod" name="paymentMethod" disabled><option>Cash</option><option>UPI</option><option>Card</option><option>Bank Transfer</option></select>
      </div>
      <details class="renew-advanced">
        <summary>Advanced Details</summary>
        <div class="form-group renew-start-control">
          <label for="rnStart">Renewal start date</label>
          <input id="rnStart" name="startDate" type="date" value="${esc(defaultStart)}"${minStart ? ` min="${esc(minStart)}"` : ''} required>
          <span class="field-help">${isCurrentActive ? `Your current membership stays active through ${esc(fmtDate(baseExpiry))}; renewal begins the next day.` : 'Choose when the new membership begins.'}</span>
        </div>
        <div class="form-row">
          <div class="form-group"><label for="rnPayDate">Payment Date</label><input id="rnPayDate" name="paymentDate" type="date" value="${esc(todayStr)}"></div>
          <div class="form-group"><label for="rnNotes">Notes</label><input id="rnNotes" name="notes" maxlength="300" placeholder="Optional renewal note"></div>
        </div>
      </details>
      <div class="renew-note">ⓘ Your current membership remains unchanged. The new period starts after it expires, and receipts are generated only after the period is fully settled.</div>
      <p id="rnMsg" class="status-line" role="status" hidden></p>
      <div class="modal-actions">
        <button type="button" class="btn btn-outline" id="rnCancel">Cancel</button>
        <button type="submit" class="btn btn-gold" id="rnSubmit">Confirm Renewal</button>
      </div>
    </form>`, { size: 'renewal' });

  const form = $('#renewForm');
  const planSel = $('#rnPlan');
  const startInput = $('#rnStart');
  const paidInput = $('#rnPaid');
  const summary = $('#rnSummary');
  const finSummary = $('#rnFinancialSummary');
  const methodGroup = $('#rnMethodGroup');
  const methodInput = $('#rnMethod');
  const msg = $('#rnMsg');
  const submitBtn = $('#rnSubmit');
  let submitting = false;
  const setMsg = (text, isError) => {
    if (!msg) return;
    msg.textContent = text || '';
    msg.hidden = !text;
    msg.className = 'status-line ' + (isError ? 'error-text' : 'success-text');
  };
  const selectedPlan = () => {
    const opt = planSel && planSel.options[planSel.selectedIndex];
    return opt ? { id: opt.value, name: opt.dataset.name || '', days: Number(opt.dataset.days) || 0, price: Number(opt.dataset.price) || 0 } : null;
  };
  const recalc = () => {
    const p = selectedPlan();
    if (!p) return;
    const startDate = String(startInput.value || '');
    const expiry = calculateExpiryDate(startDate, p.days);
    const paidRaw = Number(paidInput && paidInput.value != null && paidInput.value !== '' ? paidInput.value : 0);
    const safePaid = Number.isFinite(paidRaw) && paidRaw > 0 ? paidRaw : 0;
    const thisPeriodBalance = Math.max(0, Math.round((p.price - safePaid) * 100) / 100);
    const combinedOutstanding = Math.round((existingOutstanding + thisPeriodBalance) * 100) / 100;
    const pStatus = Finance.computePaymentStatus(p.price, safePaid);
    const nextStart = $('#rnNextStart'); const nextName = $('#rnNextName');
    if (nextStart) nextStart.textContent = fmtDate(startDate) || '—';
    if (nextName) nextName.textContent = p.name || 'Membership';
    if (summary) {
      summary.innerHTML = `<div><span>Duration</span><strong>${esc(p.days)} Days</strong></div>
        <div><span>New Expiry</span><strong>${expiry ? esc(fmtDate(expiry)) : '—'}</strong></div>
        <div><span>Plan Fee</span><strong class="renew-fee">${esc(money(p.price))}</strong></div>`;
    }
    if (finSummary) {
      finSummary.innerHTML = `<div><span>Existing Outstanding</span><strong>${esc(money(existingOutstanding))}</strong></div>
        <div><span>This Period Balance</span><strong>${esc(money(thisPeriodBalance))}</strong></div>
        <div><span>Combined Outstanding</span><strong class="${combinedOutstanding > 0 ? 'stat-warn' : 'stat-good'}">${esc(money(combinedOutstanding))}</strong></div>
        <div><span>Payment Status</span><strong>${paymentStatusBadge(pStatus)}</strong></div>`;
    }
    if (methodGroup && methodInput) {
      const needsMethod = safePaid > 0;
      methodGroup.hidden = !needsMethod;
      methodInput.disabled = !needsMethod;
      const firstInput = methodGroup.querySelector('input, select');
      if (needsMethod && firstInput) firstInput.setAttribute('aria-required', 'true');
    }
  };
  planSel.addEventListener('change', () => {
    if (paidInput) paidInput.value = '0';
    setMsg('', false);
    recalc();
  });
  startInput.addEventListener('input', () => { setMsg('', false); recalc(); });
  paidInput.addEventListener('input', () => { setMsg('', false); recalc(); });
  $('#rnCancel').addEventListener('click', () => { if (!submitting) closeModal(); });
  $('#rnPayFull').addEventListener('click', () => { const p = selectedPlan(); if (p && paidInput) paidInput.value = String(p.price); recalc(); });
  recalc();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitting) return;
    setMsg('', false);
    const p = selectedPlan();
    if (!p || !p.id) { setMsg('Select a membership plan.', true); return; }
    const startDate = String(startInput.value || '');
    if (!calculateExpiryDate(startDate, p.days)) { setMsg('Select a valid renewal start date.', true); startInput.focus(); return; }
    const validation = Finance.validateRenewalStart({ startDate, durationDays: p.days, member: m, periods: existingPeriods, today: todayStr });
    if (!validation.ok) {
      setMsg(validation.error || 'Choose a valid renewal start date.', true);
      if (validation.minStartDate) startInput.min = validation.minStartDate;
      startInput.focus();
      return;
    }
    const paidRaw = String(paidInput.value ?? '').trim();
    const paid = paidRaw === '' ? 0 : Number(paidRaw);
    if (!Number.isFinite(paid) || paid < 0 || Finance.toPaise(paid) > Finance.toPaise(p.price)) {
      setMsg(`Amount paid must be between ${money(0)} and ${money(p.price)}.`, true); paidInput.focus(); return;
    }
    const paymentDate = String($('#rnPayDate').value || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) { setMsg('Enter a valid payment date.', true); return; }
    submitting = true;
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Renewing…'; }
    try {
      const res = await authorizedPost('/api/renew-membership', {
        memberDocId,
        planId: p.id,
        startDate,
        amountPaid: paid,
        paymentMethod: paid > 0 ? String($('#rnMethod').value || 'Cash') : 'Cash',
        paymentDate,
        notes: String($('#rnNotes').value || '').trim(),
        idempotencyKey,
      });
      invalidateLedger();
      closeModal();
      const expiryText = fmtDate(res.period && res.period.expiryDate);
      toast(res.payment
        ? `Membership renewed until ${expiryText}. Payment of ${money(res.payment.amount)} recorded.`
        : `Membership renewed until ${expiryText}. No payment recorded (Pending).`);
      await renderView(currentView);
    } catch (err) {
      console.error('Membership renewal failed:', err && err.code);
      submitting = false;
      setMsg(friendlyError(err, 'Could not renew the membership. Please try again.'), true);
      if (submitBtn && document.contains(submitBtn)) { submitBtn.disabled = false; submitBtn.textContent = 'Confirm Renewal'; }
    }
  });
}

async function editMember(id) {
  const d = await db.collection('members').doc(id).get();
  if (!d.exists) { toast('Member not found.'); return; }
  await memberForm({ id: d.id, ...d.data() });
}

async function deleteMember(id) {
  const d = await db.collection('members').doc(id).get();
  if (!d.exists) { toast('Member not found.'); return; }
  const name = d.data().name || 'this member';
  if (!confirm(`Archive member "${name}"? Their record, payment history and membership history will be retained.`)) return;
  await db.collection('members').doc(id).update({ inactive: true, active: false, status: 'Inactive', membershipStatus: 'Inactive', archivedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  invalidateLedger();
  toast('Member archived. History retained.');
  await renderView(currentView);
}

async function nextMemberId() {
  const s = await db.collection('members').get();
  let max = 0;
  s.docs.forEach((d) => {
    const m = String(d.data().memberId || '');
    const n = parseInt((m.match(/\d+/) || ['0'])[0], 10);
    if (n > max) max = n;
  });
  return 'M' + String(max + 1).padStart(4, '0');
}

async function memberForm(m = null) {
  const plansSnap = await db.collection('plans').get();
  const plans = plansSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => ((Number(a.order) || Number(a.days) || 0) - (Number(b.order) || Number(b.days) || 0)));

  const currentPlanMatched = Boolean(m) && plans.some((p) => (m.planId && m.planId === p.id) || (!m.planId && m.plan === p.name));
  let planOpts = '';
  if (m && m.plan && !currentPlanMatched) {
    planOpts += `<option value="${esc(m.planId || '')}" data-name="${esc(m.plan || '')}" data-price="${esc(Number(m.totalFee) || 0)}" data-days="0" selected>Current plan: ${esc(m.plan)}${m.planId ? '' : ' (not found in Membership Plans)'}</option>`;
  }
  planOpts += plans.map((p) => {
    const selected = Boolean(m) && currentPlanMatched && ((m.planId && m.planId === p.id) || (!m.planId && m.plan === p.name));
    return `<option value="${esc(p.id)}" data-name="${esc(p.name || '')}" data-price="${esc(Number(p.price) || 0)}" data-days="${esc(Number(p.days) || 0)}"${selected ? ' selected' : ''}>${esc(p.name || 'Unnamed plan')} - ${esc(money(p.price))} (${esc(Number(p.days) || 0)} days)</option>`;
  }).join('');
  if (!plans.length && !m) {
    planOpts = '<option value="" data-name="" data-price="0" data-days="0">No plans found — add plans in Membership Plans first</option>';
  }

  const defaultId = m?.memberId || await nextMemberId();
  const gender = m?.gender || '';
  const genderList = ['Male', 'Female', 'Other'].includes(gender) ? ['', 'Male', 'Female', 'Other'] : ['', gender, 'Male', 'Female', 'Other'];
  const existingHasPeriod = Boolean(m && m.currentPeriodId);
  const idempotencyKey = randomKey();

  showModal(`
    <h3 class="member-dialog-title"><span aria-hidden="true">♙</span> ${m ? 'Edit Member' : 'Add New Member'}</h3>
    <p class="renew-member-caption">${m ? 'Update member information' : 'Register a member at IRONX'}</p>
    <form id="memberForm" class="member-form" novalidate>
      <h4 class="member-section-label">01 · Member information</h4>
      <div class="form-row member-compact-grid">
        <div class="form-group"><label for="mfMemberId">Member ID *</label><input id="mfMemberId" name="memberId" value="${esc(defaultId)}" maxlength="32"${m ? ' disabled' : ''} required></div>
        <div class="form-group"><label for="mfName">Full name *</label><input id="mfName" name="name" value="${esc(m?.name || '')}" maxlength="80" required></div>
        <div class="form-group"><label for="mfPhone">Mobile number *</label><input id="mfPhone" name="phone" value="${esc(m?.phone || '')}" maxlength="16" inputmode="tel" autocomplete="tel" placeholder="10-digit mobile number or +91…" required></div>
        <div class="form-group"><label for="mfGender">Gender *</label><select id="mfGender" name="gender" required><option value="">Select gender</option>${optionList(['Male', 'Female', 'Other'], gender)}</select></div>
      </div>
      <h4 class="member-section-label">02 · Membership details</h4>
      <div class="form-group"><label for="planSelect">Membership plan *</label><select name="planId" id="planSelect"${m ? ' disabled' : ''}>${planOpts}</select></div>
      <div class="form-row member-compact-grid">
        <div class="form-group"><label for="startDate">Joining date *</label><input type="date" name="startDate" id="startDate" value="${esc(m?.startDate || m?.joiningDate || today())}"${m ? ' disabled' : ''} required><input type="hidden" name="joiningDate" id="mfJoiningDate" value="${esc(m?.joiningDate || m?.startDate || today())}"></div>
        <div class="form-group"><label for="expiryDate">Calculated expiry</label><input type="date" name="expiryDate" id="expiryDate" value="${esc(m?.expiryDate || '')}"${m ? ' disabled' : ' readonly tabindex="-1" aria-readonly="true"'} required></div>
      </div>
      <h4 class="member-section-label">03 · Payment details</h4>
      ${!m ? `<div class="member-fee-cards"><div><span>Plan fee</span><strong id="mfPlanFee">₹0</strong></div><div><span>Amount paid</span><strong id="mfPaidFee">₹0</strong></div><div><span>Pending fee</span><strong id="mfPendingFee">₹0</strong></div></div>
      <div class="form-group"><label for="amountPaid">Amount received (₹)</label><div class="renew-paid-control"><input type="number" name="amountPaid" id="amountPaid" min="0" step="0.01" value="0"><button type="button" class="btn btn-outline" id="mfPayFull">Pay Full</button></div><div class="member-payment-status"><span>Payment status</span><strong id="mfPaymentStatus"></strong></div></div>
      <div id="mfReceivedDetails" class="form-row member-compact-grid" hidden><div class="form-group"><label for="mfPayMethod">Payment method *</label><select id="mfPayMethod" name="paymentMethod"><option>Cash</option><option>UPI</option></select></div><div class="form-group"><label for="mfPayDate">Payment date *</label><input id="mfPayDate" name="paymentDate" type="date" value="${esc(today())}"></div></div>
      <input type="hidden" name="totalFee" id="totalFee" value="0"><input type="hidden" name="pendingBalance" id="pendingBalance" value="0">` : `<div class="form-row"><div class="form-group"><label for="totalFee">Total Fee (₹)</label><input type="number" name="totalFee" id="totalFee" value="${esc(m?.totalFee ?? 0)}" disabled></div><div class="form-group"><label for="amountPaid">Amount Paid (₹)</label><input type="number" name="amountPaid" id="amountPaid" value="${esc(m?.amountPaid ?? 0)}" disabled></div></div><input type="hidden" name="pendingBalance" id="pendingBalance" value="${esc(m?.pendingBalance ?? 0)}">`}
      ${!m ? `<div class="form-row">
        <div class="form-group"><label for="mfPayMethod">Payment Method (for Amount Paid now)</label><select id="mfPayMethod" name="paymentMethod"><option>Cash</option><option>UPI</option><option>Card</option><option>Bank Transfer</option></select></div>
        <div class="form-group"><label for="mfPayDate">Payment Date</label><input id="mfPayDate" name="paymentDate" type="date" value="${esc(today())}"></div>
      </div>
      <div class="editor-note">Adding a member creates the member record, the first membership period and (when Amount Paid is more than ₹0) a payment receipt. Expiry is calculated inclusively from the plan duration.</div>` : (existingHasPeriod
        ? '<div class="editor-note">This member already has membership period history. Editing plan/dates/fees here only corrects the member summary and does not rewrite past periods; use <b>Renew Membership</b> to add a new period.</div>'
        : '<div class="editor-note">Legacy member record (no membership periods yet). Set the real plan, dates and fees here, or use <b>Renew Membership</b> to start the period history.</div>')}
      <details class="member-extra-details"><summary>Additional details &amp; WhatsApp consent</summary>
        <div class="form-row member-compact-grid"><div class="form-group"><label for="mfFather">Father / Guardian</label><input id="mfFather" name="fatherName" value="${esc(m?.fatherName || '')}" maxlength="80"></div><div class="form-group"><label for="mfDob">Date of birth</label><input id="mfDob" type="date" name="dob" value="${esc(m?.dob || '')}"></div><div class="form-group"><label for="mfEmergency">Emergency contact</label><input id="mfEmergency" name="emergency" value="${esc(m?.emergency || '')}" maxlength="24"></div><div class="form-group"><label for="mfWhatsApp">WhatsApp number</label><input id="mfWhatsApp" name="whatsapp" value="${esc(m?.whatsapp || m?.phone || '')}" maxlength="16" inputmode="tel"></div></div>
        <div class="form-group"><label for="mfAddress">Address</label><textarea id="mfAddress" name="address">${esc(m?.address || '')}</textarea></div>
        <label class="check-label"><input type="checkbox" name="whatsappConsent"${m?.whatsappConsent === true ? ' checked' : ''}> Membership service messages consent</label><label class="check-label"><input type="checkbox" name="whatsappMarketingConsent"${m?.whatsappMarketingConsent === true ? ' checked' : ''}> Promotional marketing consent</label><span class="field-help">Both consents are independent. Leave unchecked unless the member agrees.</span>
      </details>
      ${!m ? '' : '<div class="member-avatar member-avatar--form" aria-hidden="true">' + esc(memberInitials(m?.name || 'Member')) + '</div>'}
      <div class="form-group"><label for="mfNotes">Notes</label><textarea id="mfNotes" name="notes">${esc(m?.notes || '')}</textarea></div>
      <p id="memberFormMsg" class="status-line" role="status" hidden></p>
      <div class="modal-actions">
        <button type="button" class="btn btn-outline" id="mfCancel">Cancel</button>
        <button type="submit" class="btn btn-gold">${m ? 'Update' : 'Save Member'}</button>
      </div>
    </form>`);

  const form = $('#memberForm');
  const planSel = $('#planSelect');
  const startInput = $('#startDate');
  const expiryInput = $('#expiryDate');
  const totalInput = $('#totalFee');
  const paidInput = $('#amountPaid');
  const pendingInput = $('#pendingBalance');
  const formMsg = $('#memberFormMsg');
  const setFormMsg = (text, isError) => {
    if (!formMsg) return;
    formMsg.textContent = text || '';
    formMsg.hidden = !text;
    formMsg.className = 'status-line ' + (isError ? 'error-text' : 'success-text');
  };
  const cancelBtn = $('#mfCancel');
  if (cancelBtn) cancelBtn.addEventListener('click', closeModal);

  function recalcPending() {
    const t = Number(totalInput?.value) || 0;
    const p = Number(paidInput?.value) || 0;
    const due = Math.max(0, Math.round((t - p) * 100) / 100);
    if (pendingInput) pendingInput.value = String(due);
    const planFee = $('#mfPlanFee'); const paidFee = $('#mfPaidFee'); const pendingFee = $('#mfPendingFee');
    const paymentStatus = $('#mfPaymentStatus');
    if (planFee) planFee.textContent = money(t);
    if (paidFee) paidFee.textContent = money(p);
    if (pendingFee) { pendingFee.textContent = money(due); pendingFee.classList.toggle('settled', due === 0); }
    if (paymentStatus) paymentStatus.innerHTML = paymentStatusBadge(computePaymentStatus(t, p));
    const receivedDetails = $('#mfReceivedDetails');
    if (receivedDetails) receivedDetails.hidden = p <= 0;
  }

  function recalcExpiry() {
    const opt = planSel ? planSel.options[planSel.selectedIndex] : null;
    const days = opt ? Number(opt.dataset.days) || 0 : 0;
    if (startInput && startInput.value && days && expiryInput) {
      expiryInput.value = calculateExpiryDate(startInput.value, days);
    }
  }

  function applyPlan() {
    const opt = planSel ? planSel.options[planSel.selectedIndex] : null;
    if (!opt || !opt.value) return;
    const days = Number(opt.dataset.days) || 0;
    const price = Number(opt.dataset.price) || 0;
    if (days > 0) {
      recalcExpiry();
      if (totalInput) totalInput.value = String(price);
      recalcPending();
    }
  }

  if (planSel) planSel.addEventListener('change', () => { setFormMsg('', false); applyPlan(); });
  if (startInput) startInput.addEventListener('input', () => { setFormMsg('', false); recalcExpiry(); });
  if (startInput) startInput.addEventListener('change', () => { const joining = $('#mfJoiningDate'); if (joining) joining.value = startInput.value; });
  if (paidInput) paidInput.addEventListener('input', () => { setFormMsg('', false); recalcPending(); });
  if (totalInput) totalInput.addEventListener('input', () => { setFormMsg('', false); recalcPending(); });
  $('#mfPayFull')?.addEventListener('click', () => { if (paidInput && totalInput) paidInput.value = totalInput.value; recalcPending(); });
  if (!m) applyPlan();
  recalcPending();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setFormMsg('', false);
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const fd = new FormData(form);
      const data = Object.fromEntries(fd.entries());
      if (m) ['plan', 'planId', 'startDate', 'expiryDate', 'totalFee', 'amountPaid', 'pendingBalance', 'memberId'].forEach((key) => { delete data[key]; });
      data.whatsappConsent = fd.has('whatsappConsent');
      data.whatsappMarketingConsent = fd.has('whatsappMarketingConsent');
      data.whatsappConsentSource = data.whatsappConsent ? (m ? 'owner_edit' : 'owner_add_member') : (m?.whatsappConsent ? 'owner_withdrawal' : null);
      data.whatsappConsentAt = data.whatsappConsent || m?.whatsappConsent ? new Date().toISOString() : null;
      data.whatsappMarketingConsentSource = data.whatsappMarketingConsent ? (m ? 'owner_edit' : 'owner_add_member') : (m?.whatsappMarketingConsent ? 'owner_withdrawal' : null);
      data.whatsappMarketingConsentAt = data.whatsappMarketingConsent || m?.whatsappMarketingConsent ? new Date().toISOString() : null;
      const whatsappDigits = String(data.whatsapp || data.phone || '').replace(/\D/g, '');
      data.whatsappNormalized = whatsappDigits.length === 10 && /^[6-9]/.test(whatsappDigits) ? `91${whatsappDigits}` : whatsappDigits;
      delete data.paymentMethod;
      delete data.paymentDate;
      delete data.pendingBalance;
      const opt = planSel ? planSel.options[planSel.selectedIndex] : null;
      const planId = opt ? String(opt.value || '') : '';
      const planName = opt ? String(opt.dataset.name || '') : '';
      if (!m) {
        ['totalFee', 'amountPaid'].forEach((key) => { data[key] = Number(data[key]) || 0; });
        data.plan = planName;
        data.planId = planId;
      }
      data.updatedAt = new Date().toISOString();

      if (m) {
        await db.collection('members').doc(m.id).update(data);
        invalidateLedger();
        toast('Member updated');
        closeModal();
        await renderView(currentView);
        return;
      }

      // New member: server creates member + first membership period + optional payment atomically.
      if (!planId) {
        setFormMsg('Select a membership plan before saving.', true);
        return;
      }
      const startDate = String(data.startDate || '');
      if (!calculateExpiryDate(startDate, Number(opt.dataset.days) || 0)) {
        setFormMsg('Select a valid start date. The expiry date is calculated from the plan.', true);
        return;
      }
      if (!Number.isFinite(data.totalFee) || data.totalFee < 0) {
        setFormMsg('Enter a valid total fee.', true);
        return;
      }
      if (!Number.isFinite(data.amountPaid) || data.amountPaid < 0 || Math.round(data.amountPaid * 100) > Math.round(data.totalFee * 100)) {
        setFormMsg('Amount paid must be between ₹0 and the total fee.', true);
        return;
      }
      const paymentDate = String($('#mfPayDate')?.value || today());
      const res = await authorizedPost('/api/create-member', {
        memberId: String(data.memberId || ''),
        name: String(data.name || ''),
        fatherName: String(data.fatherName || ''),
        phone: String(data.phone || ''),
        whatsapp: String(data.whatsapp || data.phone || ''),
        whatsappConsent: Boolean(data.whatsappConsent),
        whatsappMarketingConsent: Boolean(data.whatsappMarketingConsent),
        emergency: String(data.emergency || ''),
        gender: String(data.gender || ''),
        dob: String(data.dob || ''),
        joiningDate: String(data.joiningDate || today()),
        address: String(data.address || ''),
        notes: String(data.notes || ''),
        planId,
        startDate,
        totalFee: data.totalFee,
        amountPaid: data.amountPaid,
        paymentMethod: String($('#mfPayMethod')?.value || 'Cash'),
        paymentDate,
        idempotencyKey,
      });
      invalidateLedger();
      closeModal();
      toast(`Member added. Valid through ${fmtDate(res.period && res.period.expiryDate)}. No receipt was generated automatically.`);
      await renderView(currentView);
    } catch (err) {
      console.error('Member save failed:', err && err.code);
      setFormMsg(err?.code === 'PLAN_PRICE_CHANGED' && Number.isFinite(err.currentPrice)
        ? `The plan price changed to ${money(err.currentPrice)}. Review the plan price and reopen this form to confirm before saving.`
        : friendlyError(err, 'Could not save the member. Please try again.'), true);
    } finally {
      if (submitBtn && document.contains(submitBtn)) submitBtn.disabled = false;
    }
  });
}

/* --------------------------------------------------------------------------
   Membership plans (public homepage reads this collection via the API)
   -------------------------------------------------------------------------- */

function planSortValue(p) {
  const order = Number(p.order);
  return Number.isFinite(order) ? order : (Number(p.days) || 0);
}

async function renderPlans() {
  const snap = await db.collection('plans').get();
  const arr = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => planSortValue(a) - planSortValue(b)
      || (Number(a.days) || 0) - (Number(b.days) || 0)
      || String(a.name || '').localeCompare(String(b.name || '')));

  content().innerHTML = `
    <div class="search-bar" style="flex-wrap:wrap;align-items:center">
      <p style="flex:1;min-width:200px;margin:0;color:var(--muted);font-size:14px">Plans saved here are the only source for prices on the public website. Nothing is hardcoded or auto-created.</p>
      <button class="btn btn-gold" id="addPlanBtn" type="button" style="width:auto">+ Add Plan</button>
    </div>
    ${arr.length ? `<div class="card"><table>
      <thead><tr><th>Name</th><th>Duration (days)</th><th>Price</th><th>Website label</th><th>Order</th><th>Website</th><th>Promotion</th><th>Actions</th></tr></thead>
      <tbody>${arr.map((p) => `<tr>
        <td>${esc(p.name)}${p.popular === true ? ' <span class="badge badge--gold">Popular</span>' : ''}</td>
        <td>${esc(p.days)}</td>
        <td>${esc(money(p.price))}</td>
        <td>${esc(p.durationLabel || '—')}</td>
        <td>${esc(Number.isFinite(Number(p.order)) ? Number(p.order) : '—')}</td>
        <td>${p.active === false ? '<span class="badge badge--off">Hidden</span>' : '<span class="badge badge--on">Visible</span>'}</td>
        <td>${p.promotionEnabled === true ? '<span class="badge badge--gold">Bonus offer</span>' : '—'}</td>
        <td><div class="row-actions">
          <button class="btn btn-sm" type="button" data-action="edit" data-id="${esc(p.id)}">Edit</button>
          <button class="btn btn-sm btn-danger" type="button" data-action="delete" data-id="${esc(p.id)}">Del</button>
        </div></td>
      </tr>`).join('')}</tbody>
    </table></div>` : `<div class="card"><div class="empty-box">
      <strong>No membership plans yet</strong>
      <p>Add your real plans with their name, duration and price. Until then, the public homepage shows a clear contact message instead of any price.</p>
    </div></div>`}`;

  const addBtn = $('#addPlanBtn');
  if (addBtn) addBtn.addEventListener('click', () => planForm());

  bindActions(content(), async (action, id) => {
    if (action === 'edit') {
      const d = await db.collection('plans').doc(id).get();
      if (!d.exists) { toast('Plan not found.'); return; }
      planForm({ id: d.id, ...d.data() });
    } else if (action === 'delete') {
      const d = await db.collection('plans').doc(id).get();
      if (!d.exists) { toast('Plan not found.'); return; }
      const name = d.data().name || 'this plan';
      if (!confirm(`Delete plan "${name}"? It will be removed from the public website too.`)) return;
      await db.collection('plans').doc(id).delete();
      toast('Plan deleted');
      await renderPlans();
    }
  });
}

function planForm(p = null) {
  const benefitsText = Array.isArray(p?.benefits)
    ? p.benefits.join('\n')
    : (typeof p?.benefits === 'string' ? p.benefits : '');
  const isActive = p ? p.active !== false : true;
  const isPopular = p?.popular === true;
  const isPromotionEnabled = p?.promotionEnabled === true;
  const orderValue = p && Number.isFinite(Number(p.order)) ? Number(p.order) : '';

  showModal(`
    <h3>${p ? 'Edit' : 'Add'} Plan</h3>
    <form id="planForm">
      <div class="form-group"><label for="pfName">Name</label><input id="pfName" name="name" value="${esc(p?.name || '')}" maxlength="80" required></div>
      <div class="form-row">
        <div class="form-group"><label for="pfDays">Duration (days)</label><input id="pfDays" type="number" name="days" min="1" step="1" value="${esc(p?.days ?? 30)}" required></div>
        <div class="form-group"><label for="pfPrice">Price (₹)</label><input id="pfPrice" type="number" name="price" min="0" step="0.01" value="${esc(p?.price ?? '')}" required></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="pfLabel">Website duration label (optional)</label><input id="pfLabel" name="durationLabel" maxlength="40" value="${esc(p?.durationLabel || '')}" placeholder="e.g. 3 Months"><span class="field-help">Shown on the plan card. If blank, it is derived from the number of days.</span></div>
        <div class="form-group"><label for="pfOrder">Order on website (optional)</label><input id="pfOrder" type="number" name="order" step="1" value="${esc(orderValue)}" placeholder="Defaults to duration in days"><span class="field-help">Lower numbers appear first.</span></div>
      </div>
      <div class="form-group"><label for="pfBenefits">Benefits (optional, one per line)</label><textarea id="pfBenefits" name="benefits" rows="4" placeholder="Full gym floor access&#10;Locker &amp; shower access">${esc(benefitsText)}</textarea><span class="field-help">Up to 12 lines. Leave blank to hide the benefits list for this plan.</span></div>
      <div class="form-group">
        <div class="check-row">
          <label class="check-label"><input type="checkbox" name="popular"${isPopular ? ' checked' : ''}> Show as “Popular” on the website</label>
          <label class="check-label"><input type="checkbox" name="active"${isActive ? ' checked' : ''}> Visible on the website</label>
          <label class="check-label"><input type="checkbox" name="promotionEnabled"${isPromotionEnabled ? ' checked' : ''}> Offer as a promotional bonus-validity option</label>
        </div>
      </div>
      <button type="submit" class="btn btn-gold">Save</button>
    </form>`);

  const form = $('#planForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = form.querySelector('button[type="submit"]');
    const name = String(form.elements.name.value || '').trim();
    const days = Number(form.elements.days.value);
    const price = Number(form.elements.price.value);
    if (!name || !Number.isFinite(days) || days < 1 || !Number.isFinite(price) || price < 0) {
      toast('Enter a valid name, duration in days and price.');
      return;
    }
    if (submitBtn) submitBtn.disabled = true;
    try {
      const fd = new FormData(form);
      const orderRaw = String(fd.get('order') || '').trim();
      const benefits = String(fd.get('benefits') || '')
        .split(/\r?\n/)
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 12)
        .map((line) => line.slice(0, 140));
      const data = {
        name: name.slice(0, 80),
        days: Math.round(days),
        price,
        durationLabel: String(fd.get('durationLabel') || '').replace(/\s+/g, ' ').trim().slice(0, 40),
        benefits,
        order: orderRaw !== '' && Number.isFinite(Number(orderRaw)) ? Number(orderRaw) : Math.round(days),
        popular: fd.get('popular') === 'on',
        active: fd.get('active') === 'on',
        promotionEnabled: fd.get('promotionEnabled') === 'on',
        updatedAt: new Date().toISOString(),
      };
      if (p) {
        await db.collection('plans').doc(p.id).update(data);
        toast('Plan updated');
      } else {
        await db.collection('plans').add(data);
        toast('Plan added');
      }
      closeModal();
      await renderPlans();
    } catch (err) {
      console.error('Plan save failed:', err && err.code);
      toast(friendlyError(err, 'Could not save the plan.'));
      if (submitBtn && document.contains(submitBtn)) submitBtn.disabled = false;
    }
  });
}

/* --------------------------------------------------------------------------
   Website content editor (siteContent/main)
   Public homepage reads this via /api/public-site-data; gymInfo/main stays
   the verified core info used by Settings and the AI assistant.
   -------------------------------------------------------------------------- */

function isSafeLink(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return true;
  if (/^\/(?!\/)/.test(s)) return true;
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch (_) {
    return false;
  }
}

function parseJsonArrayText(raw, label) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return { value: [] };
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch (_) {
    return { error: `${label}: this is not valid JSON. Check the commas, quotes and brackets, or clear the box to remove all items.` };
  }
  if (!Array.isArray(parsed)) {
    return { error: `${label}: expected a list (JSON array) starting with [ and ending with ].` };
  }
  return { value: parsed };
}

function buildWebsiteContent(input, existingContact) {
  const heroImageUrl = String(input.heroImageUrl || '').trim();
  const aboutImageUrl = String(input.aboutImageUrl || '').trim();
  const mapUrl = String(input.mapUrl || '').trim();
  const socials = {
    instagram: String(input.instagram || '').trim(),
    facebook: String(input.facebook || '').trim(),
    youtube: String(input.youtube || '').trim(),
  };

  const linkChecks = [
    ['heroImageUrl', 'Hero image URL', heroImageUrl],
    ['aboutImageUrl', 'About image URL', aboutImageUrl],
    ['mapUrl', 'Map link', mapUrl],
    ['instagram', 'Instagram link', socials.instagram],
    ['facebook', 'Facebook link', socials.facebook],
    ['youtube', 'YouTube link', socials.youtube],
  ];
  for (const [field, label, value] of linkChecks) {
    if (!isSafeLink(value)) {
      return { error: `${label} must be a full http:// or https:// link (or a /path on this site), or left blank.`, field };
    }
  }

  // Facilities: [{ title, description, imageUrl }]
  const facRes = parseJsonArrayText(input.facilitiesJson, 'Facilities');
  if (facRes.error) return { error: facRes.error, field: 'facilitiesJson' };
  const facilities = [];
  for (let i = 0; i < facRes.value.length; i += 1) {
    const item = facRes.value[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `Facilities item ${i + 1} must be an object with a "title".`, field: 'facilitiesJson' };
    }
    const title = cleanText(item.title, 80);
    if (!title) return { error: `Facilities item ${i + 1} needs a non-empty "title".`, field: 'facilitiesJson' };
    const imageUrl = String(item.imageUrl || '').trim();
    if (!isSafeLink(imageUrl)) {
      return { error: `Facilities item ${i + 1}: "imageUrl" must be an http:// or https:// link, or left blank.`, field: 'facilitiesJson' };
    }
    facilities.push({ title, description: cleanText(item.description, 240), imageUrl });
  }
  if (facilities.length > 12) {
    return { error: 'Facilities: the website shows up to 12 items. Please remove the extras.', field: 'facilitiesJson' };
  }

  // Trainers: [{ name, role, bio, imageUrl }]
  const trRes = parseJsonArrayText(input.trainersJson, 'Trainers');
  if (trRes.error) return { error: trRes.error, field: 'trainersJson' };
  const trainers = [];
  for (let i = 0; i < trRes.value.length; i += 1) {
    const item = trRes.value[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `Trainers item ${i + 1} must be an object with a "name".`, field: 'trainersJson' };
    }
    const name = cleanText(item.name, 80);
    if (!name) return { error: `Trainers item ${i + 1} needs a non-empty "name".`, field: 'trainersJson' };
    const imageUrl = String(item.imageUrl || '').trim();
    if (!isSafeLink(imageUrl)) {
      return { error: `Trainers item ${i + 1}: "imageUrl" must be an http:// or https:// link, or left blank.`, field: 'trainersJson' };
    }
    trainers.push({
      name,
      role: cleanText(item.role, 80),
      bio: cleanText(item.bio, 280),
      imageUrl,
    });
  }
  if (trainers.length > 12) {
    return { error: 'Trainers: the website shows up to 12 profiles. Please remove the extras.', field: 'trainersJson' };
  }

  // Gallery: [{ imageUrl, caption }]
  const galRes = parseJsonArrayText(input.galleryJson, 'Gallery');
  if (galRes.error) return { error: galRes.error, field: 'galleryJson' };
  const gallery = [];
  for (let i = 0; i < galRes.value.length; i += 1) {
    const item = galRes.value[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `Gallery item ${i + 1} must be an object with an "imageUrl".`, field: 'galleryJson' };
    }
    const imageUrl = String(item.imageUrl || '').trim();
    if (!imageUrl || !isSafeLink(imageUrl)) {
      return { error: `Gallery item ${i + 1} needs an "imageUrl" that starts with http:// or https://.`, field: 'galleryJson' };
    }
    gallery.push({ imageUrl, caption: cleanText(item.caption, 140) });
  }
  if (gallery.length > 30) {
    return { error: 'Gallery: the website shows up to 30 photos. Please remove the extras.', field: 'galleryJson' };
  }

  // Testimonials: [{ name, message, rating }]
  const tstRes = parseJsonArrayText(input.testimonialsJson, 'Testimonials');
  if (tstRes.error) return { error: tstRes.error, field: 'testimonialsJson' };
  const testimonials = [];
  for (let i = 0; i < tstRes.value.length; i += 1) {
    const item = tstRes.value[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `Testimonial ${i + 1} must be an object with "name" and "message".`, field: 'testimonialsJson' };
    }
    const name = cleanText(item.name, 80);
    const message = cleanText(item.message, 600);
    if (!name || !message) {
      return { error: `Testimonial ${i + 1} needs both a "name" and a "message".`, field: 'testimonialsJson' };
    }
    let rating = Number(item.rating);
    if (!Number.isFinite(rating)) rating = 5;
    rating = Math.min(5, Math.max(1, Math.round(rating)));
    testimonials.push({ name, message, rating });
  }
  if (testimonials.length > 20) {
    return { error: 'Testimonials: the website shows up to 20 stories. Please remove the extras.', field: 'testimonialsJson' };
  }

  const baseContact = existingContact && typeof existingContact === 'object' ? existingContact : {};
  const contact = {
    ...baseContact,
    mapUrl,
    socials: { ...(baseContact.socials && typeof baseContact.socials === 'object' ? baseContact.socials : {}), ...socials },
  };

  return {
    data: {
      heroImageUrl,
      aboutImageUrl,
      about: {
        title: cleanText(input.aboutTitle, 140),
        body: cleanMultiline(input.aboutBody, 900),
      },
      contact,
      facilities,
      trainers,
      gallery,
      testimonials,
      updatedAt: new Date().toISOString(),
    },
  };
}

async function renderWebsite() {
  const d = await db.collection('siteContent').doc('main').get();
  const s = d.exists && d.data() && typeof d.data() === 'object' ? d.data() : {};
  const about = s.about && typeof s.about === 'object' ? s.about : {};
  const contact = s.contact && typeof s.contact === 'object' ? s.contact : {};
  const socials = contact.socials && typeof contact.socials === 'object' ? contact.socials : {};
  const jsonBox = (value) => esc(JSON.stringify(Array.isArray(value) ? value : [], null, 2));

  content().innerHTML = `
    <div class="card">
      <h3>Website Content</h3>
      <div class="editor-note">
        Optional content for the public homepage. Leave a list empty (<code>[]</code>) to hide that section or show the honest “coming soon” state. Membership prices come from <b>Membership Plans</b>; phone, address, timings, email and WhatsApp come from <b>Gym Info</b>. Changes can take a few minutes to appear on the live site because of caching.
      </div>
      <form id="websiteForm" novalidate>
        <div class="editor-section">
          <h4>Images &amp; About section</h4>
          <div class="form-row">
            <div class="form-group"><label for="wcHero">Hero image URL (optional)</label><input id="wcHero" name="heroImageUrl" value="${esc(s.heroImageUrl || '')}" placeholder="https://..."><span class="field-help">Wide gym photo. Leave blank to keep the current default hero image.</span></div>
            <div class="form-group"><label for="wcAboutImg">About image URL (optional)</label><input id="wcAboutImg" name="aboutImageUrl" value="${esc(s.aboutImageUrl || '')}" placeholder="https://..."><span class="field-help">Leave blank to keep the current default image.</span></div>
          </div>
          <div class="form-group"><label for="wcAboutTitle">About heading (optional)</label><input id="wcAboutTitle" name="aboutTitle" maxlength="140" value="${esc(about.title || '')}" placeholder="Built for strength. Driven by discipline."></div>
          <div class="form-group"><label for="wcAboutBody">About paragraph (optional)</label><textarea id="wcAboutBody" name="aboutBody" rows="3" maxlength="900" placeholder="Short introduction shown in the About section.">${esc(about.body || '')}</textarea><span class="field-help">Leave blank to use the default About text.</span></div>
        </div>

        <div class="editor-section">
          <h4>Map &amp; social links</h4>
          <div class="form-group"><label for="wcMap">Google Maps link (optional)</label><input id="wcMap" name="mapUrl" value="${esc(contact.mapUrl || '')}" placeholder="https://maps.app.goo.gl/..."><span class="field-help">Leave blank to use an automatic Google Maps search for the gym name and address.</span></div>
          <div class="form-row">
            <div class="form-group"><label for="wcInstagram">Instagram link (optional)</label><input id="wcInstagram" name="instagram" value="${esc(socials.instagram || '')}" placeholder="https://instagram.com/..."></div>
            <div class="form-group"><label for="wcFacebook">Facebook link (optional)</label><input id="wcFacebook" name="facebook" value="${esc(socials.facebook || '')}" placeholder="https://facebook.com/..."></div>
          </div>
          <div class="form-group"><label for="wcYoutube">YouTube link (optional)</label><input id="wcYoutube" name="youtube" value="${esc(socials.youtube || '')}" placeholder="https://youtube.com/..."></div>
        </div>

        <div class="editor-section">
          <h4>Facilities</h4>
          <div class="form-group">
            <label for="wcFacilities">Facilities list (JSON, optional)</label>
            <textarea id="wcFacilities" name="facilitiesJson" class="mono" rows="7" spellcheck="false" placeholder='[{"title":"Strength floor","description":"What it includes","imageUrl":""}]'>${jsonBox(s.facilities)}</textarea>
            <span class="field-help">Up to 12 items: <code>{"title":"...","description":"...","imageUrl":"https://..."}</code>. Only list facilities that actually exist at the gym. Leave <code>[]</code> to show “Facility details are being updated”.</span>
          </div>
        </div>

        <div class="editor-section">
          <h4>Trainers</h4>
          <div class="form-group">
            <label for="wcTrainers">Trainers list (JSON, optional)</label>
            <textarea id="wcTrainers" name="trainersJson" class="mono" rows="6" spellcheck="false" placeholder='[{"name":"Trainer name","role":"Strength coach","bio":"Short bio","imageUrl":"https://..."}]'>${jsonBox(s.trainers)}</textarea>
            <span class="field-help">Up to 12 profiles: <code>{"name":"...","role":"...","bio":"...","imageUrl":"https://..."}</code>. The Trainers section stays hidden until at least one profile is added.</span>
          </div>
        </div>

        <div class="editor-section">
          <h4>Gallery</h4>
          <div class="form-group">
            <label for="wcGallery">Gallery photos (JSON, optional)</label>
            <textarea id="wcGallery" name="galleryJson" class="mono" rows="7" spellcheck="false" placeholder='[{"imageUrl":"https://...","caption":"Photo caption"}]'>${jsonBox(s.gallery)}</textarea>
            <span class="field-help">Up to 30 real gym photos: <code>{"imageUrl":"https://...","caption":"..."}</code>. <code>imageUrl</code> is required. Leave <code>[]</code> to show “Gallery coming soon”.</span>
          </div>
        </div>

        <div class="editor-section">
          <h4>Testimonials</h4>
          <div class="form-group">
            <label for="wcTestimonials">Member stories (JSON, optional)</label>
            <textarea id="wcTestimonials" name="testimonialsJson" class="mono" rows="6" spellcheck="false" placeholder='[{"name":"Member name","message":"Their experience in their own words","rating":5}]'>${jsonBox(s.testimonials)}</textarea>
            <span class="field-help">Up to 20 real member stories: <code>{"name":"...","message":"...","rating":5}</code> (rating 1–5). Only publish experiences you have permission to share. Leave <code>[]</code> to hide testimonials.</span>
          </div>
        </div>

        <div class="row-actions" style="align-items:center">
          <button type="submit" class="btn btn-gold" id="websiteSave" style="width:auto">Save Website Content</button>
          <a class="btn btn-outline" href="/" target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;text-decoration:none">Preview Website ↗</a>
        </div>
        <p id="websiteMsg" class="status-line" role="status" hidden></p>
      </form>
    </div>`;

  const form = $('#websiteForm');
  const msg = $('#websiteMsg');
  const saveBtn = $('#websiteSave');

  const setMsg = (text, isError) => {
    if (!msg) return;
    msg.textContent = text || '';
    msg.hidden = !text;
    msg.className = 'status-line ' + (isError ? 'error-text' : 'success-text');
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setMsg('', false);
    const fieldValue = (name) => {
      const el = form.elements[name];
      return el ? String(el.value || '') : '';
    };
    const input = {
      heroImageUrl: fieldValue('heroImageUrl'),
      aboutImageUrl: fieldValue('aboutImageUrl'),
      aboutTitle: fieldValue('aboutTitle'),
      aboutBody: fieldValue('aboutBody'),
      mapUrl: fieldValue('mapUrl'),
      instagram: fieldValue('instagram'),
      facebook: fieldValue('facebook'),
      youtube: fieldValue('youtube'),
      facilitiesJson: fieldValue('facilitiesJson'),
      trainersJson: fieldValue('trainersJson'),
      galleryJson: fieldValue('galleryJson'),
      testimonialsJson: fieldValue('testimonialsJson'),
    };

    const result = buildWebsiteContent(input, contact);
    if (result.error) {
      setMsg(result.error, true);
      const field = result.field && form.elements[result.field];
      if (field && typeof field.focus === 'function') field.focus();
      return;
    }

    const originalLabel = saveBtn ? saveBtn.textContent : '';
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
    try {
      await db.collection('siteContent').doc('main').set(result.data, { merge: true });
      setMsg('Website content saved. The live homepage may take a few minutes to show the update.', false);
    } catch (err) {
      console.error('Website content save failed:', err && err.code);
      setMsg(friendlyError(err, 'Could not save website content. Please try again.'), true);
    } finally {
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = originalLabel || 'Save Website Content'; }
    }
  });
}

/* --------------------------------------------------------------------------
   Payments (canonical financial ledger)
   -------------------------------------------------------------------------- */

function sortedMemberPeriods(ledger, memberDocId) {
  return periodsForMember(ledger, memberDocId)
    .slice()
    .sort((a, b) => String(a.startDate || '').localeCompare(String(b.startDate || ''))
      || String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
      || String(a.id || '').localeCompare(String(b.id || '')));
}

function legacyBaselineDueFor(member, memberPeriods) {
  if (!member || !member.finance) return 0;
  const periodDue = memberPeriods.reduce((sum, p) => sum + (p.finance && Number.isFinite(p.finance.due) ? p.finance.due : 0), 0);
  return Math.max(0, Math.round((Number(member.finance.due) - periodDue) * 100) / 100);
}

function outstandingOptionsForMember(ledger, member) {
  const periods = sortedMemberPeriods(ledger, member.id);
  const options = periods
    .filter((p) => p.finance && p.finance.due > 0)
    .map((p) => ({
      value: p.id,
      legacy: false,
      period: p,
      finance: p.finance,
      due: p.finance.due,
      label: `${p.planName || 'Membership'} · ${fmtDate(p.startDate)} – ${fmtDate(p.expiryDate)} · Due ${money(p.finance.due)}`,
    }));
  const baselineDue = periods.length
    ? legacyBaselineDueFor(member, periods)
    : Number(member.finance ? member.finance.due : 0) || 0;
  if (baselineDue > 0) {
    const finance = periods.length
      ? null
      : member.finance;
    options.push({
      value: '__legacy__',
      legacy: true,
      period: null,
      finance,
      due: baselineDue,
      label: `Legacy balance · Due ${money(baselineDue)}`,
    });
  }
  return options;
}

function latestPaymentFor(payments) {
  return (Array.isArray(payments) ? payments : [])
    .slice()
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))
      || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;
}

async function renderPayments() {
  const ledger = await loadLedger();
  const members = ledger.members;
  const summary = ledger.summary;
  const paymentMembers = ledger.members.map((m) => ({ id: m.id, name: m.name || '' }));

  const rows = [];
  for (const member of members) {
    const memberPeriods = sortedMemberPeriods(ledger, member.id);
    const memberPayments = ledger.payments.filter((p) => p.memberDocId === member.id);
    if (memberPeriods.length) {
      for (const period of memberPeriods) {
        const pf = period.finance || Finance.computePeriodFinance(period, { payments: memberPayments, adjustments: ledger.adjustments });
        const linked = pf.payments || [];
        const latest = latestPaymentFor(linked);
        const nextPeriod = period.nextPeriod || memberPeriods[memberPeriods.findIndex((p) => p.id === period.id) + 1] || null;
        rows.push({
          member,
          period,
          pf,
          latest,
          legacy: false,
          nextPeriod,
          planName: period.planName || 'Membership',
          renewedPlanName: nextPeriod ? (nextPeriod.planName || 'Membership') : '',
          paymentStatusRaw: pf.paymentStatusRaw,
          method: latest?.method || '',
          paymentDate: latest?.date || '',
        });
      }
      const baselineDue = legacyBaselineDueFor(member, memberPeriods);
      if (baselineDue > 0) {
        const periodsFee = memberPeriods.reduce((sum, p) => sum + (p.finance ? p.finance.fee : 0), 0);
        const periodsNet = memberPeriods.reduce((sum, p) => sum + (p.finance ? p.finance.netFee : 0), 0);
        const periodsReceived = memberPeriods.reduce((sum, p) => sum + (p.finance ? p.finance.received : 0), 0);
        const baseline = member.legacyBaseline && typeof member.legacyBaseline === 'object' ? member.legacyBaseline : {};
        const fee = Math.max(0, Math.round((Number(baseline.totalFee || 0)) * 100) / 100);
        const received = Math.max(0, Math.round((Math.max(0, (Number(member.finance.netFee) - periodsNet)) - baselineDue) * 100) / 100);
        const netFee = Math.max(baselineDue, Math.round((Number(member.finance.netFee) - periodsNet) * 100) / 100 || fee);
        const statusRaw = Finance.computePaymentStatus(netFee, netFee - baselineDue);
        const legacyPayments = ledger.payments.filter((p) => p.memberDocId === member.id && !p.periodId);
        const latest = latestPaymentFor(legacyPayments);
        rows.push({
          member,
          period: null,
          pf: {
            fee: fee || netFee,
            discount: 0,
            waiver: 0,
            adjustments: 0,
            netFee,
            received: Math.max(0, netFee - baselineDue),
            due: baselineDue,
            paymentStatusRaw: statusRaw,
            canGenerateReceipt: false,
            receiptNumber: null,
            isWaiverSettlement: false,
            payments: legacyPayments,
            paymentCount: legacyPayments.length,
          },
          latest,
          legacy: true,
          nextPeriod: null,
          planName: 'Legacy balance',
          renewedPlanName: '',
          paymentStatusRaw: statusRaw,
          method: latest?.method || '',
          paymentDate: latest?.date || '',
        });
      }
    } else {
      const mf = member.finance;
      const linked = ledger.payments.filter((p) => p.memberDocId === member.id
        || (!p.periodId && (p.memberId === member.memberId || p.memberId === member.id)));
      const latest = latestPaymentFor(linked);
      rows.push({
        member,
        period: null,
        pf: {
          fee: mf.totalFee,
          discount: mf.discount,
          waiver: mf.waiver,
          adjustments: mf.adjustments,
          netFee: mf.netFee,
          received: mf.received,
          due: mf.due,
          paymentStatusRaw: mf.paymentStatusRaw,
          canGenerateReceipt: false,
          receiptNumber: null,
          isWaiverSettlement: false,
          payments: linked,
          paymentCount: linked.length,
        },
        latest,
        legacy: true,
        nextPeriod: null,
        planName: 'Legacy balance',
        renewedPlanName: '',
        paymentStatusRaw: mf.paymentStatusRaw,
        method: latest?.method || '',
        paymentDate: latest?.date || '',
      });
    }
  }
  rows.sort((a, b) => String(a.member.name || '').localeCompare(String(b.member.name || ''))
    || String(a.period?.startDate || '').localeCompare(String(b.period?.startDate || '')));

  const transactionRows = ledger.payments
    .slice()
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))
      || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map((p) => {
      const period = p.periodId ? ledger.periodMap.get(p.periodId) : null;
      const member = ledger.memberMap.get(p.memberDocId) || ledger.members.find((m) => m.memberId === p.memberId) || null;
      const periodLabel = period
        ? `${period.planName || 'Membership'} (${fmtDate(period.startDate)} – ${fmtDate(period.expiryDate)})`
        : (p.planName && (p.startDate || p.expiryDate)
          ? `${p.planName} (${fmtDate(p.startDate)} – ${fmtDate(p.expiryDate)})`
          : (p.periodId ? 'Membership period' : 'Legacy balance'));
      const reference = [p.shiftNo || p.referenceNo || '', p.notes || ''].filter(Boolean).join(' · ');
      return `<tr>
        <td>${esc(p.receiptNo || p.id || '—')}${p.id ? `<small class="table-subline">${esc(p.id)}</small>` : ''}</td>
        <td>${esc((member && member.memberId) || p.memberId || '—')}</td>
        <td>${esc((member && member.name) || p.memberName || '—')}</td>
        <td>${esc(periodLabel)}</td>
        <td>${esc(p.planName || period?.planName || '—')}</td>
        <td>${esc(money(p.amount))}</td>
        <td>${esc(p.method || '—')}</td>
        <td>${esc(fmtDate(p.date) || '—')}</td>
        <td>${esc(p.paymentType || 'Payment')}</td>
        <td>${esc(reference || '—')}</td>
        </tr>`;
    }).join('');

  const adjustmentRows = (ledger.adjustments || [])
    .slice()
    .filter((a) => Finance.isAdjustmentActive(a))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map((a) => {
      const period = ledger.periodMap.get(a.periodId) || null;
      const member = ledger.memberMap.get(a.memberDocId) || null;
      return `<tr>
        <td>${esc(fmtDate(String(a.createdAt || '').slice(0, 10)) || '—')}</td>
        <td>${esc(a.type || '—')}</td>
        <td>${esc((member && member.memberId) || a.memberId || '—')} · ${esc((member && member.name) || a.memberName || '—')}</td>
        <td>${esc(period ? `${period.planName || 'Membership'} (${fmtDate(period.startDate)} – ${fmtDate(period.expiryDate)})` : (a.planName || '—'))}</td>
        <td>${esc(money(a.amount))}</td>
        <td>${esc(a.reason || '—')}</td>
        <td>${esc(a.createdByUid || 'Owner')}</td>
      </tr>`;
    }).join('');

  content().innerHTML = `<div class="payments-page-head"><div><h3>Payments</h3><p>Track every membership period, payment and audited adjustment</p></div><button class="btn btn-gold btn-compact" id="addPayBtn" type="button">＋ Record Payment</button></div>
    <div class="payment-stats"><div><span>Total Net Fees</span><strong>${esc(money(summary.netFees))}</strong></div><div><span>Total Received</span><strong class="stat-good">${esc(money(summary.totalReceived))}</strong></div><div><span>Pending Balance</span><strong class="stat-bad">${esc(money(summary.pending))}</strong></div><div><span>Pending Members</span><strong class="stat-warn">${esc(summary.pendingMembers)}</strong></div></div>
    <p class="payment-ledger-note">Every membership period has one financial row, including unpaid and zero-payment periods. Revenue counts verified payments only; discounts and waivers are stored as separate audit records and are never counted as revenue.</p>
    <div class="payment-tabs"><button type="button" class="active" data-payment-tab="members">Member Payments</button><button type="button" data-payment-tab="history">Transaction History</button></div>
    <section id="memberPaymentsPanel"><div class="member-table-toolbar"><input type="search" id="paymentSearch" placeholder="Search member, ID, plan or receipt…" aria-label="Search member payments"><select id="paymentStatusFilter" aria-label="Filter payment status"><option value="">All payment statuses</option><option value="Pending">Pending</option><option value="Partial">Partially Paid</option><option value="Paid">Fully Paid</option></select><select id="paymentMethodFilter" aria-label="Filter payment method"><option value="">All methods</option>${['Cash', 'UPI', 'Card', 'Bank Transfer'].map((x) => `<option>${x}</option>`).join('')}</select></div>
      <div class="card table-scroll"><table id="memberPaymentsTable"><thead><tr><th>Member ID</th><th>Name</th><th>Receipt</th><th>Amount</th><th>Payment Status</th><th>Method</th><th>Payment Date</th><th>Current Plan</th><th>Renewed Plan</th><th>Actions</th></tr></thead><tbody>${rows.length ? rows.map((row) => {
        const m = row.member;
        const pf = row.pf;
        const periodId = row.period ? row.period.id : '';
        const receiptCell = row.legacy
          ? '<span class="field-help">Legacy record</span>'
          : (pf.canGenerateReceipt
            ? `<button class="btn btn-sm btn-outline" type="button" data-period-receipt="${esc(periodId)}" data-period-receipt-member="${esc(m.id)}">${pf.isWaiverSettlement ? 'Waiver Statement' : 'Receipt'}</button><small class="table-subline">${esc(pf.receiptNumber || '')}</small>`
            : '<span class="field-help">Not settled</span>');
        const amountCell = `${esc(money(pf.netFee))}<small class="table-subline">${pf.adjustments > 0 ? `Fee ${esc(money(pf.fee))} · Discount/Waiver ${esc(money(pf.adjustments))} · ` : ''}Paid: ${esc(money(pf.received))} · Due: ${esc(money(pf.due))}</small>`;
        const currentPlanCell = `${esc(row.planName)}${row.period ? `<small class="table-subline">${esc(fmtDate(row.period.startDate) || '—')} – ${esc(fmtDate(row.period.expiryDate) || '—')}</small>` : ''}`;
        const renewedPlanCell = row.nextPeriod
          ? `${esc(row.renewedPlanName)}<small class="table-subline">${esc(fmtDate(row.nextPeriod.startDate) || '—')} – ${esc(fmtDate(row.nextPeriod.expiryDate) || '—')}</small>`
          : '<span class="field-help">—</span>';
        const actions = `<div class="member-row-actions"><button class="row-icon" type="button" data-view-member="${esc(m.id)}" title="View member" aria-label="View member">◉</button>${pf.due > 0 ? `<button class="btn btn-sm btn-gold" type="button" data-manage-due-member="${esc(m.id)}" data-manage-due-period="${esc(periodId)}">Manage Due</button>` : '<span class="badge badge--paid">Settled</span>'}</div>`;
        return `<tr data-payment-status="${esc(row.paymentStatusRaw)}" data-payment-method="${esc(row.method || '')}"><td>${esc(m.memberId || '—')}</td><td>${esc(m.name || 'Unnamed')}</td><td>${receiptCell}</td><td>${amountCell}</td><td>${paymentStatusBadge(pf.paymentStatusRaw)}<small class="table-subline">Due: ${esc(money(pf.due))}</small></td><td>${esc(row.latest?.method || '—')}</td><td>${esc(row.paymentDate ? fmtDate(row.paymentDate) : '—')}</td><td>${currentPlanCell}</td><td>${renewedPlanCell}</td><td>${actions}</td></tr>`;
      }).join('') : '<tr><td colspan="10">No members found.</td></tr>'}</tbody></table></div></section>
    <section id="paymentHistoryPanel" hidden>
      <div class="card table-scroll"><h4>Transaction History (${ledger.payments.length})</h4><table id="transactionHistoryTable"><thead><tr><th>Transaction ID</th><th>Member ID</th><th>Member name</th><th>Membership period</th><th>Plan snapshot</th><th>Amount</th><th>Payment method</th><th>Payment date</th><th>Transaction type</th><th>Reference/notes</th></tr></thead><tbody>${transactionRows || '<tr><td colspan="10">No payments recorded yet. Pending members remain visible in Member Payments.</td></tr>'}</tbody></table></div>
      <div class="card table-scroll" id="adjustmentAuditCard"><h4>Discount &amp; Waiver Audit (${(ledger.adjustments || []).filter((a) => Finance.isAdjustmentActive(a)).length})</h4><p class="field-help">Audited adjustments are kept separately from payment transactions and are excluded from revenue.</p><table id="adjustmentAuditTable"><thead><tr><th>Date</th><th>Type</th><th>Member</th><th>Membership period</th><th>Amount</th><th>Reason</th><th>Recorded by</th></tr></thead><tbody>${adjustmentRows || '<tr><td colspan="7">No discounts or waivers recorded yet.</td></tr>'}</tbody></table></div>
    </section>`;

  const addBtn = $('#addPayBtn');
  if (addBtn) addBtn.addEventListener('click', () => paymentForm().catch((err) => toast(friendlyError(err, 'Could not open the payment form.'))));
  content().querySelectorAll('[data-payment-tab]').forEach((button) => button.addEventListener('click', () => {
    const history = button.dataset.paymentTab === 'history';
    $('#memberPaymentsPanel').hidden = history;
    $('#paymentHistoryPanel').hidden = !history;
    content().querySelectorAll('[data-payment-tab]').forEach((b) => b.classList.toggle('active', b === button));
  }));
  const filterPayments = () => {
    const q = ($('#paymentSearch')?.value || '').toLowerCase();
    const status = $('#paymentStatusFilter')?.value || '';
    const method = $('#paymentMethodFilter')?.value || '';
    $$('#memberPaymentsTable tbody tr').forEach((row) => {
      row.hidden = !row.textContent.toLowerCase().includes(q)
        || Boolean(status && row.dataset.paymentStatus !== status)
        || Boolean(method && row.dataset.paymentMethod !== method);
    });
  };
  $('#paymentSearch')?.addEventListener('input', filterPayments);
  $('#paymentStatusFilter')?.addEventListener('change', filterPayments);
  $('#paymentMethodFilter')?.addEventListener('change', filterPayments);
  content().querySelectorAll('[data-manage-due-member]').forEach((button) => button.addEventListener('click', () => {
    openManageDue(button.dataset.manageDueMember, button.dataset.manageDuePeriod || '').catch((err) => toast(friendlyError(err, 'Could not open Manage Due.')));
  }));
  content().querySelectorAll('[data-period-receipt]').forEach((button) => button.addEventListener('click', () => {
    openPeriodReceipt(button.dataset.periodReceiptMember, button.dataset.periodReceipt).catch((err) => toast(friendlyError(err, 'Could not open receipt.')));
  }));
  content().querySelectorAll('[data-view-member]').forEach((button) => button.addEventListener('click', () => {
    viewMember(button.dataset.viewMember).catch((err) => toast(friendlyError(err, 'Could not open member.')));
  }));
}

async function openPaymentForMember(memberDocId, targetPeriodId = '') {
  return openManageDue(memberDocId, targetPeriodId);
}

async function openManageDue(memberDocId, targetPeriodId = '') {
  const ledger = await loadLedger();
  renderManageDueModal(ledger, memberDocId, targetPeriodId);
}

function renderManageDueModal(ledger, memberDocId, targetPeriodId = '') {
  const member = ledger.memberMap.get(memberDocId);
  if (!member) { toast('Member not found.'); return; }
  const periods = sortedMemberPeriods(ledger, memberDocId);
  const outstandingPeriods = periods.filter((p) => p.finance && p.finance.due > 0);
  const baselineDue = periods.length ? legacyBaselineDueFor(member, periods) : (member.finance.due || 0);
  let targetPeriod = null;
  let legacyTarget = false;
  if (targetPeriodId && targetPeriodId !== '__legacy__') {
    targetPeriod = periods.find((p) => p.id === targetPeriodId) || null;
  } else if (targetPeriodId === '__legacy__') {
    legacyTarget = baselineDue > 0;
  } else {
    const todayStr = today();
    targetPeriod = outstandingPeriods.find((p) => p.startDate <= todayStr && p.expiryDate >= todayStr)
      || outstandingPeriods[0]
      || (baselineDue > 0 ? null : periods[0] || null);
    if (!targetPeriod && baselineDue > 0) legacyTarget = true;
  }
  if (!targetPeriod && !legacyTarget) {
    if (!periods.length && member.finance.due <= 0) {
      showModal(`<h3>Manage Due</h3><p>${esc(member.name || 'This member')} has no outstanding balance.</p><div class="modal-actions"><button class="btn btn-outline" type="button" id="dueClose">Close</button></div>`, { size: 'due' });
      $('#dueClose')?.addEventListener('click', closeModal);
      return;
    }
    if (periods.length && !targetPeriod) targetPeriod = periods[0];
  }
  if (targetPeriod && !targetPeriod.finance) {
    targetPeriod = { ...targetPeriod, finance: Finance.computePeriodFinance(targetPeriod, { payments: ledger.payments, adjustments: ledger.adjustments }) };
  }
  if (!targetPeriod && !legacyTarget) { toast('No membership period found for this member.'); return; }

  const pf = targetPeriod ? targetPeriod.finance : member.finance;
  const due = targetPeriod ? pf.due : Number(member.finance.due) || 0;
  const periodIdValue = targetPeriod ? targetPeriod.id : '__legacy__';
  const memberOutstanding = member.finance.due;
  const switchOptions = periods.length > 1 || (periods.length && baselineDue > 0)
    ? `<div class="form-group due-period-select"><label for="duePeriodSwitch">Target membership period</label><select id="duePeriodSwitch">${periods.map((p) => `<option value="${esc(p.id)}"${targetPeriod && p.id === targetPeriod.id ? ' selected' : ''}>${esc(p.planName || 'Membership')} · ${esc(fmtDate(p.startDate))} – ${esc(fmtDate(p.expiryDate))} · Due ${esc(money(p.finance ? p.finance.due : 0))}</option>`).join('')}${baselineDue > 0 ? `<option value="__legacy__"${legacyTarget ? ' selected' : ''}>Legacy balance · Due ${esc(money(baselineDue))}</option>` : ''}</select></div>`
    : '';
  const periodTitle = targetPeriod
    ? `${targetPeriod.planName || 'Membership'} · ${fmtDate(targetPeriod.startDate)} – ${fmtDate(targetPeriod.expiryDate)}`
    : 'Legacy member balance';
  const periodMeta = targetPeriod
    ? `${targetPeriod.duration != null ? `${targetPeriod.duration} days · ` : ''}Period ID ${targetPeriod.id}`
    : 'This legacy member has no membership period yet. Payments reduce the preserved baseline balance; adjustments require a period record.';
  const settled = due <= 0;
  const receiptButton = targetPeriod && pf.canGenerateReceipt
    ? `<button class="btn btn-gold btn-sm" type="button" id="dueReceiptBtn">${pf.isWaiverSettlement ? 'Open Waiver Statement' : 'Open Receipt'}</button>`
    : '';
  const idempotencyKey = randomKey();
  const adjustmentKey = randomKey();

  showModal(`
    <h3 class="due-dialog-title">Manage Due</h3>
    <p class="renew-member-caption">${esc(member.memberId || '')} · ${esc(member.name || 'Member')}${member.finance.membershipStatus ? ` · ${statusBadge(member.finance.membershipStatus)}` : ''}</p>
    ${switchOptions}
    <div class="due-period-head"><strong>${esc(periodTitle)}</strong><span>${esc(periodMeta)}</span></div>
    <div class="due-summary">
      <div><span>Plan Fee</span><strong>${esc(money(pf.fee))}</strong></div>
      <div><span>Discount</span><strong>${esc(money(pf.discount || 0))}</strong></div>
      <div><span>Waiver</span><strong>${esc(money(pf.waiver || 0))}</strong></div>
      <div><span>Net Fee</span><strong>${esc(money(pf.netFee))}</strong></div>
      <div><span>Received (Revenue)</span><strong class="stat-good">${esc(money(pf.received))}</strong></div>
      <div><span>Pending</span><strong class="${due > 0 ? 'stat-bad' : 'stat-good'}">${esc(money(due))}</strong></div>
      <div><span>Payment Status</span><strong>${paymentStatusBadge(pf.paymentStatusRaw)}</strong></div>
      <div><span>Member Total Outstanding</span><strong>${esc(money(memberOutstanding))}</strong></div>
    </div>
    ${settled
      ? `<div class="due-settled"><p class="success-text">This ${targetPeriod ? 'membership period' : 'legacy balance'} is fully settled. No further payment or adjustment is needed.</p>${receiptButton ? `<div class="modal-actions">${receiptButton}</div>` : ''}</div>`
      : `<div class="due-actions-grid">
          <form id="duePayForm" class="due-card" novalidate>
            <h4>Receive Payment</h4>
            <div class="form-row">
              <div class="form-group"><label for="dueAmount">Amount (₹)</label><input id="dueAmount" name="amount" type="number" min="0.01" max="${esc(due)}" step="0.01" value="${esc(due)}" required></div>
              <div class="form-group"><label for="dueMethod">Method</label><select id="dueMethod" name="method">${['Cash', 'UPI', 'Card', 'Bank Transfer'].map((x) => `<option>${x}</option>`).join('')}</select></div>
            </div>
            <div class="form-row">
              <div class="form-group"><label for="dueDate">Payment Date</label><input id="dueDate" name="date" type="date" value="${esc(today())}" required></div>
              <div class="form-group"><label for="dueShift">Reference / Shift No. (optional)</label><input id="dueShift" name="shiftNo" maxlength="40" placeholder="e.g. SHIFT-02"></div>
            </div>
            <div class="form-group"><label for="dueNotes">Notes</label><input id="dueNotes" name="notes" maxlength="300" placeholder="Optional payment note"></div>
            <p class="field-help">Payment is saved immediately. No receipt is generated or downloaded automatically; the settlement receipt becomes available once the net fee is fully paid or waived.</p>
            <p id="duePayMsg" class="status-line" role="status" hidden></p>
            <div class="modal-actions"><button type="submit" class="btn btn-gold" id="duePaySubmit">Save Payment</button></div>
          </form>
          ${targetPeriod ? `<form id="dueAdjustForm" class="due-card" novalidate>
            <h4>Apply Discount / Waiver</h4>
            <div class="form-row">
              <div class="form-group"><label for="dueAdjType">Type</label><select id="dueAdjType" name="type"><option value="Discount">Discount</option><option value="Waiver">Waiver</option></select></div>
              <div class="form-group"><label for="dueAdjAmount">Amount (₹)</label><input id="dueAdjAmount" name="amount" type="number" min="0.01" max="${esc(due)}" step="0.01" placeholder="Up to ${esc(due)}" required></div>
            </div>
            <div class="form-group"><label for="dueAdjReason">Reason (required)</label><textarea id="dueAdjReason" name="reason" maxlength="300" rows="2" required placeholder="Why is this discount or waiver being applied?"></textarea></div>
            <p class="field-help">Discounts and waivers create immutable audited records. They reduce the net fee and are never counted as revenue; revenue stays based on verified payments only.</p>
            <p id="dueAdjMsg" class="status-line" role="status" hidden></p>
            <div class="modal-actions"><button type="submit" class="btn btn-outline" id="dueAdjSubmit">Apply Adjustment</button></div>
          </form>` : '<div class="due-card"><h4>Apply Discount / Waiver</h4><p class="field-help">A discount or waiver can only be applied to a membership period. Record or create the member\'s period first.</p></div>'}
        </div>`}
    <div class="modal-actions due-footer"><button type="button" class="btn btn-outline" id="dueClose">Close</button></div>`, { size: 'due' });

  const closeBtn = $('#dueClose');
  if (closeBtn) closeBtn.addEventListener('click', closeModal);
  const receiptBtn = $('#dueReceiptBtn');
  if (receiptBtn && targetPeriod) receiptBtn.addEventListener('click', () => {
    openPeriodReceipt(memberDocId, targetPeriod.id).catch((err) => toast(friendlyError(err, 'Could not open receipt.')));
  });
  const switchSel = $('#duePeriodSwitch');
  if (switchSel) switchSel.addEventListener('change', () => { renderManageDueModal(ledger, memberDocId, String(switchSel.value || '')); });

  const showMsg = (id, text, isError) => {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.hidden = !text;
    el.className = 'status-line ' + (isError ? 'error-text' : 'success-text');
  };

  const payForm = $('#duePayForm');
  if (payForm) {
    let submittingPay = false;
    payForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (submittingPay) return;
      showMsg('#duePayMsg', '', false);
      const amountRaw = String($('#dueAmount')?.value ?? '').trim();
      const amount = Number(amountRaw);
      const method = String($('#dueMethod')?.value || 'Cash');
      const date = String($('#dueDate')?.value || '');
      if (!Number.isFinite(amount) || amount <= 0) { showMsg('#duePayMsg', 'Enter a valid payment amount greater than ₹0.', true); $('#dueAmount')?.focus(); return; }
      if (Math.round(amount * 100) > Math.round(due * 100)) { showMsg('#duePayMsg', `Amount cannot exceed the outstanding balance of ${money(due)}.`, true); $('#dueAmount')?.focus(); return; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { showMsg('#duePayMsg', 'Enter a valid payment date.', true); return; }
      submittingPay = true;
      const submitBtn = $('#duePaySubmit');
      if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Saving…'; }
      try {
        await authorizedPost('/api/record-payment', {
          memberDocId,
          periodId: targetPeriod ? targetPeriod.id : '',
          legacyBaseline: !targetPeriod,
          amount,
          method,
          date,
          notes: String($('#dueNotes')?.value || '').trim(),
          shiftNo: String($('#dueShift')?.value || '').trim(),
          idempotencyKey,
        });
        invalidateLedger();
        toast('Payment saved. No receipt was generated automatically.');
        const fresh = await loadLedger();
        await renderView(currentView);
        renderManageDueModal(fresh, memberDocId, periodIdValue);
      } catch (err) {
        console.error('Payment save failed:', err && err.code);
        showMsg('#duePayMsg', friendlyError(err, 'Could not record the payment.'), true);
        submittingPay = false;
        if (submitBtn && document.contains(submitBtn)) { submitBtn.disabled = false; submitBtn.textContent = 'Save Payment'; }
      }
    });
  }

  const adjustForm = $('#dueAdjustForm');
  if (adjustForm && targetPeriod) {
    let submittingAdj = false;
    adjustForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (submittingAdj) return;
      showMsg('#dueAdjMsg', '', false);
      const type = String($('#dueAdjType')?.value || '');
      const amountRaw = String($('#dueAdjAmount')?.value ?? '').trim();
      const amount = Number(amountRaw);
      const reason = String($('#dueAdjReason')?.value || '').trim();
      if (!['Discount', 'Waiver'].includes(type)) { showMsg('#dueAdjMsg', 'Choose Discount or Waiver.', true); return; }
      if (!Number.isFinite(amount) || amount <= 0) { showMsg('#dueAdjMsg', 'Enter a valid adjustment amount greater than ₹0.', true); $('#dueAdjAmount')?.focus(); return; }
      if (Math.round(amount * 100) > Math.round(due * 100)) { showMsg('#dueAdjMsg', `Adjustment cannot exceed the outstanding balance of ${money(due)}.`, true); $('#dueAdjAmount')?.focus(); return; }
      if (!reason) { showMsg('#dueAdjMsg', 'Enter a reason for this adjustment.', true); $('#dueAdjReason')?.focus(); return; }
      submittingAdj = true;
      const submitBtn = $('#dueAdjSubmit');
      if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Applying…'; }
      try {
        await authorizedPost('/api/record-adjustment', {
          memberDocId,
          periodId: targetPeriod.id,
          type,
          amount,
          reason,
          idempotencyKey: adjustmentKey,
        });
        invalidateLedger();
        toast(`${type} recorded as an audited adjustment. It is excluded from revenue.`);
        const fresh = await loadLedger();
        await renderView(currentView);
        renderManageDueModal(fresh, memberDocId, periodIdValue);
      } catch (err) {
        console.error('Adjustment save failed:', err && err.code);
        showMsg('#dueAdjMsg', friendlyError(err, 'Could not apply the adjustment.'), true);
        submittingAdj = false;
        if (submitBtn && document.contains(submitBtn)) { submitBtn.disabled = false; submitBtn.textContent = 'Apply Adjustment'; }
      }
    });
  }
}

async function paymentForm(preselectMemberId = '', preselectPeriodId = '') {
  const ledger = await loadLedger();
  if (!ledger.members.length) {
    showModal('<h3>No members yet</h3><p>Add a member before recording a payment. Then re-open Payments.</p><div class="modal-actions"><button class="btn btn-gold" type="button" id="payNoMembersClose">Close</button></div>');
    $('#payNoMembersClose')?.addEventListener('click', closeModal);
    return;
  }
  const members = ledger.members;
  const memberWithDue = members.find((m) => m.finance.due > 0) || members[0];
  const initialMember = preselectMemberId ? (ledger.memberMap.get(preselectMemberId) || memberWithDue) : memberWithDue;
  const memberOptions = members.map((m) => `<option value="${esc(m.id)}"${m.id === initialMember.id ? ' selected' : ''}>${esc(m.name || 'Unnamed')} (${esc(m.memberId || '')})${m.finance.due > 0 ? ` · Due ${esc(money(m.finance.due))}` : ''}</option>`).join('');
  const idempotencyKey = randomKey();

  showModal(`
      <h3 class="renew-dialog-title"><span aria-hidden="true">▣</span> Record Payment</h3><p class="renew-member-caption">Collect outstanding membership fees</p>
    <form id="payForm" novalidate>
      <div class="form-group"><label for="payMember">Member</label><select name="memberDocId" id="payMember">${memberOptions}</select></div>
      <div class="form-group"><label for="payPeriod">Outstanding membership period</label><select name="periodId" id="payPeriod" required></select></div>
      <div class="pay-period-info" id="payPeriodInfo"></div>
      <div class="form-group"><label for="payAmount">Amount received now (₹)</label><div class="renew-paid-control"><input id="payAmount" type="number" name="amount" min="0.01" step="0.01" value="" required><button type="button" class="btn btn-outline" id="payFull">Pay Full</button></div></div>
      <div class="form-group"><label>Payment method</label><div class="payment-method-choice"><label><input type="radio" name="method" value="Cash" checked> 💵 Cash</label><label><input type="radio" name="method" value="UPI"> ▣ UPI</label></div></div>
      <div class="form-group"><label for="payDate">Payment date</label><input id="payDate" type="date" name="date" value="${esc(today())}" required></div>
      <div class="form-group"><label for="payShift">Reference / notes (optional)</label><input id="payShift" name="shiftNo" maxlength="120" placeholder="UPI reference or note"></div>
      <p id="payMsg" class="status-line" role="status" hidden></p>
      <div class="modal-actions">
        <button type="button" class="btn btn-outline" id="payCancel">Cancel</button>
        <button type="submit" class="btn btn-gold" id="paySubmit">Save Payment</button>
      </div>
    </form>`);

  const form = $('#payForm');
  const msg = $('#payMsg');
  const memberSelect = $('#payMember');
  const periodSelect = $('#payPeriod');
  const amountInput = $('#payAmount');
  const infoBox = $('#payPeriodInfo');
  const submitBtn = $('#paySubmit');
  const setMsg = (text, isError) => {
    if (!msg) return;
    msg.textContent = text || '';
    msg.hidden = !text;
    msg.className = 'status-line ' + (isError ? 'error-text' : 'success-text');
  };
  const selectedOption = () => {
    const member = ledger.memberMap.get(String(memberSelect?.value || ''));
    const options = member ? outstandingOptionsForMember(ledger, member) : [];
    const selectedValue = String(periodSelect?.value || '');
    return { member, options, option: options.find((o) => o.value === selectedValue) || null };
  };
  const renderInfo = ({ resetAmount = false } = {}) => {
    const { member, option } = selectedOption();
    if (!member) return;
    if (!option) {
      if (infoBox) infoBox.innerHTML = '<div class="pay-period-empty"><strong>No outstanding balance</strong><span>Select another member or manage existing periods from Member Payments.</span></div>';
      if (submitBtn) submitBtn.disabled = true;
      if (amountInput) amountInput.value = '';
      return;
    }
    if (submitBtn) submitBtn.disabled = false;
    if (resetAmount && amountInput) amountInput.value = String(option.due);
    const f = option.period ? option.period.finance : {
      fee: member.finance.totalFee,
      discount: member.finance.discount,
      waiver: member.finance.waiver,
      adjustments: member.finance.adjustments,
      netFee: member.finance.netFee,
      received: member.finance.received,
      due: option.due,
      paymentStatusRaw: member.finance.paymentStatusRaw,
    };
    const enteredAmount = Number(amountInput?.value) || 0;
    const remaining = Math.max(0, option.due - enteredAmount);
    const nextStatus = computePaymentStatus(f.netFee ?? f.fee, (Number(f.received) || 0) + enteredAmount);
    if (infoBox) {
      infoBox.innerHTML = `<div class="pay-member-caption"><span class="pay-initials">${esc(memberInitials(member.name))}</span><span><strong>${esc(member.name || 'Member')}</strong><small>${esc(member.memberId || '')} · ${esc(option.period?.planName || member.plan || 'Membership')}</small></span><b>${paymentStatusBadge(f.paymentStatusRaw)}</b></div><div class="pay-period-cards"><div><span>Total fee</span><strong>${esc(money(f.fee))}</strong></div><div><span>Already paid</span><strong class="stat-good">${esc(money(f.received))}</strong></div><div><span>Outstanding</span><strong class="stat-bad">${esc(money(option.due))}</strong></div></div><div class="pay-preview"><span>Remaining balance after payment</span><strong>${esc(money(remaining))}</strong><span>${paymentStatusBadge(nextStatus)}</span></div>`;
    }
    if (amountInput) amountInput.max = String(option.due);
  };
  const loadMemberPeriods = () => {
    const member = ledger.memberMap.get(String(memberSelect?.value || ''));
    if (!member || !periodSelect) return;
    const options = outstandingOptionsForMember(ledger, member);
    periodSelect.innerHTML = options.length
      ? options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')
      : '<option value="">No outstanding membership period</option>';
    if (preselectMemberId && member.id === preselectMemberId && preselectPeriodId && options.some((o) => o.value === preselectPeriodId)) {
      periodSelect.value = preselectPeriodId;
    }
    renderInfo({ resetAmount: true });
  };
  memberSelect?.addEventListener('change', () => { setMsg('', false); loadMemberPeriods(); });
  periodSelect?.addEventListener('change', () => { setMsg('', false); renderInfo({ resetAmount: true }); });
  const cancel = $('#payCancel');
  if (cancel) cancel.addEventListener('click', closeModal);
  $('#payFull')?.addEventListener('click', () => { const { option } = selectedOption(); if (option && amountInput) amountInput.value = String(option.due); renderInfo(); });
  amountInput?.addEventListener('input', () => renderInfo());
  loadMemberPeriods();

  let submitting = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitting) return;
    setMsg('', false);
    const memberDocId = String(memberSelect?.value || '');
    const selectedRaw = String(periodSelect?.value || '');
    const { member, option } = selectedOption();
    if (!member) { setMsg('Select a member.', true); return; }
    if (!option || !selectedRaw) { setMsg('This member has no outstanding membership period to pay.', true); return; }
    const amountRaw = String(amountInput?.value ?? '').trim();
    const amount = Number(amountRaw);
    const date = String($('#payDate')?.value || '');
    if (!Number.isFinite(amount) || amount <= 0) { setMsg('Enter a valid payment amount greater than ₹0.', true); amountInput?.focus(); return; }
    if (Math.round(amount * 100) > Math.round(option.due * 100)) { setMsg(`Amount cannot exceed the outstanding balance of ${money(option.due)}.`, true); amountInput?.focus(); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { setMsg('Enter a valid payment date.', true); return; }
    submitting = true;
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Saving…'; }
    try {
      const periodId = option.legacy ? '' : selectedRaw;
      await authorizedPost('/api/record-payment', {
        memberDocId,
        periodId,
        legacyBaseline: Boolean(option.legacy),
        amount,
        method: String(form.querySelector('input[name="method"]:checked')?.value || 'Cash'),
        date,
        notes: String($('#payNotes')?.value || '').trim(),
        shiftNo: String($('#payShift')?.value || '').trim(),
        idempotencyKey,
      });
      invalidateLedger();
      toast('Payment saved. No receipt was generated automatically.');
      closeModal();
      await renderView(currentView);
    } catch (err) {
      console.error('Payment save failed:', err && err.code);
      setMsg(friendlyError(err, 'Could not record the payment.'), true);
      submitting = false;
      if (submitBtn && document.contains(submitBtn)) { submitBtn.disabled = false; submitBtn.textContent = 'Save Payment'; }
    }
  });
}

/* --------------------------------------------------------------------------
   Period receipts / waiver statements — owner-only, browser-generated PDFs.
   Generated on demand only (never automatically after a payment/renewal) and
   only when a membership period is fully settled.
   -------------------------------------------------------------------------- */

async function requireOwnerClaim(message = 'Owner access is required to generate receipts.') {
  const user = auth && auth.currentUser;
  if (!user) { toast('Your session has expired. Please sign in again.'); return false; }
  try {
    const token = await user.getIdTokenResult(true);
    if (token && token.claims && token.claims.owner === true) return true;
  } catch (_) { /* fall through */ }
  toast(message);
  return false;
}

function pdfMoney(value) {
  const n = Number(value) || 0;
  return 'Rs. ' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function pdfBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

async function openPeriodReceipt(memberDocId, periodId) {
  if (!(await requireOwnerClaim())) return;
  if (!periodId) { toast('This legacy record has no membership period, so no period receipt is available.'); return; }
  const ledger = await loadLedger();
  const member = ledger.memberMap.get(memberDocId);
  const period = ledger.periodMap.get(periodId) || ledger.periods.find((p) => p.id === periodId);
  if (!member || !period || period.memberDocId !== memberDocId) { toast('Membership period not found.'); return; }
  const memberPayments = ledger.payments.filter((p) => p.memberDocId === memberDocId);
  const memberAdjustments = ledger.adjustments.filter((a) => a.memberDocId === memberDocId);
  const pf = Finance.computePeriodFinance(period, { payments: memberPayments, adjustments: memberAdjustments });
  if (!pf.canGenerateReceipt || pf.duePaise !== 0) {
    toast('This membership period is not fully settled yet. A receipt is issued only after the full net fee is paid or waived.');
    return;
  }
  const receiptNo = pf.receiptNumber || Finance.buildSettlementReceiptNumber(periodId);
  const isWaiver = pf.isWaiverSettlement;
  const isConsolidated = !isWaiver && pf.payments.length > 1;
  const title = isWaiver ? 'WAIVER SETTLEMENT STATEMENT' : (isConsolidated ? 'CONSOLIDATED PAYMENT RECEIPT' : 'MEMBERSHIP PAYMENT RECEIPT');
  const memberIdCurrent = member.memberId || period.memberId || '';
  const originalSnapshotId = period.memberId && member.memberId && period.memberId !== member.memberId ? period.memberId : '';
  const planName = period.planName || member.plan || 'Membership';

  const buildPdfBlob = () => {
    const JsPDF = window.jspdf && window.jspdf.jsPDF;
    if (!JsPDF) throw new Error('PDF library is unavailable. Check the connection and retry.');
    const pdf = new JsPDF({ unit: 'mm', format: 'a4' });
    const pageWidth = pdf.internal.pageSize.getWidth();
    const margin = 16;
    const right = pageWidth - margin;
    let y = 18;
    const addLine = () => { pdf.setDrawColor(212, 175, 55); pdf.setLineWidth(0.4); pdf.line(margin, y, right, y); y += 6; };
    const ensureSpace = (needed) => {
      if (y + needed > 284) { pdf.addPage(); y = 18; }
    };
    const moneyText = (v) => pdfMoney(v);

    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(19); pdf.setTextColor(16, 16, 18);
    pdf.text('IRONX FITNESS CLUB', margin, y);
    y += 6.5;
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(9.5); pdf.setTextColor(90, 90, 98);
    pdf.text('UNISEX · Batala, Punjab', margin, y);
    y += 4;
    pdf.text('Owner Portal · Membership Settlement Record', margin, y);
    y += 6;
    addLine();
    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(13.5); pdf.setTextColor(16, 16, 18);
    pdf.text(title, margin, y);
    y += 7;
    pdf.setFontSize(10);
    pdf.setFont('helvetica', 'bold'); pdf.text('Receipt No: ', margin, y);
    pdf.setFont('helvetica', 'normal'); pdf.text(String(receiptNo), margin + 25, y);
    pdf.setFont('helvetica', 'bold'); pdf.text('Status: ', right - 52, y);
    pdf.setFont('helvetica', 'normal'); pdf.setTextColor(22, 163, 74);
    pdf.text('FULLY SETTLED', right - 34, y);
    pdf.setTextColor(16, 16, 18);
    y += 5;
    pdf.setFontSize(9);
    pdf.setTextColor(90, 90, 98);
    pdf.text(`Generated: ${fmtDateTime(new Date().toISOString())} IST · Outstanding: Rs. 0.00`, margin, y);
    pdf.setTextColor(16, 16, 18);
    y += 7;

    const sectionTitle = (label) => {
      ensureSpace(12);
      pdf.setFont('helvetica', 'bold'); pdf.setFontSize(10.5); pdf.setTextColor(168, 121, 32);
      pdf.text(label, margin, y);
      y += 2;
      pdf.setDrawColor(210, 210, 214); pdf.setLineWidth(0.2); pdf.line(margin, y, right, y);
      y += 5;
      pdf.setTextColor(16, 16, 18);
    };
    const detailRow = (label, value) => {
      ensureSpace(7);
      pdf.setFont('helvetica', 'bold'); pdf.setFontSize(9); pdf.text(label, margin, y);
      pdf.setFont('helvetica', 'normal'); pdf.text(String(value == null || value === '' ? '—' : value), margin + 46, y, { maxWidth: right - margin - 46 });
      y += 5.8;
    };
    const moneyRow = (label, value, bold = false) => {
      ensureSpace(7);
      pdf.setFont(bold ? 'helvetica' : 'helvetica', bold ? 'bold' : 'normal'); pdf.setFontSize(9.2);
      pdf.text(label, margin, y);
      pdf.text(String(value), right, y, { align: 'right' });
      y += 5.8;
    };

    sectionTitle('MEMBER DETAILS');
    detailRow('Member Name', member.name || member.memberName || '—');
    detailRow('Member ID', memberIdCurrent || '—');
    if (member.phone) detailRow('Phone', member.phone);
    if (originalSnapshotId) detailRow('Billing Snapshot ID', originalSnapshotId);

    y += 2;
    sectionTitle('MEMBERSHIP PERIOD');
    detailRow('Plan', planName);
    detailRow('Period', `${fmtDate(period.startDate)} to ${fmtDate(period.expiryDate)} (inclusive)`);
    detailRow('Duration', `${period.duration != null ? period.duration : '—'} days`);
    detailRow('Period Reference', period.id);

    y += 2;
    sectionTitle('FEES, ADJUSTMENTS & SETTLEMENT');
    moneyRow('Plan Fee', moneyText(pf.fee));
    if (pf.discount > 0) moneyRow('Discount', '- ' + moneyText(pf.discount));
    if (pf.waiver > 0) moneyRow('Waiver', '- ' + moneyText(pf.waiver));
    moneyRow('Net Payable', moneyText(pf.netFee), true);
    moneyRow('Total Received', moneyText(pf.received), true);
    moneyRow('Outstanding Balance', moneyText(0), true);

    y += 2;
    sectionTitle(`ITEMIZED PAYMENTS (${pf.payments.length})`);
    if (pf.payments.length) {
      ensureSpace(10);
      pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8.5);
      pdf.text('Date', margin, y); pdf.text('Reference', margin + 27, y); pdf.text('Method', margin + 69, y); pdf.text('Amount', right - 36, y, { align: 'right' });
      y += 2;
      pdf.setDrawColor(210, 210, 214); pdf.line(margin, y, right, y); y += 4.5;
      pf.payments.forEach((p) => {
        ensureSpace(8);
        pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8.5);
        pdf.text(fmtDate(p.date) || '—', margin, y);
        pdf.text(String(p.receiptNo || p.id || '—'), margin + 27, y, { maxWidth: 40 });
        pdf.text(String(p.method || '—'), margin + 69, y, { maxWidth: 28 });
        pdf.text(moneyText(p.amount), right, y, { align: 'right' });
        y += 4.6;
        const noteText = [p.shiftNo ? `Shift/Ref: ${p.shiftNo}` : '', p.notes || ''].filter(Boolean).join(' · ');
        if (noteText) {
          ensureSpace(6);
          pdf.setFontSize(7.8); pdf.setTextColor(100, 100, 108);
          pdf.text(noteText, margin + 27, y, { maxWidth: right - margin - 27 });
          pdf.setTextColor(16, 16, 18);
          y += 4.4;
        }
        y += 1.4;
      });
    } else {
      pdf.setFont('helvetica', 'normal'); pdf.setFontSize(9);
      const message = isWaiver
        ? 'No payment was received. This membership period was settled by audited discount/waiver.'
        : 'No payment documents are linked to this settled period.';
      pdf.text(message, margin, y, { maxWidth: right - margin });
      y += 7;
    }

    if (pf.adjustmentsList.length) {
      y += 2;
      sectionTitle(`AUDITED DISCOUNTS / WAIVERS (${pf.adjustmentsList.length})`);
      pf.adjustmentsList.forEach((a) => {
        ensureSpace(8);
        pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8.5);
        pdf.text(`${a.type || 'Adjustment'} · ${moneyText(a.amount)}`, margin, y);
        pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8);
        pdf.text(`${fmtDate(String(a.createdAt || a.date || '').slice(0, 10))} · ${a.reason || ''}`, margin + 58, y, { maxWidth: right - margin - 58 });
        y += 5.2;
      });
    }

    ensureSpace(18);
    y += 3;
    pdf.setDrawColor(212, 175, 55); pdf.setLineWidth(0.4); pdf.line(margin, y, right, y); y += 5.5;
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8);
    pdf.setTextColor(90, 90, 98);
    pdf.text('This receipt/statement is generated in the owner browser from the canonical membership ledger.', margin, y, { maxWidth: right - margin });
    y += 4;
    pdf.text('It is issued only when the membership period is fully settled (paid or audited waiver) and is not stored as a separate document.', margin, y, { maxWidth: right - margin });
    y += 4;
    pdf.text(`Stable receipt number: ${receiptNo} · Outstanding balance: Rs. 0.00`, margin, y, { maxWidth: right - margin });
    return pdf.output('blob');
  };
  const filename = `IRONX-${String(receiptNo).replace(/[^A-Za-z0-9_-]/g, '')}.pdf`;

  showModal(`
    <h3>${esc(title)}</h3>
    <p class="field-help">Receipt <strong>${esc(receiptNo)}</strong> · Membership period fully settled · Outstanding ${esc(money(0))}</p>
    <div class="member-summary">
      <div><span>Member</span><strong>${esc(member.name || '')} (${esc(memberIdCurrent)})</strong></div>
      <div><span>Membership Period</span><strong>${esc(planName)} · ${esc(fmtDate(period.startDate))} – ${esc(fmtDate(period.expiryDate))}</strong></div>
      <div><span>Plan Fee</span><strong>${esc(money(pf.fee))}</strong></div>
      <div><span>Discount / Waiver</span><strong>${esc(money(pf.discount))} / ${esc(money(pf.waiver))}</strong></div>
      <div><span>Net Payable</span><strong>${esc(money(pf.netFee))}</strong></div>
      <div><span>Total Received</span><strong>${esc(money(pf.received))}</strong></div>
      <div><span>Outstanding</span><strong class="stat-good">${esc(money(0))}</strong></div>
      <div><span>Payments</span><strong>${esc(pf.payments.length)}${isConsolidated ? ' (consolidated)' : ''}</strong></div>
    </div>
    ${pf.payments.length ? `<div class="table-scroll"><table><thead><tr><th>Date</th><th>Reference</th><th>Method</th><th>Amount</th></tr></thead><tbody>${pf.payments.map((p) => `<tr><td>${esc(fmtDate(p.date))}</td><td>${esc(p.receiptNo || p.id || '—')}</td><td>${esc(p.method || '—')}</td><td>${esc(money(p.amount))}</td></tr>`).join('')}</tbody></table></div>` : `<p class="editor-note">${isWaiver ? 'No payment was received. This period is settled by audited discount/waiver.' : 'No payment documents are linked to this settled period.'}</p>`}
    <p class="field-help">The PDF is generated in your browser only when you choose Download or Preview. Nothing is uploaded or generated automatically.</p>
    <div class="modal-actions">
      <button class="btn btn-gold" id="periodReceiptDownload" type="button">Download PDF</button>
      <button class="btn btn-outline" id="periodReceiptPreview" type="button">Preview / Print</button>
      <button class="btn btn-outline" id="periodReceiptClose" type="button">Close</button>
    </div>`, { size: 'receipt' });
  $('#periodReceiptClose')?.addEventListener('click', closeModal);
  $('#periodReceiptDownload').onclick = () => {
    try { pdfBlobDownload(buildPdfBlob(), filename); }
    catch (err) { toast(err.message || 'Could not generate PDF.'); }
  };
  $('#periodReceiptPreview').onclick = () => {
    try {
      const url = URL.createObjectURL(buildPdfBlob());
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err) { toast(err.message || 'Could not generate PDF.'); }
  };
}

/* --------------------------------------------------------------------------
   Daily register
   -------------------------------------------------------------------------- */

function csvCell(value) {
  let s = value == null ? '' : String(value);
  // Prevent spreadsheet formula injection in exported files.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function rowsToCsv(header, rows) {
  return [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

function download(content, fn, type) {
  const b = new Blob([content], { type });
  const u = URL.createObjectURL(b);
  const a = document.createElement('a');
  a.href = u;
  a.download = fn;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 1000);
}

async function renderDailyRegister() {
  content().innerHTML = `
    <div class="search-bar">
      <input type="date" id="drDate" value="${esc(today())}" aria-label="Register date">
      <button class="btn btn-gold" id="drLoad" type="button" style="width:auto">Load</button>
      <button class="btn btn-sm" id="drExport" type="button">Export CSV</button>
    </div>
    <div class="grid" id="drStats"></div>
    <div class="card"><table id="drTable">
      <thead><tr><th>Time</th><th>Member</th><th>Member ID</th><th>Plan</th><th>Fee Status</th><th>Pending (₹)</th></tr></thead>
      <tbody></tbody>
    </table></div>`;

  async function load() {
    const d = String($('#drDate')?.value || today());
    const [att, ledger] = await Promise.all([
      db.collection('attendance').where('date', '==', d).get(),
      loadLedger(),
    ]);
    const rows = att.docs.map((x) => {
      const a = x.data();
      const member = ledger.memberMap.get(a.memberDocId)
        || ledger.members.find((m) => m.memberId === a.memberId)
        || ledger.members.find((m) => m.id === a.memberId)
        || null;
      const finance = member ? member.finance : null;
      return {
        time: a.time || '',
        name: (member && member.name) || a.memberName || '',
        mid: (member && member.memberId) || a.memberId || '',
        plan: (finance && finance.displayPlanName) || (member && member.plan) || '',
        pending: finance ? finance.due : 0,
        paymentStatusRaw: finance ? finance.paymentStatusRaw : 'Pending',
        paymentStatus: finance ? finance.paymentStatus : 'Pending',
      };
    });
    const paid = rows.filter((r) => r.paymentStatusRaw === 'Paid').length;
    const partial = rows.filter((r) => r.paymentStatusRaw === 'Partial').length;
    const pending = rows.filter((r) => r.paymentStatusRaw === 'Pending').length;
    $('#drStats').innerHTML = `
      <div class="stat"><div class="label">Total Check-ins</div><div class="value">${rows.length}</div></div>
      <div class="stat"><div class="label">Fully Paid</div><div class="value" style="color:var(--success)">${paid}</div></div>
      <div class="stat"><div class="label">Partially Paid</div><div class="value" style="color:var(--warning)">${partial}</div></div>
      <div class="stat"><div class="label">Pending</div><div class="value" style="color:var(--danger)">${pending}</div></div>`;
    $('#drTable tbody').innerHTML = rows.length ? rows.map((r) => `<tr>
      <td>${esc(r.time)}</td><td>${esc(r.name)}</td><td>${esc(r.mid)}</td><td>${esc(r.plan)}</td>
      <td>${paymentStatusBadge(r.paymentStatusRaw)}</td>
      <td>${esc(money(r.pending))}</td>
    </tr>`).join('') : '<tr><td colspan="6">No check-ins on this date.</td></tr>';
    $('#drExport').onclick = () => {
      const csv = rowsToCsv(
        ['Time', 'Member', 'MemberID', 'Plan', 'FeeStatus', 'Pending'],
        rows.map((r) => [r.time, r.name, r.mid, r.plan, r.paymentStatus, r.pending])
      );
      download(csv, 'dailyregister_' + d + '.csv', 'text/csv;charset=utf-8;');
    };
  }
  $('#drLoad').addEventListener('click', () => load().catch((err) => {
    console.error('Daily register load failed:', err && err.code);
    toast(friendlyError(err, 'Could not load the daily register.'));
  }));
  await load();
}

/* --------------------------------------------------------------------------
   Attendance
   -------------------------------------------------------------------------- */

async function renderAttendance() {
  content().innerHTML = `
    <div class="search-bar">
      <input id="attSearch" placeholder="Search member by name/phone/ID" aria-label="Search members to check in">
      <button class="btn btn-gold" id="checkinBtn" type="button" style="width:auto">Check In</button>
    </div>
    <div class="card">
      <h3>Today's Attendance (${esc(today())})</h3>
      <table id="attTable"><thead><tr><th>Member</th><th>Member ID</th><th>Time</th></tr></thead><tbody></tbody></table>
    </div>
    <div class="card"><h3>Member Attendance History</h3>
      <div class="search-bar"><input id="histSearch" placeholder="Member ID" aria-label="Member ID for attendance history"><button class="btn btn-sm" id="histBtn" type="button">View</button></div>
      <div id="histOut"></div>
    </div>`;
  await loadTodayAtt();
  $('#checkinBtn').addEventListener('click', () => checkin());
  $('#histBtn').addEventListener('click', async () => {
    const mid = String($('#histSearch')?.value || '').trim();
    const out = $('#histOut');
    if (!mid) { if (out) out.innerHTML = '<p>Enter a Member ID to view history.</p>'; return; }
    const snap = await db.collection('attendance').where('memberId', '==', mid).get();
    const rows = snap.docs.map((d) => d.data()).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    if (out) out.innerHTML = rows.length ? '<ul>' + rows.map((r) => `<li>${esc(fmtDate(r.date))} ${esc(r.time || '')}</li>`).join('') + '</ul>' : '<p>No attendance records found for this Member ID.</p>';
  });
}

async function loadTodayAtt() {
  const snap = await db.collection('attendance').where('date', '==', today()).get();
  const tb = $('#attTable tbody');
  if (!tb) return;
  const rows = snap.docs.map((d) => d.data());
  tb.innerHTML = rows.length
    ? rows.map((a) => `<tr><td>${esc(a.memberName)}</td><td>${esc(a.memberId)}</td><td>${esc(a.time)}</td></tr>`).join('')
    : '<tr><td colspan="3">No check-ins yet today.</td></tr>';
}

async function checkin() {
  const q = prompt('Enter name, phone or Member ID:');
  if (!q) return;
  const snap = await db.collection('members').get();
  const needle = q.trim().toLowerCase();
  const m = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .find((x) => String(x.name || '').toLowerCase().includes(needle) || String(x.phone || '') === q.trim() || String(x.memberId || '').toLowerCase() === needle);
  if (!m) { toast('Member not found'); return; }
  const dateStr = today();
  const dup = await db.collection('attendance').where('memberId', '==', m.memberId).where('date', '==', dateStr).get();
  if (!dup.empty) { toast('Already checked in today'); return; }
  const now = new Date();
  const time = now.toLocaleTimeString('en-IN', { timeZone: IST_TZ });
  await db.collection('attendance').add({ memberDocId: m.id, memberId: m.memberId, memberName: m.name, date: dateStr, time, createdAt: now.toISOString() });
  toast(m.name + ' checked in');
  await loadTodayAtt();
}

/* --------------------------------------------------------------------------
   Expenses
   -------------------------------------------------------------------------- */

async function renderExpenses() {
  const snap = await db.collection('expenses').get();
  const arr = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  content().innerHTML = `
    <div class="page-tabs"><button class="page-tab" id="openStaffTab" type="button">Staff &amp; Salary</button><button class="page-tab is-active" type="button">Expenses</button></div>
    <div class="grid"><div class="stat"><div class="label">Total Expenses</div><div class="value">${esc(money(arr.reduce((sum,e)=>sum+(Number(e.amount)||0),0)))}</div></div></div>
    <button class="btn btn-gold" id="addExpBtn" type="button" style="margin-bottom:12px;max-width:220px">+ Add Expense</button>
    <div class="card"><table>
      <thead><tr><th>Date</th><th>Category</th><th>Amount</th><th>Description</th></tr></thead>
      <tbody>${arr.length ? arr.map((e) => `<tr><td>${esc(fmtDate(e.date))}</td><td>${esc(e.category)}</td><td>${esc(money(e.amount))}</td><td>${esc(e.description || '')}</td></tr>`).join('') : '<tr><td colspan="4">No expenses recorded yet.</td></tr>'}</tbody>
    </table></div>`;
  $('#addExpBtn').addEventListener('click', () => expenseForm());
  $('#openStaffTab').addEventListener('click', () => loadView('staff'));
}

function expenseForm() {
  showModal(`
    <h3>Add Expense</h3>
    <form id="expForm">
      <div class="form-row">
        <div class="form-group"><label for="expDate">Date</label><input id="expDate" type="date" name="date" value="${esc(today())}" required></div>
        <div class="form-group"><label for="expCategory">Category</label><select id="expCategory" name="category"><option>Rent</option><option>Electricity</option><option>Trainer Salary</option><option>Equipment</option><option>Repairs</option><option>Cleaning</option><option>Marketing</option><option>Other</option></select></div>
      </div>
      <div class="form-group"><label for="expAmount">Amount (₹)</label><input id="expAmount" type="number" name="amount" min="0.01" step="0.01" required></div>
      <div class="form-group"><label for="expDesc">Description</label><textarea id="expDesc" name="description"></textarea></div>
      <button type="submit" class="btn btn-gold">Save</button>
    </form>`);
  const form = $('#expForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const fd = new FormData(form);
      const amount = Number(fd.get('amount'));
      if (!Number.isFinite(amount) || amount <= 0) { toast('Enter a valid expense amount.'); return; }
      await db.collection('expenses').add({
        date: String(fd.get('date') || today()),
        category: String(fd.get('category') || 'Other'),
        amount,
        description: String(fd.get('description') || '').trim(),
        createdAt: new Date().toISOString(),
      });
      toast('Expense added');
      closeModal();
      await renderExpenses();
    } catch (err) {
      console.error('Expense save failed:', err && err.code);
      toast(friendlyError(err, 'Could not save the expense.'));
    } finally {
      if (submitBtn && document.contains(submitBtn)) submitBtn.disabled = false;
    }
  });
}

/* --------------------------------------------------------------------------
   Staff & salary
   -------------------------------------------------------------------------- */

async function renderStaff() {
  const [snap, sh] = await Promise.all([
    db.collection('staff').get(),
    db.collection('salaryPayments').get(),
  ]);
  const arr = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  const salaryHistory = sh.docs
    .map((d) => d.data())
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const totalSalary = arr.reduce((s, x) => s + (Number(x.salary) || 0), 0);

  content().innerHTML = `
    <div class="page-tabs"><button class="page-tab is-active" type="button">Staff &amp; Salary</button><button class="page-tab" id="openExpensesTab" type="button">Expenses</button></div>
    <div class="search-bar" style="flex-wrap:wrap">
      <span style="flex:1;min-width:180px">Total Monthly Salary: <b>${esc(money(totalSalary))}</b></span>
      <button class="btn btn-gold" id="addStaffBtn" type="button" style="width:auto">+ Add Staff</button>
      <button class="btn btn-sm" id="printStaffBtn" type="button">🖨 Print Staff List</button>
    </div>
    <div class="card"><table>
      <thead><tr><th>Name</th><th>Role</th><th>Phone</th><th>Salary</th><th>Joining</th><th>Actions</th></tr></thead>
      <tbody>${arr.length ? arr.map((s) => `<tr>
        <td>${esc(s.name)}</td><td>${esc(s.role)}</td><td>${esc(s.phone || '')}</td><td>${esc(money(s.salary))}</td><td>${esc(fmtDate(s.joiningDate))}</td>
        <td><div class="row-actions">
          <button class="btn btn-sm" type="button" data-action="pay" data-id="${esc(s.id)}">Pay Salary</button>
          <button class="btn btn-sm btn-danger" type="button" data-action="delete" data-id="${esc(s.id)}">Del</button>
        </div></td>
      </tr>`).join('') : '<tr><td colspan="6">No staff added yet.</td></tr>'}</tbody>
    </table></div>
    <div class="card"><h3>Salary Payment History</h3><table id="salTable"><thead><tr><th>Date</th><th>Staff</th><th>Amount</th><th>Method</th></tr></thead><tbody>
      ${salaryHistory.length ? salaryHistory.map((p) => `<tr><td>${esc(fmtDate(p.date))}</td><td>${esc(p.staffName)}</td><td>${esc(money(p.amount))}</td><td>${esc(p.method)}</td></tr>`).join('') : '<tr><td colspan="4">No salary payments recorded yet.</td></tr>'}
    </tbody></table></div>`;

  $('#addStaffBtn').addEventListener('click', () => staffForm());
  $('#openExpensesTab').addEventListener('click', () => loadView('expenses'));
  $('#printStaffBtn').addEventListener('click', () => {
    const w = window.open('', '_blank');
    if (!w) { toast('Allow pop-ups to print the staff list.'); return; }
    w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>IRONX Staff List</title></head><body style="font-family:Arial;padding:20px">
      <h2>IRONX FITNESS CLUB - Staff List</h2>
      <table border="1" cellpadding="8" style="border-collapse:collapse;width:100%">
        <tr><th>Name</th><th>Role</th><th>Phone</th><th>Salary</th><th>Joining</th></tr>
        ${arr.map((s) => `<tr><td>${esc(s.name)}</td><td>${esc(s.role)}</td><td>${esc(s.phone || '')}</td><td>${esc(money(s.salary))}</td><td>${esc(fmtDate(s.joiningDate))}</td></tr>`).join('')}
      </table>
      <script>window.print();<\/script>
    </body></html>`);
    w.document.close();
  });

  bindActions(content(), async (action, id) => {
    if (action === 'pay') await payStaff(id);
    else if (action === 'delete') await deleteStaff(id);
  });
}

async function payStaff(id) {
  const d = await db.collection('staff').doc(id).get();
  if (!d.exists) { toast('Staff member not found.'); return; }
  const s = d.data();
  const name = s.name || 'staff';
  const sal = Number(s.salary) || 0;
  const amt = prompt('Salary amount for ' + name + ' (default ' + sal + '):', String(sal));
  if (amt === null || amt === '') return;
  const amount = Number(amt);
  if (!Number.isFinite(amount) || amount <= 0) { toast('Enter a valid salary amount.'); return; }
  const method = prompt('Method (Cash/UPI/Card/Bank):', 'Cash') || 'Cash';
  const dateStr = today();
  const now = new Date().toISOString();
  await db.collection('salaryPayments').add({ staffId: id, staffName: name, amount, method, date: dateStr, createdAt: now });
  await db.collection('expenses').add({ date: dateStr, category: 'Trainer Salary', amount, description: 'Salary - ' + name, createdAt: now });
  toast('Salary paid');
  await renderStaff();
}

async function deleteStaff(id) {
  const d = await db.collection('staff').doc(id).get();
  if (!d.exists) { toast('Staff member not found.'); return; }
  const name = d.data().name || 'this staff member';
  if (!confirm(`Delete staff "${name}"?`)) return;
  await db.collection('staff').doc(id).delete();
  toast('Staff deleted');
  await renderStaff();
}

function staffForm(s = null) {
  const roles = ['Trainer', 'Cleaning', 'Receptionist', 'Manager', 'Other'];
  const role = s?.role || 'Trainer';
  const roleList = roles.includes(role) ? roles : [role, ...roles];
  showModal(`
    <h3>${s ? 'Edit' : 'Add'} Staff</h3>
    <form id="staffForm">
      <div class="form-row">
        <div class="form-group"><label for="sfName">Name</label><input id="sfName" name="name" value="${esc(s?.name || '')}" required></div>
        <div class="form-group"><label for="sfRole">Role</label><select id="sfRole" name="role">${optionList(roleList, role)}</select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="sfPhone">Phone</label><input id="sfPhone" name="phone" value="${esc(s?.phone || '')}"></div>
        <div class="form-group"><label for="sfSalary">Monthly Salary (₹)</label><input id="sfSalary" type="number" name="salary" min="0" step="0.01" value="${esc(s?.salary ?? 0)}" required></div>
      </div>
      <div class="form-group"><label for="sfJoining">Joining Date</label><input id="sfJoining" type="date" name="joiningDate" value="${esc(s?.joiningDate || today())}" required></div>
      <div class="form-group"><label for="sfNotes">Notes</label><textarea id="sfNotes" name="notes">${esc(s?.notes || '')}</textarea></div>
      <button type="submit" class="btn btn-gold">Save</button>
    </form>`);
  const form = $('#staffForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const fd = new FormData(form);
      const name = String(fd.get('name') || '').trim();
      const salary = Number(fd.get('salary'));
      if (!name || !Number.isFinite(salary) || salary < 0) { toast('Enter a valid name and monthly salary.'); return; }
      const data = {
        name,
        role: String(fd.get('role') || 'Trainer'),
        phone: String(fd.get('phone') || '').trim(),
        salary,
        joiningDate: String(fd.get('joiningDate') || today()),
        notes: String(fd.get('notes') || '').trim(),
        updatedAt: new Date().toISOString(),
      };
      if (s) {
        await db.collection('staff').doc(s.id).update(data);
      } else {
        data.createdAt = data.updatedAt;
        await db.collection('staff').add(data);
      }
      toast('Saved');
      closeModal();
      await renderStaff();
    } catch (err) {
      console.error('Staff save failed:', err && err.code);
      toast(friendlyError(err, 'Could not save the staff member.'));
    } finally {
      if (submitBtn && document.contains(submitBtn)) submitBtn.disabled = false;
    }
  });
}

/* --------------------------------------------------------------------------
   Reports & exports
   -------------------------------------------------------------------------- */

async function renderReports() {
  content().innerHTML = '<p class="loading-note">Loading real business records…</p>';
  const [ledger, extra] = await Promise.all([loadLedger(), reportCache ? Promise.resolve(reportCache) : Promise.all(['expenses','salaryPayments','attendance','leads','membershipApplications'].map(async (col) => { const snap = await db.collection(col).limit(5000).get(); return [col, snap.docs.map((d) => ({ id:d.id, ...d.data() }))]; })).then((rows) => Object.fromEntries(rows))]);
  reportCache = extra;
  const shiftMonth = (iso, n) => { const [y,m] = iso.slice(0,7).split('-').map(Number); const d = new Date(Date.UTC(y,m-1+n,1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}`; };
  const lastDay = (ym) => new Date(Date.UTC(Number(ym.slice(0,4)),Number(ym.slice(5,7)),0)).getUTCDate();
  const monthKeys = (start,end) => { const keys=[]; let m=start.slice(0,7); while(m<=end.slice(0,7)&&keys.length<24){keys.push(m);m=shiftMonth(`${m}-01`,1);} return keys; };
  const chart = (title, rows, currency=true) => {
    if (!rows.length || rows.every((r)=>!Number(r.value))) return `<article class="analytics-card"><h4>${esc(title)}</h4><p class="analytics-empty">No recorded data for this range.</p></article>`;
    const max=Math.max(1,...rows.map((r)=>Number(r.value)||0));
    return `<article class="analytics-card"><h4>${esc(title)}</h4><div class="analytics-bars" role="img" aria-label="${esc(title)}">${rows.map((r)=>`<div title="${esc(r.label)}: ${currency?esc(money(r.value)):esc(r.value)}"><i style="height:${Math.max(2,Math.round((Number(r.value)||0)/max*100))}%"></i><small>${esc(r.label)}</small><b>${currency?esc(money(r.value)):esc(r.value)}</b></div>`).join('')}</div></article>`;
  };
  const counts = (title, rows) => `<article class="analytics-card"><h4>${esc(title)}</h4>${rows.length?rows.map((r)=>`<div class="analytics-count-row"><span>${esc(r.label)}</span><strong>${esc(r.value)}</strong><i style="--count-width:${Math.min(100,Math.round(100*Number(r.value)/Math.max(1,...rows.map((x)=>Number(x.value)))))}%"></i></div>`).join(''):'<p class="analytics-empty">No recorded data.</p>'}</article>`;
  const render = (range, preset) => {
    const inside=(d)=>{const date=String(d||'').slice(0,10);return date>=range.start&&date<=range.end;};
    const payments=ledger.payments.filter((p)=>inside(p.date)&&Finance.isPaymentRevenue(p));
    const expenses=extra.expenses.filter((x)=>inside(x.date)&&!/salary|payroll/i.test(String(x.category||x.type||'')));
    const salaries=extra.salaryPayments.filter((x)=>inside(x.date));
    const revenue=payments.reduce((n,p)=>n+(Number(p.amount)||0),0);
    const expense=expenses.reduce((n,x)=>n+(Number(x.amount)||0),0)+salaries.reduce((n,x)=>n+(Number(x.amount)||0),0);
    const months=monthKeys(range.start,range.end);
    const monthlyAmount=(rows,key='date')=>months.map((m)=>({label:m.slice(5),value:rows.filter((x)=>String(x[key]||'').slice(0,7)===m).reduce((n,x)=>n+(Number(x.amount)||0),0)}));
    const monthlyCount=(rows,key)=>months.map((m)=>({label:m.slice(5),value:rows.filter((x)=>String(x[key]||'').slice(0,7)===m).length}));
    const members=ledger.members; const periodFin=ledger.periods; const rawPeriods=periodFin.map((p)=>p.period||p);
    const active=members.filter((m)=>['Active','Expiring Soon'].includes(m.finance.membershipStatus)).length;
    const expired=members.filter((m)=>m.finance.membershipStatus==='Expired').length;
    const scheduled=periodFin.filter((p)=>p.lifecycleStatus==='Scheduled').length;
    const newMembers=members.filter((m)=>inside(m.joiningDate)).length;
    const renewals=rawPeriods.filter((p)=>p.renewedFromPeriodId&&inside(p.createdAt||p.startDate)).length;
    const due=members.reduce((n,m)=>n+(Number(m.finance.due)||0),0);
    const planMap=new Map();rawPeriods.forEach((p)=>{const name=p.planName||'Unspecified';planMap.set(name,(planMap.get(name)||0)+1);});
    const categoryMap=new Map();expenses.forEach((e)=>{const key=String(e.category||e.type||'Other').slice(0,50);categoryMap.set(key,(categoryMap.get(key)||0)+(Number(e.amount)||0));});
    const expiry=members.filter((m)=>{const d=m.finance.displayExpiryDate||m.expiryDate||'';return d>=today()&&d<=addDaysIso(today(),7)&&['Active','Expiring Soon'].includes(m.finance.membershipStatus);});
    const kpi=[['Total revenue',money(revenue),'good'],['Total expenditure',money(expense),'bad'],['Net income',money(revenue-expense),'gold'],['Total outstanding fees',money(due),'warn'],['Total members',members.length,'gold'],['Active members',active,'good'],['New members',newMembers,'gold'],['Renewals',renewals,'gold']];
    content().innerHTML=`<div class="analytics-head"><div><h3>Business Analytics</h3><p>Real Firestore records · ${esc(fmtDate(range.start))} – ${esc(fmtDate(range.end))}</p></div><button class="btn btn-sm" id="analyticsExport">⇩ Export CSV</button></div><div class="analytics-filters"><select id="analyticsRange"><option value="current-month">Current Month</option><option value="last-month">Last Month</option><option value="last-3">Last 3 Months</option><option value="last-6">Last 6 Months</option><option value="current-year">Current Year</option><option value="custom">Custom Range</option></select><input id="analyticsFrom" type="date" value="${esc(range.start)}" hidden><input id="analyticsTo" type="date" value="${esc(range.end)}" hidden></div><div class="analytics-kpis">${kpi.map(([label,value,tone])=>`<article><span>${esc(label)}</span><strong class="stat-${tone==='gold'?'warn':tone}">${esc(value)}</strong></article>`).join('')}</div>
      <div class="analytics-grid">${chart('Monthly revenue trend',monthlyAmount(payments))}${chart('Revenue vs expenditure',months.map((m,i)=>({label:m.slice(5),value:(monthlyAmount(payments)[i]?.value||0)-(monthlyAmount([...expenses,...salaries])[i]?.value||0)})))}${chart('Net income trend',months.map((m,i)=>({label:m.slice(5),value:(monthlyAmount(payments)[i]?.value||0)-(monthlyAmount([...expenses,...salaries])[i]?.value||0)})))}${chart('Monthly membership growth',monthlyCount(members,'joiningDate'),false)}${counts('Membership distribution',[{label:'Active',value:active},{label:'Expired',value:expired},{label:'Scheduled',value:scheduled}])}${counts('Membership plan popularity',[...planMap.entries()].sort((a,b)=>b[1]-a[1]).slice(0,8).map(([label,value])=>({label,value})))}${counts('Payment collection status',['Pending','Partial','Paid'].map((s)=>({label:s==='Partial'?'Partially Paid':s==='Paid'?'Fully Paid':s,value:periodFin.filter((p)=>p.paymentStatusRaw===s).length})))}${chart('Cash vs UPI collection',['Cash','UPI'].map((m)=>({label:m,value:payments.filter((p)=>String(p.method||'').toLowerCase()===m.toLowerCase()).reduce((n,p)=>n+(Number(p.amount)||0),0)})))}${chart('Staff salary expenditure',monthlyAmount(salaries))}${counts('Expense category breakdown',[...categoryMap.entries()].sort((a,b)=>b[1]-a[1]).slice(0,8).map(([label,value])=>({label,value:money(value)})))}${chart('Attendance trends',monthlyCount(extra.attendance.filter((a)=>inside(a.date)),'date'),false)}${counts('Renewals and retention',[{label:'Renewals in range',value:renewals},{label:'Active members',value:active}])}${counts('Lead conversion funnel',[{label:'Enquiries',value:extra.leads.filter((x)=>inside(x.createdAt||x.date)).length},{label:'Joined',value:extra.leads.filter((x)=>x.status==='Joined'&&inside(x.updatedAt||x.createdAt||x.date)).length}])}${counts('Membership application status',['Pending','Approved','Rejected'].map((s)=>({label:s,value:extra.membershipApplications.filter((a)=>a.status===s&&inside(a.createdAt)).length})))}<article class="analytics-card"><h4>Upcoming membership expiries (7 days)</h4>${expiry.length?expiry.slice(0,10).map((m)=>`<div class="analytics-expiry"><span>${esc(m.memberId||'')} · ${esc(m.name||'Member')}</span><small>${esc(fmtDate(m.finance.displayExpiryDate||m.expiryDate))}</small></div>`).join(''):'<p class="analytics-empty">No memberships expiring in the next seven days.</p>'}</article></div>
      <details class="analytics-exports"><summary>CSV downloads and JSON backup</summary><div class="row-actions"><button class="btn btn-sm" id="r1" type="button">Payments CSV</button><button class="btn btn-sm" id="r2" type="button">Pending Payments CSV</button><button class="btn btn-sm" id="r3" type="button">Active Members CSV</button><button class="btn btn-sm" id="r4" type="button">Expired Members CSV</button><button class="btn btn-sm" id="r6" type="button">Expenses CSV</button><button class="btn btn-sm" id="r7" type="button">Staff CSV</button><button class="btn btn-sm" id="r8" type="button">Leads CSV</button><button class="btn btn-sm" id="r9" type="button">Attendance CSV</button><button class="btn btn-sm" id="r5" type="button">Download JSON Backup</button></div></details>`;
    $('#analyticsRange').value=preset;
    $('#analyticsRange').onchange=()=>{const v=$('#analyticsRange').value;if(v==='custom'){$('#analyticsFrom').hidden=false;$('#analyticsTo').hidden=false;return;}let r;if(v==='current-month')r={start:`${today().slice(0,7)}-01`,end:today()};else if(v==='last-month'){const m=shiftMonth(today(),-1);r={start:`${m}-01`,end:`${m}-${String(lastDay(m)).padStart(2,'0')}`};}else if(v==='current-year')r={start:`${today().slice(0,4)}-01-01`,end:today()};else{const n=v==='last-3'?3:6;const m=shiftMonth(today(),-(n-1));r={start:`${m}-01`,end:today()};}render(r,v);};
    const custom=()=>{const start=$('#analyticsFrom').value,end=$('#analyticsTo').value;if(start&&end&&start<=end)render({start,end},'custom');};$('#analyticsFrom').onchange=custom;$('#analyticsTo').onchange=custom;
    $('#analyticsExport').onclick=()=>{const rows=[['Metric','Value'],...kpi.map(([label,value])=>[label,value])];download(rowsToCsv(rows[0],rows.slice(1)),`ironx-analytics-${range.start}-${range.end}.csv`,'text/csv;charset=utf-8;');};
    const run=(fn)=>()=>Promise.resolve().then(fn).catch((err)=>{console.error('Export failed:',err&&err.code);toast(friendlyError(err,'Export failed.'));});
    $('#r1').onclick=run(()=>exportCSV('payments','payments.csv'));$('#r2').onclick=run(exportPending);$('#r3').onclick=run(()=>exportMembers((l)=>l.members.filter((m)=>['Active','Expiring Soon'].includes(m.finance.membershipStatus)),'active.csv'));$('#r4').onclick=run(()=>exportMembers((l)=>l.members.filter((m)=>m.finance.membershipStatus==='Expired'),'expired.csv'));$('#r6').onclick=run(()=>exportCSV('expenses','expenses.csv'));$('#r7').onclick=run(()=>exportCSV('staff','staff.csv'));$('#r8').onclick=run(()=>exportCSV('leads','leads.csv'));$('#r9').onclick=run(()=>exportCSV('attendance','attendance.csv'));$('#r5').onclick=run(backupJSON);
  };
  render({start:shiftMonth(today(),-5)+'-01',end:today()},'last-6');
}

function csvValue(value) {
  if (value && typeof value === 'object') return JSON.stringify(value);
  return value;
}

async function exportCSV(col, fn) {
  const snap = await db.collection(col).get();
  const rows = snap.docs.map((d) => d.data());
  if (!rows.length) { toast('No data'); return; }
  const keySet = new Set();
  rows.forEach((r) => Object.keys(r).forEach((k) => keySet.add(k)));
  const keys = Array.from(keySet);
  const csv = rowsToCsv(keys, rows.map((r) => keys.map((k) => csvValue(r[k]))));
  download(csv, fn, 'text/csv;charset=utf-8;');
  toast('Export ready');
}

async function exportPending() {
  const ledger = await loadLedger();
  const rows = ledger.members.filter((m) => m.finance.due > 0).map((m) => ({
    memberId: m.memberId || '',
    name: m.name || '',
    phone: m.phone || '',
    netFee: m.finance.netFee,
    received: m.finance.received,
    discountWaiver: m.finance.adjustments,
    pendingBalance: m.finance.due,
    paymentStatus: m.finance.paymentStatus,
    membershipStatus: m.finance.membershipStatus,
    expiryDate: m.finance.displayExpiryDate || m.expiryDate || '',
  }));
  const keys = ['memberId', 'name', 'phone', 'netFee', 'received', 'discountWaiver', 'pendingBalance', 'paymentStatus', 'membershipStatus', 'expiryDate'];
  const csv = rowsToCsv(keys, rows.map((r) => keys.map((k) => r[k] ?? '')));
  download(csv, 'pending.csv', 'text/csv;charset=utf-8;');
  toast(rows.length ? 'Export ready' : 'No pending payments');
}

async function exportMembers(predicate, fn) {
  const ledger = await loadLedger();
  const members = typeof predicate === 'function' ? predicate(ledger) : ledger.members;
  const rows = members.map((m) => ({
    memberId: m.memberId || '',
    name: m.name || '',
    phone: m.phone || '',
    plan: m.finance.displayPlanName || m.plan || '',
    startDate: m.finance.displayStartDate || m.startDate || '',
    expiryDate: m.finance.displayExpiryDate || m.expiryDate || '',
    totalFee: m.finance.totalFee,
    adjustments: m.finance.adjustments,
    netFee: m.finance.netFee,
    amountPaid: m.finance.received,
    pendingBalance: m.finance.due,
    paymentStatus: m.finance.paymentStatus,
    membershipStatus: m.finance.membershipStatus,
  }));
  const keys = ['memberId', 'name', 'phone', 'plan', 'startDate', 'expiryDate', 'totalFee', 'adjustments', 'netFee', 'amountPaid', 'pendingBalance', 'paymentStatus', 'membershipStatus'];
  const csv = rowsToCsv(keys, rows.map((r) => keys.map((k) => r[k] ?? '')));
  download(csv, fn, 'text/csv;charset=utf-8;');
  toast(rows.length ? 'Export ready' : 'No matching members');
}

async function backupJSON() {
  const cols = [
    'members', 'membershipPeriods', 'plans', 'payments', 'membershipAdjustments', 'attendance', 'leads',
    'expenses', 'staff', 'salaryPayments', 'gymInfo', 'siteContent',
    'staffAttendance', 'staffTasks', 'reminders', 'membershipApplications', 'communicationSettings', 'messageLogs',
  ];
  const out = {};
  for (const c of cols) {
    const s = await db.collection(c).get();
    out[c] = s.docs.map((d) => ({ id: d.id, ...d.data() }));
  }
  download(JSON.stringify(out, null, 2), 'backup.json', 'application/json');
  toast('Backup downloaded');
}

/* --------------------------------------------------------------------------
   Gym info (verified knowledge base for the AI assistant + public contact)
   -------------------------------------------------------------------------- */

async function renderSettings() {
  const d = await db.collection('gymInfo').doc('main').get();
  const g = d.exists && d.data() && typeof d.data() === 'object' ? d.data() : {};
  const plans = Array.isArray(g.plans) ? g.plans : [];
  const offers = Array.isArray(g.offers) ? g.offers : [];
  const policies = Array.isArray(g.policies) ? g.policies : [];
  const faqs = Array.isArray(g.faqs) ? g.faqs : [];

  content().innerHTML = `
    <div class="card">
      <h3>Gym Info (Verified — used by AI Assistant &amp; public contact details)</h3>
      <div class="editor-note">
        Phone, address, timings, email and WhatsApp saved here are used by the AI assistant and the public homepage. Public membership prices come from the <b>Membership Plans</b> section, not from the Plans JSON below.
      </div>
      <form id="gymInfoForm">
        <div class="form-row">
          <div class="form-group"><label for="giClub">Club Name</label><input id="giClub" name="clubName" value="${esc(g.clubName || 'IRONX FITNESS CLUB – UNISEX')}" required></div>
          <div class="form-group"><label for="giPhone">Phone</label><input id="giPhone" name="phone" value="${esc(g.phone || '9779767776')}" required></div>
        </div>
        <div class="form-row">
          <div class="form-group"><label for="giEmail">Email (optional)</label><input id="giEmail" name="email" type="email" value="${esc(g.email || '')}" placeholder="e.g. contact@ironxgym.com"><span class="field-help">Shown on the public homepage only when filled.</span></div>
          <div class="form-group"><label for="giWhatsapp">WhatsApp number (optional)</label><input id="giWhatsapp" name="whatsapp" value="${esc(g.whatsapp || '')}" placeholder="Defaults to the phone number above"><span class="field-help">Indian mobile number used for wa.me links.</span></div>
        </div>
        <div class="form-group"><label for="giAddress">Address</label><textarea id="giAddress" name="address">${esc(g.address || 'Shastri Nagar, Opposite 199 Store, Batala, Punjab.')}</textarea></div>
        <div class="form-row">
          <div class="form-group"><label for="giTimings">Timings (Mon-Sat)</label><input id="giTimings" name="timings" value="${esc(g.timings || 'Monday–Saturday, 5:30 AM–9:30 PM')}"></div>
          <div class="form-group"><label for="giLadies">Ladies-only Timing</label><input id="giLadies" name="ladiesTiming" value="${esc(g.ladiesTiming || '12 PM–2 PM')}"></div>
        </div>
        <div class="form-group"><label for="giClosed">Sunday</label><input id="giClosed" name="closedDay" value="${esc(g.closedDay || 'Closed')}"></div>
        <div class="form-group"><label for="plansJson">Plans for AI assistant (JSON array: name, days, price)</label><textarea name="plansJson" id="plansJson" class="mono" rows="6" spellcheck="false">${esc(JSON.stringify(plans, null, 2))}</textarea><span class="field-help">Used only as AI assistant context. The public homepage always reads the Membership Plans collection.</span></div>
        <div class="form-group"><label for="offersJson">Offers (JSON array of {title, description, validUntil})</label><textarea name="offersJson" id="offersJson" class="mono" rows="4" spellcheck="false">${esc(JSON.stringify(offers, null, 2))}</textarea></div>
        <div class="form-group"><label for="policiesJson">Policies (JSON array of {key, value})</label><textarea name="policiesJson" id="policiesJson" class="mono" rows="4" spellcheck="false">${esc(JSON.stringify(policies, null, 2))}</textarea></div>
        <div class="form-group"><label for="faqsJson">FAQs (JSON array of {q, a})</label><textarea name="faqsJson" id="faqsJson" class="mono" rows="4" spellcheck="false">${esc(JSON.stringify(faqs, null, 2))}</textarea></div>
        <button type="submit" class="btn btn-gold" id="giSave">Save Gym Info</button>
        <p id="giMsg" class="status-line" role="status" hidden></p>
      </form>
    </div>`;

  const form = $('#gymInfoForm');
  const msgEl = $('#giMsg');
  const setMsg = (text, isError) => {
    if (!msgEl) return;
    msgEl.textContent = text || '';
    msgEl.hidden = !text;
    msgEl.className = isError ? 'error' : 'status-line success-text';
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setMsg('', false);
    const fd = new FormData(form);
    const email = String(fd.get('email') || '').trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      setMsg('Enter a valid email address or leave the field blank.', true);
      return;
    }
    const data = {
      clubName: String(fd.get('clubName') || '').trim(),
      phone: String(fd.get('phone') || '').trim(),
      email,
      whatsapp: String(fd.get('whatsapp') || '').trim(),
      address: String(fd.get('address') || '').trim(),
      timings: String(fd.get('timings') || '').trim(),
      ladiesTiming: String(fd.get('ladiesTiming') || '').trim(),
      closedDay: String(fd.get('closedDay') || '').trim(),
      updatedAt: new Date().toISOString(),
    };
    if (!data.clubName || !data.phone) {
      setMsg('Club name and phone are required.', true);
      return;
    }
    try {
      data.plans = JSON.parse(String(fd.get('plansJson') || '[]'));
      data.offers = JSON.parse(String(fd.get('offersJson') || '[]'));
      data.policies = JSON.parse(String(fd.get('policiesJson') || '[]'));
      data.faqs = JSON.parse(String(fd.get('faqsJson') || '[]'));
    } catch (err) {
      setMsg('Invalid JSON: ' + (err && err.message ? err.message : 'check the brackets and quotes.'), true);
      return;
    }
    if (!Array.isArray(data.plans) || data.plans.some((p) => !p || !p.name || !Number.isFinite(Number(p.price)))) {
      setMsg('Plans must be a JSON array where each plan has a name and a numeric price.', true);
      return;
    }
    ['offers', 'policies', 'faqs'].forEach((key) => { if (!Array.isArray(data[key])) data[key] = []; });

    const saveBtn = $('#giSave');
    if (saveBtn) saveBtn.disabled = true;
    try {
      await db.collection('gymInfo').doc('main').set(data, { merge: true });
      setMsg('Saved! The AI assistant and public homepage will use the updated gym info (homepage changes can take a few minutes to appear).', false);
    } catch (err) {
      console.error('Gym info save failed:', err && err.code);
      setMsg('Save failed: ' + friendlyError(err, 'Could not save gym info.'), true);
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });
}

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */

function startApp() {
  firebase.initializeApp(firebaseConfig);
  auth = firebase.auth();
  db = firebase.firestore();
  bindShell();
  bindAuth();
}

if (typeof firebase === 'undefined') {
  const text = $('#authLoaderText');
  if (text) text.textContent = 'The dashboard could not load because the Firebase SDK failed to load. Check your connection and reload the page.';
  const spinner = $('.auth-loader__spinner');
  if (spinner) spinner.hidden = true;
} else {
  startApp();
}

