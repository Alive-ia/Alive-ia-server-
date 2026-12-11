const crypto = require('crypto');

const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 8;
const attempts = new Map();

function config() {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY || '';
  const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const pepper = process.env.BOPE_AUTH_PEPPER || '';
  if (!url || !publishableKey || !secretKey || pepper.length < 32) {
    throw new Error('Authentification BOPE indisponible : configuration serveur incomplète.');
  }
  return { url, publishableKey, secretKey, pepper };
}

function normalizePhone(value) {
  let phone = String(value || '').trim().replace(/[\s().-]/g, '');
  if (/^0\d{9}$/.test(phone)) phone = '+243' + phone.slice(1);
  else if (/^243\d{9}$/.test(phone)) phone = '+' + phone;
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
    throw new Error('Numéro invalide. Utilise le format international, par exemple +243XXXXXXXXX.');
  }
  return phone;
}

function normalizeUsername(value, allowLegacy = false) {
  const username = String(value || '').normalize('NFC').trim().replace(/\\s+/g, ' ').toLowerCase();
  const isRealName = /^\\p{L}+(?: \\p{L}+)?$/u.test(username) && username.length >= 2 && username.length <= 50;
  const isLegacyUsername = allowLegacy && /^[a-z0-9_]{3,24}$/.test(username);
  if (!isRealName && !isLegacyUsername) {
    throw new Error("Nom d'utilisateur invalide : indique uniquement ton nom, ou ton nom et ton postnom séparés par un espace (2 à 50 lettres).");
  }
  return username;
}

function digest(pepper, value) {
  return crypto.createHmac('sha256', pepper).update(value).digest('hex');
}

function rateLimit(req, res, key) {
  const now = Date.now();
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 100);
  const bucketKey = ip + ':' + key;
  const current = attempts.get(bucketKey);
  if (!current || now - current.startedAt >= WINDOW_MS) {
    attempts.set(bucketKey, { startedAt: now, count: 1 });
    return true;
  }
  if (current.count >= MAX_ATTEMPTS) {
    res.status(429).json({ ok: false, message: 'Trop de tentatives. Réessaie dans quelques minutes.' });
    return false;
  }
  current.count += 1;
  return true;
}

async function request(url, key, route, options = {}) {
  const response = await fetch(url + route, {
    ...options,
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = null; }
  if (!response.ok) {
    const message = data && (data.msg || data.message || data.error_description || data.error);
    const error = new Error(message || 'Service d’authentification indisponible.');
    error.status = response.status;
    throw error;
  }
  return data;
}

async function signIn(cfg, email, password) {
  return request(cfg.url, cfg.publishableKey, '/auth/v1/token?grant_type=password', {
    method: 'POST',
    body: JSON.stringify({ email, password })
  });
}

function registerBopeSocialAuthRoutes(app) {
  app.post('/api/bope-social/register', async (req, res) => {
    let createdUserId = null;
    try {
      const cfg = config();
      const fullName = String(req.body?.fullName || '').trim();
      const password = String(req.body?.password || '');
      const phone = normalizePhone(req.body?.phone);
      const username = normalizeUsername(req.body?.username);
      if (fullName.length < 2 || fullName.length > 70) {
        return res.status(400).json({ ok: false, message: 'Entre ton nom complet (2 à 70 caractères).' });
      }
      if (password.length < 8 || password.length > 128) {
        return res.status(400).json({ ok: false, message: 'Le mot de passe doit contenir au moins 8 caractères.' });
      }
      const phoneHash = digest(cfg.pepper, 'phone:' + phone);
      const usernameHash = digest(cfg.pepper, 'username:' + username);
      if (!rateLimit(req, res, phoneHash)) return;

      const emailAlias = 'bs-' + digest(cfg.pepper, 'account:' + phone + ':' + username) + '@bope.invalid';
      const created = await request(cfg.url, cfg.secretKey, '/auth/v1/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          email: emailAlias,
          password,
          email_confirm: true,
          user_metadata: { display_name: fullName, username, account_type: 'personal', bope_phone_account: true },
          app_metadata: { bope_auth_method: 'phone_username' }
        })
      });
      const user = created && (created.user || created);
      if (!user?.id) throw new Error('Supabase n’a pas confirmé la création du compte.');
      createdUserId = user.id;

      await request(cfg.url, cfg.secretKey, '/rest/v1/rpc/bope_social_reserve_phone_account', {
        method: 'POST',
        body: JSON.stringify({
          p_phone_hash: phoneHash,
          p_username_hash: usernameHash,
          p_auth_user_id: user.id,
          p_auth_email: emailAlias
        })
      });

      let session;
      try {
        session = await signIn(cfg, emailAlias, password);
      } catch (_) {
        return res.status(201).json({
          ok: true,
          created: true,
          session: null,
          message: 'Compte créé. Connecte-toi avec ton numéro, ton nom d’utilisateur et ton mot de passe.'
        });
      }
      return res.status(201).json({ ok: true, created: true, session });
    } catch (error) {
      if (createdUserId) {
        try {
          const cfg = config();
          await request(cfg.url, cfg.secretKey, '/auth/v1/admin/users/' + encodeURIComponent(createdUserId), { method: 'DELETE' });
        } catch (cleanupError) {
          console.error('BOPE SOCIAL auth cleanup:', cleanupError.message);
        }
      }
      const status = error.status === 429 ? 429 : (error.status === 409 ? 409 : 400);
      const message = /duplicate|already|unique|slot|account limit/i.test(error.message)
        ? "Ce nom d'utilisateur est déjà utilisé ou le numéro a atteint la limite de trois comptes."
        : (error.status >= 500 ? 'Impossible de créer le compte pour le moment. Réessaie plus tard.' : error.message);
      console.error('BOPE SOCIAL register:', error.message);
      return res.status(status).json({ ok: false, message });
    }
  });

  app.post('/api/bope-social/login', async (req, res) => {
    try {
      const cfg = config();
      const phone = normalizePhone(req.body?.phone);
      const username = normalizeUsername(req.body?.username, true);
      const password = String(req.body?.password || '');
      if (password.length < 1 || password.length > 128) {
        return res.status(400).json({ ok: false, message: 'Identifiants incorrects.' });
      }
      const phoneHash = digest(cfg.pepper, 'phone:' + phone);
      const usernameHash = digest(cfg.pepper, 'username:' + username);
      if (!rateLimit(req, res, phoneHash)) return;

      const found = await request(cfg.url, cfg.secretKey, '/rest/v1/rpc/bope_social_find_phone_account', {
        method: 'POST',
        body: JSON.stringify({ p_phone_hash: phoneHash, p_username_hash: usernameHash })
      });
      const emailAlias = Array.isArray(found) ? found[0]?.auth_email : found?.auth_email;
      if (!emailAlias) return res.status(401).json({ ok: false, message: 'Identifiants incorrects.' });

      const session = await signIn(cfg, emailAlias, password);
      return res.json({ ok: true, session });
    } catch (error) {
      const status = error.status === 429 ? 429 : (error.status === 400 || error.status === 401 ? 401 : 503);
      console.error('BOPE SOCIAL login:', error.message);
      return res.status(status).json({
        ok: false,
        message: status === 401 ? 'Identifiants incorrects.' : 'Connexion temporairement indisponible. Réessaie.'
      });
    }
  });
}

module.exports = { registerBopeSocialAuthRoutes };
