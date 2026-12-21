/* IRONX FITNESS CLUB — Owner login behaviour */
import { firebaseConfig } from './firebase-config.js';

const DASHBOARD_URL = '/dashboard';
const NOT_OWNER_MESSAGE = 'This account is not authorised for owner access. Only the gym owner account can open the dashboard.';

const form = document.getElementById('loginForm');
const emailInput = document.getElementById('loginEmail');
const passwordInput = document.getElementById('loginPassword');
const emailError = document.getElementById('loginEmailError');
const passwordError = document.getElementById('loginPasswordError');
const alertBox = document.getElementById('authError');
const submitBtn = document.getElementById('loginSubmit');
const toggleBtn = document.getElementById('togglePassword');

const ERROR_MESSAGES = {
  'auth/invalid-email': 'Enter a valid email address.',
  'auth/missing-email': 'Enter your email address.',
  'auth/missing-password': 'Enter your password.',
  'auth/wrong-password': 'Incorrect email or password. Please check your details and try again.',
  'auth/user-not-found': 'Incorrect email or password. Please check your details and try again.',
  'auth/invalid-credential': 'Incorrect email or password. Please check your details and try again.',
  'auth/invalid-login-credentials': 'Incorrect email or password. Please check your details and try again.',
  'auth/user-disabled': 'This account has been disabled. Contact the gym administrator.',
  'auth/too-many-requests': 'Too many sign-in attempts. Please wait a few minutes and try again.',
  'auth/network-request-failed': 'Network error. Check your internet connection and try again.',
  'auth/operation-not-allowed': 'Email/password sign-in is not enabled for this project. Contact the administrator.',
};

let submitting = false;

function setAlert(message) {
  if (!alertBox) return;
  alertBox.textContent = message || '';
  alertBox.hidden = !message;
}

function clearFieldErrors() {
  if (emailError) emailError.textContent = '';
  if (passwordError) passwordError.textContent = '';
  if (emailInput) emailInput.closest('.auth-field')?.classList.remove('has-error');
  if (passwordInput) passwordInput.closest('.auth-field')?.classList.remove('has-error');
}

function setFieldError(input, errorEl, message) {
  if (input) {
    input.closest('.auth-field')?.classList.add('has-error');
    input.setAttribute('aria-invalid', 'true');
  }
  if (errorEl) errorEl.textContent = message;
}

function setSubmitting(busy) {
  submitting = busy;
  if (submitBtn) {
    submitBtn.disabled = busy;
    submitBtn.classList.toggle('is-loading', busy);
    submitBtn.setAttribute('aria-busy', String(busy));
    const label = submitBtn.querySelector('.auth-submit__label');
    if (label) label.textContent = busy ? 'Signing in…' : 'Sign in to dashboard';
  }
  if (emailInput) emailInput.readOnly = busy;
  if (passwordInput) passwordInput.readOnly = busy;
}

function validate() {
  clearFieldErrors();
  setAlert('');
  let ok = true;
  const email = String(emailInput?.value || '').trim();
  const password = String(passwordInput?.value || '');

  if (!email) {
    setFieldError(emailInput, emailError, 'Enter your email address.');
    ok = false;
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    setFieldError(emailInput, emailError, 'Enter a valid email address.');
    ok = false;
  }

  if (!password) {
    setFieldError(passwordInput, passwordError, 'Enter your password.');
    ok = false;
  }

  if (!ok) {
    const firstInvalid = form?.querySelector('[aria-invalid="true"]');
    if (firstInvalid && typeof firstInvalid.focus === 'function') firstInvalid.focus();
  }
  return ok;
}

function friendlyError(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return ERROR_MESSAGES[code] || 'We could not sign you in right now. Please try again.';
}

/** Owner access requires the server-signed Firebase custom claim `owner === true`. */
function isOwnerTokenResult(result) {
  return Boolean(result && result.claims && result.claims.owner === true);
}

async function isOwnerUser(user) {
  try {
    const result = await user.getIdTokenResult(true);
    return isOwnerTokenResult(result);
  } catch (_) {
    return false;
  }
}

function init() {
  if (typeof firebase === 'undefined') {
    setAlert('Sign-in is unavailable right now because the authentication service failed to load. Check your connection and reload the page.');
    if (submitBtn) submitBtn.disabled = true;
    return;
  }

  const params = new URLSearchParams(window.location.search);
  if (params.get('error') === 'not-owner' || params.get('denied') === '1') {
    setAlert(NOT_OWNER_MESSAGE);
  }

  firebase.initializeApp(firebaseConfig);
  const auth = firebase.auth();

  // Only owners are sent to the dashboard. Signed-in non-owner accounts are
  // signed out so they cannot keep a session against the owner-only rules.
  auth.onAuthStateChanged(async (user) => {
    if (!user || submitting) return;
    const owner = await isOwnerUser(user);
    if (submitting) return;
    if (owner) {
      window.location.replace(DASHBOARD_URL);
      return;
    }
    try { await auth.signOut(); } catch (_) { /* ignore */ }
    setAlert(NOT_OWNER_MESSAGE);
  });

  if (toggleBtn && passwordInput) {
    toggleBtn.addEventListener('click', () => {
      const show = passwordInput.type === 'password';
      passwordInput.type = show ? 'text' : 'password';
      toggleBtn.textContent = show ? 'Hide' : 'Show';
      toggleBtn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      toggleBtn.setAttribute('aria-pressed', String(show));
      passwordInput.focus({ preventScroll: true });
    });
  }

  [emailInput, passwordInput].forEach((input) => {
    if (!input) return;
    input.addEventListener('input', () => {
      input.closest('.auth-field')?.classList.remove('has-error');
      input.removeAttribute('aria-invalid');
      const errorEl = input === emailInput ? emailError : passwordError;
      if (errorEl) errorEl.textContent = '';
      if (alertBox && !alertBox.hidden) setAlert('');
    });
  });

  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) return;
    if (!validate()) return;

    const email = String(emailInput.value || '').trim();
    const password = String(passwordInput.value || '');

    setAlert('');
    setSubmitting(true);
    let signedInUser = null;

    try {
      const credential = await auth.signInWithEmailAndPassword(email, password);
      signedInUser = credential && credential.user ? credential.user : auth.currentUser;
      const tokenResult = signedInUser ? await signedInUser.getIdTokenResult(true) : null;
      if (!isOwnerTokenResult(tokenResult)) {
        try { await auth.signOut(); } catch (_) { /* ignore */ }
        setAlert(NOT_OWNER_MESSAGE);
        setSubmitting(false);
        passwordInput?.focus({ preventScroll: true });
        return;
      }
      window.location.replace(DASHBOARD_URL);
    } catch (error) {
      if (signedInUser) {
        try { await auth.signOut(); } catch (_) { /* ignore */ }
      }
      setAlert(friendlyError(error));
      setSubmitting(false);
      passwordInput?.focus({ preventScroll: true });
    }
  });
}

init();
