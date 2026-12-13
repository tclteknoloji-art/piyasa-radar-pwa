// Piyasa Radar — hesap & bulut senkronu (Supabase Auth + Postgres REST, bağımlılıksız)
const SESSION_KEY = 'pr_cloud_session_v1';
const SYNC_META_KEY = 'pr_cloud_sync_meta_v1';

let config = null;
let session = null;
try {
  session = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
} catch {
  session = null;
}

export function setCloudConfig(cfg) {
  config = cfg && cfg.supabaseUrl && cfg.supabaseAnonKey ? cfg : null;
}
export const isCloudConfigured = () => Boolean(config);
export const getCloudUser = () => (session?.user ? { id: session.user.id, email: session.user.email } : null);

function saveSession(s) {
  session = s;
  try {
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
}

export function getSyncMeta() {
  try {
    return JSON.parse(localStorage.getItem(SYNC_META_KEY) || '{}') || {};
  } catch {
    return {};
  }
}
export function setSyncMeta(meta) {
  try {
    localStorage.setItem(SYNC_META_KEY, JSON.stringify(meta));
  } catch {
    /* ignore */
  }
}

function normalizeSession(json) {
  if (!json?.access_token) return null;
  return {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_at: json.expires_at || Math.floor(Date.now() / 1000) + (json.expires_in || 3600),
    user: json.user ? { id: json.user.id, email: json.user.email } : session?.user || null
  };
}

async function authFetch(path, body) {
  const res = await fetch(`${config.supabaseUrl}/auth/v1/${path}`, {
    method: 'POST',
    headers: { apikey: config.supabaseAnonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json.msg || json.error_description || json.message || json.error || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return json;
}

export function translateAuthError(msg) {
  const m = String(msg || '').toLowerCase();
  if (m.includes('invalid login')) return 'E-posta veya şifre hatalı.';
  if (m.includes('already registered') || m.includes('already been registered')) return 'Bu e-posta zaten kayıtlı, giriş yapmayı dene.';
  if (m.includes('password') && m.includes('6')) return 'Şifre en az 6 karakter olmalı.';
  if (m.includes('email not confirmed')) return 'E-postanı doğrulaman gerekiyor. Gelen kutundaki bağlantıya tıkla.';
  if (m.includes('rate limit')) return 'Çok fazla deneme yapıldı, biraz bekleyip tekrar dene.';
  if (m.includes('valid email') || m.includes('invalid email')) return 'Geçerli bir e-posta adresi yaz.';
  return msg || 'İşlem başarısız.';
}

export async function signUp(email, password) {
  const json = await authFetch('signup', { email, password });
  const s = normalizeSession(json);
  if (s) {
    saveSession(s);
    return { session: s, needsConfirm: false };
  }
  return { session: null, needsConfirm: true };
}

export async function signIn(email, password) {
  const json = await authFetch('token?grant_type=password', { email, password });
  const s = normalizeSession(json);
  if (!s) throw new Error('Giriş başarısız.');
  saveSession(s);
  return s;
}

export function signOut() {
  saveSession(null);
  setSyncMeta({});
}

async function ensureFreshToken() {
  if (!session) throw new Error('Giriş yapılmamış.');
  const now = Math.floor(Date.now() / 1000);
  if (session.expires_at - now > 60) return session.access_token;
  try {
    const json = await authFetch('token?grant_type=refresh_token', { refresh_token: session.refresh_token });
    const s = normalizeSession(json);
    if (!s) throw new Error('Oturum yenilenemedi.');
    saveSession({ ...s, user: s.user || session.user });
    return session.access_token;
  } catch (err) {
    if (err.status === 400 || err.status === 401) saveSession(null);
    throw err;
  }
}

async function restFetch(pathAndQuery, init = {}) {
  const token = await ensureFreshToken();
  return fetch(`${config.supabaseUrl}/rest/v1/${pathAndQuery}`, {
    ...init,
    headers: {
      apikey: config.supabaseAnonKey,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers || {})
    }
  });
}

/** Returns { data, updatedAt } or null when the user has no cloud document yet. */
export async function pullCloudDoc() {
  const uid = session?.user?.id;
  if (!uid) throw new Error('Giriş yapılmamış.');
  const res = await restFetch(`portfolios?select=data,updated_at&user_id=eq.${encodeURIComponent(uid)}`);
  if (!res.ok) throw new Error(`Bulut okuma hatası (HTTP ${res.status}). Tablo kurulumu tamam mı?`);
  const rows = await res.json();
  if (!rows.length) return null;
  return { data: rows[0].data || {}, updatedAt: rows[0].updated_at };
}

/** Upserts the document; returns the server updated_at ISO string. */
export async function pushCloudDoc(data) {
  const uid = session?.user?.id;
  if (!uid) throw new Error('Giriş yapılmamış.');
  const updatedAt = new Date().toISOString();
  const res = await restFetch('portfolios?on_conflict=user_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ user_id: uid, data, updated_at: updatedAt })
  });
  if (!res.ok) throw new Error(`Bulut yazma hatası (HTTP ${res.status}).`);
  return updatedAt;
}

/** Union merge by transaction id (used only on first link when both sides have data). */
export function mergeDocs(local, cloud) {
  const byId = new Map();
  for (const tx of [...(cloud.portfolio || []), ...(local.portfolio || [])]) {
    if (tx?.id && !byId.has(tx.id)) byId.set(tx.id, tx);
  }
  const customByCode = new Map();
  for (const c of [...(cloud.customAssets || []), ...(local.customAssets || [])]) {
    if (c?.code && !customByCode.has(c.code)) customByCode.set(c.code, c);
  }
  return {
    portfolio: [...byId.values()],
    customAssets: [...customByCode.values()],
    goal: cloud.goal ?? local.goal ?? null
  };
}
