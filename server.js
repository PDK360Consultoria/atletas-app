const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const url = require('node:url');
const crypto = require('node:crypto');

const db = require('./db');
const { hashPassword, verifyPassword, createSession, getUserFromToken, destroySession, parseCookies } = require('./lib/auth');
const { readBody, parseUrlEncoded, parseMultipart, serializeCookie } = require('./lib/http');
const { parseClock, secToPace } = require('./lib/format');
const { parseActivityFile } = require('./lib/gpx');
const { analyzeActivity } = require('./lib/anthropic');
const aicontext = require('./lib/aicontext');
const strava = require('./lib/strava');
const { runStravaCleanup } = require('./lib/strava_cleanup'); // TEMPORARY
const { computeEvolution, computeMedals, detectPersonalRecord, computeWeeklyStreak } = require('./lib/stats');
const plansLib = require('./lib/plans');
const { buildContext, buildActivityFocusContext, buildVoiceInstructions, streamChatWithAssistant, computeHumanDelayMs } = require('./lib/assistant');
const { resolveCard, detectImageRequest } = require('./lib/storycard');
const STORY_TOOLS = [{
  type: 'function',
  name: 'gerar_imagem_treino',
  description: 'Gera uma imagem (card de Stories) de um treino do atleta e mostra na tela dele. Use quando ele pedir imagem, card, stories, print ou post de um treino: o treino que ele já fez (hoje, o último), o treino que ele vai fazer (preparação, treino de amanhã, plano) ou a preparação para a prova.',
  parameters: {
    type: 'object',
    properties: {
      pedido: { type: 'string', description: 'O que o atleta quer na imagem, nas palavras dele. Ex: "o treino que fiz hoje", "o treino de amanhã, 8 tiros de 400", "preparação para a prova".' },
    },
    required: ['pedido'],
  },
}];
const { mintRealtimeSession, synthesizeSpeech, transcribeAudio } = require('./lib/openai');
const { weekSummary, recentStories, mentionMapFor } = require('./lib/feedextras');
const { getNews } = require('./lib/news');
const { readArticle } = require('./lib/reader');
const { fetchNearbyRaces } = require('./lib/races');
const { buildMonthCalendar } = require('./lib/calendar');
const { ensurePublicSlug, buildShareDraft, buildPRShareDraft, REACTION_KEYS, notify, safePath, memberNumber, buildDiagnosis } = require('./lib/social');
const views = require('./views');
const mod = require('./lib/moderation');
const modViews = require('./views_moderation');
const billing = require('./lib/billing');
const premiumViews = require('./views_premium');
const { coachPage } = require('./views_coach');
const { professorPage } = require('./views_professor');
const { parseCourse } = require('./lib/course');
const { phaseInstructions, courseTextFor } = require('./lib/runcoach');
const { zoneBounds } = require('./lib/zones');
const { runPage } = require('./views_run');

const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');

// ---- anexos de imagem no chat do coach ----
// O navegador reduz tudo para JPEG; aqui so aceitamos JPEG de verdade (assinatura
// FF D8 FF), no maximo 4 por mensagem e 4,5MB cada, salvos com nome aleatorio.
function saveChatImages(images) {
  const out = [];
  for (const img of (Array.isArray(images) ? images : []).slice(0, 4)) {
    if (!img || typeof img.data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(img.data)) continue;
    const buf = Buffer.from(img.data, 'base64');
    if (buf.length < 100 || buf.length > 4.5 * 1024 * 1024) continue;
    if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) continue;
    const name = `chat-${crypto.randomBytes(10).toString('hex')}.jpg`;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    out.push({ name, b64: img.data });
  }
  return out;
}
function chatFilesOf(rows) {
  const files = [];
  for (const r of rows || []) {
    try { (JSON.parse(r.attachments_json || '[]') || []).forEach((f) => { if (/^chat-[a-f0-9]+\.jpg$/.test(f)) files.push(f); }); } catch (e) { /* ignore */ }
  }
  return files;
}
function removeUploadFiles(files) {
  for (const f of files) { try { fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch (e) { /* ignore */ } }
}
function chatHistoryRows(rows) {
  return rows.map((m) => {
    let attachments = [];
    try { attachments = (JSON.parse(m.attachments_json || '[]') || []).map((f) => `/uploads/${f}`); } catch (e) { attachments = []; }
    const out = { role: m.role, content: m.content, created_at: m.created_at };
    if (m.channel) out.channel = m.channel;
    if (attachments.length) out.attachments = attachments;
    return out;
  });
}

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

function html(res, status, body) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
}
function redirect(res, location, cookie) {
  const headers = { location };
  if (cookie) headers['set-cookie'] = cookie;
  res.writeHead(302, headers);
  res.end();
}
function notFound(res) {
  html(res, 404, '<h1>404</h1><p>Página não encontrada. <a href="/">Voltar</a></p>');
}
function baseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

// AI features (Professor, Coach chat, análise automática de treino) used to
// require every single user to bring their own Anthropic API key — a real
// barrier for non-technical athletes. Felipe now covers usage on his own
// Anthropic account by default (ANTHROPIC_SHARED_API_KEY, set in Render's
// environment settings), while a user can still paste their own key in
// Configurações to use their own account/billing instead — that choice
// always wins when present.
const SHARED_ANTHROPIC_KEY = (process.env.ANTHROPIC_SHARED_API_KEY || '').trim();
try { db.exec('CREATE TABLE IF NOT EXISTS ai_consents (user_id INTEGER PRIMARY KEY, consented_at TEXT)'); } catch (e) { console.error('ai_consents table', e); }
function hasAiConsent(user) {
  if (!user) return false;
  try { return !!db.prepare('SELECT 1 FROM ai_consents WHERE user_id = ?').get(user.id); } catch (e) { return false; }
}
function aiConsentPage(nextUrl, already) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Uso de IA - Runiqx</title><style>' +
    'body{margin:0;background:#0b0b0f;color:#f2f2f5;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:16px;line-height:1.5;padding:max(20px,env(safe-area-inset-top)) 20px max(24px,env(safe-area-inset-bottom))}' +
    '.w{max-width:560px;margin:0 auto}h1{font-size:24px;margin:8px 0 12px}h2{font-size:17px;margin:20px 0 6px}p,li{color:#c9c9d1}ul{padding-left:20px}a{color:#ffb020}' +
    'button{font-size:16px;font-family:inherit;border-radius:12px;padding:14px 18px;border:0;width:100%;margin-top:10px;cursor:pointer}.ok{background:#ffb020;color:#111;font-weight:700}.no{background:#22222a;color:#f2f2f5}' +
    '</style></head><body><div class="w"><h1>Uso de IA de terceiros</h1>' +
    '<p>Os recursos de inteligência artificial do Runiqx (Professor, Coach por chat, análise de treino e voz) enviam dados para serviços de IA de terceiros. Leia e escolha se quer ativar.</p>' +
    '<h2>Quais dados são enviados</h2><ul><li>Seu nome e perfil de corrida (nível, metas e provas cadastradas).</li><li>Dados dos treinos usados na conversa ou na análise: distância, tempo, ritmo, frequência cardíaca, voltas e anotações.</li><li>As mensagens, imagens e o áudio da sua fala que você enviar ao Professor ou ao Coach.</li></ul>' +
    '<p>Não enviamos sua senha, seu e-mail nem dados de pagamento.</p>' +
    '<h2>Para quem são enviados</h2><ul><li><b>Anthropic PBC</b> (Claude), nos EUA: chat do Coach e do Professor e análise de treino.</li><li><b>OpenAI</b>, nos EUA: voz do Professor (transcrição e fala).</li></ul>' +
    '<p>Eles usam os dados apenas para gerar a resposta pedida, com proteção equivalente à descrita na nossa <a href="/privacidade">Política de Privacidade</a>. Nada é enviado antes do seu aceite, e você pode revogar quando quiser em Config.</p>' +
    (already
      ? '<form method="post" action="/ai-consent"><input type="hidden" name="action" value="revoke"><button class="no" type="submit">Revogar meu consentimento</button></form><form method="get" action="' + esc(nextUrl) + '"><button class="ok" type="submit">Voltar</button></form>'
      : '<form method="post" action="/ai-consent"><input type="hidden" name="next" value="' + esc(nextUrl) + '"><input type="hidden" name="action" value="accept"><button class="ok" type="submit">Concordo e quero usar a IA</button></form><form method="get" action="/"><button class="no" type="submit">Agora não</button></form>') +
    '</div></body></html>';
}
function apiKeyFor(user) {
  if (!hasAiConsent(user)) return '';
  return (user && user.anthropic_api_key) || SHARED_ANTHROPIC_KEY || '';
}

// Same bring-your-own-key pattern as the Anthropic key above, but for the
// Professor's live voice (OpenAI Realtime API) — a different provider, so a
// separate key. No SHARED_OPENAI_API_KEY is set by default (voice-to-voice
// audio is billed quite a bit higher per minute than a text reply, so this
// is left as an opt-in cost Felipe can choose to cover later by setting the
// env var in Render, exactly like he did for ANTHROPIC_SHARED_API_KEY —
// until then, each athlete pastes their own OpenAI key in Configurações).
const SHARED_OPENAI_KEY = (process.env.OPENAI_SHARED_API_KEY || '').trim();
function openaiApiKeyFor(user) {
  if (!hasAiConsent(user)) return '';
  return (user && user.openai_api_key) || SHARED_OPENAI_KEY || '';
}

// The two fixed lines of the Professor's "bom dia" ritual, synthesized once
// (by whichever athlete's OpenAI key hits it first) and kept in memory.
const BOMDIA_LINES = {
  manha: { '1': 'Bom dia, meu atleta!', '2': 'Como você está hoje? Como foram os treinos?' },
  tarde: { '1': 'Boa tarde, meu atleta!', '2': 'Como você está hoje? Como foram os treinos?' },
  noite: { '1': 'Boa noite, meu atleta!', '2': 'Como foi o seu dia? Como foram os treinos?' },
};
const bomdiaVoiceCache = new Map(); // line -> Promise<Buffer>

// TEMPORARY: state for POST /internal/strava-cleanup (resets on restart/deploy).
let stravaCleanupDone = false;
let stravaCleanupRunning = false;

async function handle(req, res) {
  const parsed = url.parse(req.url, true);
  const pathname = decodeURIComponent(parsed.pathname);
  const method = req.method;

  // static
  if (method === 'GET' && pathname === '/style.css') {
    const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'));
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
    return res.end(css);
  }

  // Generic static asset serving for public/ (images used by marketing
  // pages, currently just the landing hero shot) — filename only, no
  // subdirectories, same traversal guard as the /uploads handler below.
  const assetMatch = method === 'GET' ? /^\/assets\/([a-zA-Z0-9._-]+)$/.exec(pathname) : null;
  if (assetMatch) {
    const PUBLIC_DIR = path.join(__dirname, 'public');
    const filePath = path.join(PUBLIC_DIR, assetMatch[1]);
    if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath)) return notFound(res);
    const ext = path.extname(filePath).toLowerCase();
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=604800' });
    return res.end(fs.readFileSync(filePath));
  }


  if (method === 'GET' && pathname === '/manifest.webmanifest') {
    res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=86400' });
    return res.end(JSON.stringify({
      name: 'Runiqx', short_name: 'Runiqx', description: 'Treino de corrida e feed entre atletas',
      start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
      background_color: '#0B0D10', theme_color: '#0B0D10', lang: 'pt-BR',
      icons: [
        { src: '/assets/runiqx-icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/assets/runiqx-icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/assets/runiqx-icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }));
  }

  const cookies = parseCookies(req);

  // Feed photos — auth-gated (the feed itself is only visible to signed-in
  // athletes). Filename is generated server-side, so this regex is just a
  // sanity check, not a real parsing surface.
  const uploadMatch = method === 'GET' ? /^\/uploads\/([a-zA-Z0-9._-]+)$/.exec(pathname) : null;
  if (uploadMatch) {
    if (!getUserFromToken(cookies.session)) return redirect(res, '/login');
    const filePath = path.join(UPLOAD_DIR, uploadMatch[1]);
    if (!filePath.startsWith(UPLOAD_DIR) || !fs.existsSync(filePath)) return notFound(res);
    const ext = path.extname(filePath).toLowerCase();
    const mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': mime, 'cache-control': 'private, max-age=86400' });
    return res.end(fs.readFileSync(filePath));
  }

  const user = getUserFromToken(cookies.session);

  // TEMPORARY ops route (remove after use): revokes all Strava connections.
  // Hidden (404) unless POST, not yet done, and x-cleanup-token matches.
  if (pathname === '/internal/strava-cleanup') {
    if (stravaCleanupDone || stravaCleanupRunning || method !== 'POST') return notFound(res);
    const expected = String(process.env.STRAVA_CLEANUP_TOKEN || '');
    const given = req.headers['x-cleanup-token'];
    if (!expected || typeof given !== 'string') return notFound(res);
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return notFound(res);
    stravaCleanupRunning = true;
    try {
      const out = await runStravaCleanup(db, strava);
      if (out.failed === 0) stravaCleanupDone = true;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(out));
    } catch (e) {
      console.error('strava-cleanup: fatal error');
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'cleanup_failed' }));
    } finally {
      stravaCleanupRunning = false;
    }
  }

  const isForm = method === 'POST' && (req.headers['content-type'] || '').includes('application/x-www-form-urlencoded');
  const isMultipart = method === 'POST' && (req.headers['content-type'] || '').includes('multipart/form-data');

  let fields = {}, files = {}, filesAll = [];
  if (isForm) {
    const buf = await readBody(req).catch(() => null);
    fields = buf ? parseUrlEncoded(buf) : {};
  } else if (isMultipart) {
    try {
      const buf = await readBody(req, 45 * 1024 * 1024);
      ({ fields, files, filesAll } = parseMultipart(buf, req.headers['content-type']));
    } catch (e) {
      return html(res, 413, 'Arquivo muito grande.');
    }
  }

  const requireAuth = () => { if (!user) { redirect(res, '/login'); return false; } return true; };
    if (pathname === '/ai-consent') {
      if (!requireAuth()) return;
      const nextRaw = new URL(req.url, 'http://x').searchParams.get('next') || String(fields.next || '');
      const nextUrl = (nextRaw.startsWith('/') && !nextRaw.startsWith('//')) ? nextRaw : '/';
      if (method === 'POST') {
        if (fields.action === 'revoke') {
          db.prepare('DELETE FROM ai_consents WHERE user_id = ?').run(user.id);
          return redirect(res, '/settings');
        }
        if (fields.action === 'accept') {
          db.prepare('INSERT OR REPLACE INTO ai_consents (user_id, consented_at) VALUES (?, ?)').run(user.id, new Date().toISOString());
          return redirect(res, nextUrl);
        }
        return redirect(res, '/');
      }
      if (method === 'GET') return html(res, 200, aiConsentPage(nextUrl, hasAiConsent(user)));
    }
    if (user && !hasAiConsent(user)) {
      const needsAi = (method === 'GET' && (pathname === '/professor' || pathname === '/corrida')) || (method === 'POST' && /^\/activities\/\d+\/analyze$/.test(pathname));
      if (needsAi) return redirect(res, '/ai-consent?next=' + encodeURIComponent(method === 'GET' ? pathname : pathname.replace(/\/analyze$/, '')));
    }
  // 404s (not a redirect) for a logged-in non-admin — the admin dashboard's
  // existence isn't something a regular athlete needs to know about.
  const requireAdmin = () => {
    if (!user) { redirect(res, '/login'); return false; }
    if (!user.is_admin) { notFound(res); return false; }
    return true;
  };

  try {
    // ---------- self-service account deletion ----------
    if (method === 'POST' && pathname === '/settings/delete-account') {
      if (!requireAuth()) return;
      if (user.is_admin) return redirect(res, '/settings?delete_error=admin');
      const ok = String(fields.confirm || '').trim().toUpperCase() === 'EXCLUIR'
        && verifyPassword(fields.password || '', user.password_salt, user.password_hash);
      if (!ok) return redirect(res, '/settings?delete_error=1');
      deleteUserCompletely(db, user.id);
      return redirect(res, '/login', serializeCookie('session', '', { expire: true }));
    }

    // ---------- assinatura Premium (Apple / Google) ----------
    const jsonOut = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify(obj)); };
    if (method === 'GET' && pathname === '/premium') {
      if (!requireAuth()) return;
      return html(res, 200, premiumViews.premiumPage(user, billing.statusFor(user)));
    }
    if (method === 'GET' && pathname === '/api/billing/status') {
      if (!user) return jsonOut(401, { error: 'auth' });
      return jsonOut(200, billing.statusFor(user));
    }
    if (method === 'POST' && (pathname === '/api/billing/ios/verify' || pathname === '/api/billing/android/verify')) {
      if (!user) return jsonOut(401, { error: 'auth' });
      let body = {};
      try { body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8') || '{}'); } catch (e) { body = {}; }
      try {
        if (pathname === '/api/billing/ios/verify') {
          const list = Array.isArray(body.signedTransactions) ? body.signedTransactions : [body.signedTransaction];
          let last = null;
          for (const jws of list.filter(Boolean).slice(0, 10)) last = await billing.verifyAppleTransaction(user.id, jws);
          if (!last) return jsonOut(400, { error: 'empty' });
        } else {
          if (!billing.googleConfigured()) return jsonOut(501, { error: 'google_not_configured' });
          if (!body.purchaseToken) return jsonOut(400, { error: 'empty' });
          await billing.verifyGooglePurchase(user.id, String(body.purchaseToken));
        }
        return jsonOut(200, billing.statusFor(user));
      } catch (e) {
        console.error('billing verify error', e.message);
        return jsonOut(422, { error: 'verify_failed', message: e.message });
      }
    }

    // ---------- push tokens (mobile app) ----------
    if (method === 'POST' && (pathname === '/api/push/register' || pathname === '/api/push/unregister')) {
      if (!user) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"auth"}'); }
      const b = fields;
      const token = String(fields.token || '').slice(0, 4096);
      if (!token) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":"token"}'); }
      if (pathname === '/api/push/register') {
        const platform = ['ios', 'android'].includes(b.platform) ? b.platform : null;
        db.prepare('DELETE FROM push_tokens WHERE token = ?').run(token);
        db.prepare('INSERT INTO push_tokens (user_id, token, platform) VALUES (?,?,?)').run(user.id, token, platform);
      } else {
        db.prepare('DELETE FROM push_tokens WHERE token = ? AND user_id = ?').run(token, user.id);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"ok":true}');
    }

    // ---------- legal ----------
    if (method === 'GET' && pathname === '/privacidade') return html(res, 200, views.privacyPage(user));
    if (method === 'GET' && pathname === '/excluir-conta') return html(res, 200, views.deleteAccountPage(user));
    if (method === 'GET' && pathname === '/termos') return html(res, 200, modViews.termsPage(user));

    // ---------- moderação: denunciar e bloquear ----------
    if (method === 'GET' && pathname === '/denunciar') {
      if (!requireAuth()) return;
      const target = mod.resolveTarget(db, parsed.query.type, parsed.query.id);
      if (!target) return notFound(res);
      return html(res, 200, modViews.reportPage(user, target, { returnTo: safePath(parsed.query.return_to, ['/feed', '/u/', '/discover'], '/feed') }));
    }
    if (method === 'POST' && pathname === '/denunciar') {
      if (!requireAuth()) return;
      const target = mod.resolveTarget(db, fields.type, fields.id);
      if (!target) return notFound(res);
      mod.createReport(db, user.id, target, fields.reason, fields.details);
      let blocked = false;
      if (fields.block === '1' && target.userId && target.userId !== user.id) blocked = mod.blockUser(db, user.id, target.userId);
      return html(res, 200, modViews.reportDonePage(user, { blocked, returnTo: safePath(fields.return_to, ['/feed', '/u/', '/discover'], '/feed') }));
    }
    const blockM = method === 'POST' ? /^\/u\/([a-zA-Z0-9-]+)\/(block|unblock)$/.exec(pathname) : null;
    if (blockM) {
      if (!requireAuth()) return;
      const target = db.prepare('SELECT id FROM users WHERE public_slug = ?').get(blockM[1]);
      if (!target) return notFound(res);
      if (blockM[2] === 'block') mod.blockUser(db, user.id, target.id); else mod.unblockUser(db, user.id, target.id);
      return redirect(res, safePath(fields.return_to, ['/discover', '/bloqueados', '/feed'], '/discover'));
    }
    if (method === 'GET' && pathname === '/bloqueados') {
      if (!requireAuth()) return;
      const rows = db.prepare(`SELECT u.id, u.name, u.city, u.public_slug FROM user_blocks b JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = ? ORDER BY b.id DESC`).all(user.id);
      rows.forEach((u) => { if (!u.public_slug) { const full = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id); ensurePublicSlug(db, full); u.public_slug = db.prepare('SELECT public_slug FROM users WHERE id = ?').get(u.id).public_slug; } });
      return html(res, 200, modViews.blockedPage(user, rows));
    }
    // ---------- auth ----------
    if (method === 'GET' && pathname === '/login') return html(res, 200, views.loginPage(parsed.query.error));
    if (method === 'POST' && pathname === '/login') {
      const u = db.prepare('SELECT * FROM users WHERE email = ?').get((fields.email || '').toLowerCase().trim());
      if (!u || !verifyPassword(fields.password || '', u.password_salt, u.password_hash)) {
        return html(res, 200, views.loginPage('E-mail ou senha incorretos.'));
      }
      const token = createSession(u.id);
      return redirect(res, '/', serializeCookie('session', token, { maxAge: 30 * 24 * 3600 }));
    }

    if (method === 'GET' && pathname === '/signup') return html(res, 200, views.signupPage(parsed.query.error));
    if (method === 'POST' && pathname === '/signup') {
      const email = (fields.email || '').toLowerCase().trim();
      if (!fields.name || !email || !fields.password || fields.password.length < 6) {
        return html(res, 200, views.signupPage('Preencha todos os campos (senha com 6+ caracteres).', fields));
      }
      const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (exists) return html(res, 200, views.signupPage('Já existe uma conta com este e-mail.', fields));
      const { hash, salt } = hashPassword(fields.password);
      const EXPERIENCE_VALUES = ['iniciante', 'intermediario', 'avancado'];
      const experienceLevel = EXPERIENCE_VALUES.includes(fields.experience_level) ? fields.experience_level : null;
      const weeklyKm = fields.weekly_km ? parseFloat(String(fields.weekly_km).replace(',', '.')) : null;
      const goalTimeSec = fields.goal_time ? parseClock(fields.goal_time) : null;
      const info = db.prepare(`INSERT INTO users
          (name, email, password_hash, password_salt, experience_level, weekly_km, goal_race_name, goal_time_sec, injury_notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(fields.name.trim(), email, hash, salt, experienceLevel, Number.isFinite(weeklyKm) ? weeklyKm : null,
          (fields.goal_race_name || '').trim() || null, goalTimeSec, (fields.injury_notes || '').trim() || null);
      db.prepare('UPDATE users SET member_number = (SELECT COALESCE(MAX(member_number), 0) + 1 FROM users WHERE id != ?) WHERE id = ?').run(info.lastInsertRowid, info.lastInsertRowid);
      const newUser = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
      ensurePublicSlug(db, newUser);
      const token = createSession(newUser.id);
      return redirect(res, '/welcome', serializeCookie('session', token, { maxAge: 30 * 24 * 3600 }));
    }

    if (method === 'GET' && pathname === '/logout') {
      destroySession(cookies.session);
      return redirect(res, '/login', serializeCookie('session', '', { expire: true }));
    }

    // One-time (but revisitable) welcome screen right after signup: shows the
    // athlete's member number and a short personalized read built from the
    // pre-diagnosis fields they just filled in (see buildDiagnosis).
    if (method === 'GET' && pathname === '/welcome') {
      if (!requireAuth()) return;
      return html(res, 200, views.welcomePage(user, {
        stravaConfigured: strava.isConfigured(),
        stravaConnected: parsed.query.strava_connected,
        stravaError: parsed.query.strava_error,
      }));
    }

    // ---------- discover (find other athletes, Strava-style) ----------
    if (method === 'GET' && pathname === '/discover') {
      if (!requireAuth()) return;
      const q = (parsed.query.q || '').trim();
      let rows;
      if (q) {
        rows = db.prepare(`SELECT * FROM users WHERE id != ? AND (name LIKE ? OR city LIKE ?) AND ${mod.notHiddenSql('id')} ORDER BY name ASC LIMIT 40`)
          .all(user.id, `%${q}%`, `%${q}%`, user.id, user.id);
      } else {
        rows = db.prepare(`SELECT * FROM users WHERE id != ? AND ${mod.notHiddenSql('id')} ORDER BY created_at DESC LIMIT 40`).all(user.id, user.id, user.id);
      }
      const followingIds = new Set(db.prepare('SELECT followee_id FROM follows WHERE follower_id = ?').all(user.id).map((r) => r.followee_id));
      const athletes = rows.map((u) => {
        ensurePublicSlug(db, u);
        const activities = db.prepare('SELECT * FROM activities WHERE user_id = ?').all(u.id);
        const evolution = computeEvolution(activities);
        const followerCount = db.prepare('SELECT COUNT(*) as c FROM follows WHERE followee_id = ?').get(u.id).c;
        return { user: u, evolution, followerCount, isFollowing: followingIds.has(u.id) };
      });
      return html(res, 200, views.discoverPage(user, athletes, q));
    }

    // ---------- faixa fixa do topo (resumo do atleta) ----------
  if (method === 'GET' && pathname === '/api/strip') {
    if (!user) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"auth"}'); }
    try {
      const sRaces = db.prepare('SELECT * FROM races WHERE user_id = ? ORDER BY race_date ASC').all(user.id);
      const sToday = new Date();
      const sNext = sRaces.find((r) => r.race_date && new Date(r.race_date) >= sToday) || sRaces[0] || null;
      const sDays = sNext && sNext.race_date ? Math.max(0, Math.ceil((new Date(sNext.race_date) - sToday) / 86400000)) : null;
      const sActs = db.prepare('SELECT * FROM activities WHERE user_id = ?').all(user.id);
      const sEvo = computeEvolution(sActs);
      const sWeek = sEvo && sEvo.weeks && sEvo.weeks.length ? sEvo.weeks[sEvo.weeks.length - 1].km : 0;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ name: String(user.name || '').split(' ')[0], days: sDays, goalSec: user.goal_time_sec || null, weekKm: Math.round((sWeek || 0) * 10) / 10, race: sNext ? sNext.name : (user.goal_race_name || null) }));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end('{"error":"strip"}');
    }
  }

  // ---------- dashboard ----------
    if (method === 'GET' && pathname === '/') {
      if (!user) return html(res, 200, views.landingPage());
      if (user.strava_refresh_token) {
        const staleFor = user.strava_last_synced_at ? (Math.floor(Date.now() / 1000) - user.strava_last_synced_at) : Infinity;
        if (staleFor > 900) {
          await strava.syncUserActivities(db, user).catch((e) => console.error('[strava auto-sync]', e));
        }
      }
      const races = db.prepare('SELECT * FROM races WHERE user_id = ? ORDER BY race_date ASC').all(user.id);
      const today = new Date();
      const nextRace = races.find((r) => r.race_date && new Date(r.race_date) >= today) || races[0] || null;
      const daysToRace = nextRace && nextRace.race_date
        ? Math.max(0, Math.ceil((new Date(nextRace.race_date) - today) / 86400000))
        : null;
      const recentActivities = db.prepare('SELECT * FROM activities WHERE user_id = ? ORDER BY COALESCE(started_at, created_at) DESC LIMIT 8').all(user.id);
      const allActivities = db.prepare('SELECT * FROM activities WHERE user_id = ?').all(user.id);
      const evolution = computeEvolution(allActivities);
      const weekKm = evolution.weeks[evolution.weeks.length - 1].km;
      const medals = computeMedals(allActivities);
      const weeklyStreak = computeWeeklyStreak(allActivities);

      let calYear = today.getFullYear(), calMonth = today.getMonth() + 1;
      if (parsed.query.month && /^\d{4}-\d{2}$/.test(parsed.query.month)) {
        const [y, mo] = parsed.query.month.split('-').map((n) => parseInt(n, 10));
        if (y >= 2000 && mo >= 1 && mo <= 12) { calYear = y; calMonth = mo; }
      }
      const calendar = buildMonthCalendar(calYear, calMonth, allActivities, races);

      return html(res, 200, views.dashboardPage({ user, nextRace, daysToRace, recentActivities, weekKm, evolution, medals, calendar, weeklyStreak }));
    }

    // ---------- races ----------
    if (method === 'GET' && pathname === '/races') {
      if (!requireAuth()) return;
      const races = db.prepare(`SELECT r.*, c.gain_m AS course_gain, CASE WHEN c.race_id IS NULL THEN 0 ELSE 1 END AS has_course
        FROM races r LEFT JOIN race_courses c ON c.race_id = r.id WHERE r.user_id = ? ORDER BY r.race_date ASC`).all(user.id);
      const region = ['auto', 'litoral', 'pr', 'custom'].includes(parsed.query.region) ? parsed.query.region : 'auto';
      const customQuery = (parsed.query.q || '').trim();
      const nearbyRaces = await fetchNearbyRaces({ city: user.city, days: 60, region, customQuery });
      return html(res, 200, views.racesPage(user, races, nearbyRaces, parsed.query.added, region, customQuery));
    }
    if (method === 'POST' && pathname === '/races') {
      if (!requireAuth()) return;
      const goalSec = parseClock(fields.goal_time);
      db.prepare('INSERT INTO races (user_id, name, race_date, distance_km, city, goal_time_sec) VALUES (?,?,?,?,?,?)')
        .run(user.id, fields.name, fields.race_date || null, fields.distance_km ? parseFloat(fields.distance_km) : null, fields.city || null, goalSec);
      return redirect(res, '/races');
    }
    if (method === 'POST' && pathname === '/races/quickadd') {
      if (!requireAuth()) return;
      if (fields.name && fields.race_date) {
        const exists = db.prepare('SELECT id FROM races WHERE user_id = ? AND name = ? AND race_date = ?').get(user.id, fields.name, fields.race_date);
        if (!exists) {
          db.prepare('INSERT INTO races (user_id, name, race_date, distance_km, city) VALUES (?,?,?,?,?)')
            .run(user.id, fields.name, fields.race_date, fields.distance_km ? parseFloat(fields.distance_km) : null, fields.city || null);
        }
      }
      return redirect(res, '/races?added=1');
    }
    let m;
    if (method === 'POST' && (m = /^\/races\/(\d+)\/delete$/.exec(pathname))) {
      if (!requireAuth()) return;
      db.prepare('DELETE FROM races WHERE id = ? AND user_id = ?').run(m[1], user.id);
      return redirect(res, '/races');
    }


    // ---------- percurso (altimetria) da prova ----------
    if (method === 'POST' && (m = /^\/races\/(\d+)\/course$/.exec(pathname))) {
      if (!requireAuth()) return;
      const race = db.prepare('SELECT * FROM races WHERE id = ? AND user_id = ?').get(m[1], user.id);
      if (!race) return notFound(res);
      const file = files.file;
      if (!file || !file.data || !file.data.length) return redirect(res, '/races?course=empty');
      try {
        const c = parseCourse(file.data.toString('utf8'));
        db.prepare(`INSERT OR REPLACE INTO race_courses (race_id, user_id, filename, distance_km, gain_m, loss_m, points_json, climbs_json)
          VALUES (?,?,?,?,?,?,?,?)`).run(race.id, user.id, String(file.filename || '').slice(0, 120), c.distance_km, c.gain_m, c.loss_m, JSON.stringify(c.points), JSON.stringify(c.climbs));
        if (!race.distance_km) db.prepare('UPDATE races SET distance_km = ? WHERE id = ?').run(Math.round(c.distance_km * 10) / 10, race.id);
        return redirect(res, '/races?course=ok');
      } catch (e) {
        return redirect(res, '/races?course=bad');
      }
    }
    if (method === 'POST' && (m = /^\/races\/(\d+)\/course\/delete$/.exec(pathname))) {
      if (!requireAuth()) return;
      db.prepare('DELETE FROM race_courses WHERE race_id = ? AND user_id = ?').run(m[1], user.id);
      return redirect(res, '/races');
    }
    if (method === 'GET' && (m = /^\/api\/races\/(\d+)\/course$/.exec(pathname))) {
      if (!user) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"auth"}'); }
      const row = db.prepare('SELECT * FROM race_courses WHERE race_id = ? AND user_id = ?').get(m[1], user.id);
      if (!row) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"no_course"}'); }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, max-age=300' });
      return res.end(JSON.stringify({ distance_km: row.distance_km, gain_m: row.gain_m, loss_m: row.loss_m, points: JSON.parse(row.points_json), climbs: JSON.parse(row.climbs_json || '[]') }));
    }

    // ---------- Professor ao vivo na corrida ----------
    if (method === 'GET' && pathname === '/corrida') {
      if (!requireAuth()) return;
      const races = db.prepare(`SELECT r.*, (SELECT 1 FROM race_courses c WHERE c.race_id = r.id) AS has_course
        FROM races r WHERE r.user_id = ? AND (r.race_date IS NULL OR r.race_date >= date('now','-1 day')) ORDER BY r.race_date ASC`).all(user.id);
      const acts = db.prepare('SELECT max_hr FROM activities WHERE user_id = ?').all(user.id);
      const obsMax = acts.reduce((mx, a) => Math.max(mx, a.max_hr || 0), 0);
      const bounds = zoneBounds(user.hr_zones_json, obsMax);
      return html(res, 200, runPage(user, { races, zoneBounds: bounds, maxHr: Math.max(obsMax, 0) || null, voiceEnabled: !!openaiApiKeyFor(user), query: parsed.query || {} }));
    }

    const runContext = (body) => {
      const raceId = parseInt(body.raceId, 10) || null;
      const race = raceId ? db.prepare('SELECT * FROM races WHERE id = ? AND user_id = ?').get(raceId, user.id) : null;
      const courseRow = race ? db.prepare('SELECT * FROM race_courses WHERE race_id = ? AND user_id = ?').get(race.id, user.id) : null;
      const goalPace = Number(body.goalPaceSec) > 0 ? Math.round(Number(body.goalPaceSec)) : null;
      const hrCeiling = Number(body.hrCeiling) > 0 ? Math.round(Number(body.hrCeiling)) : null;
      return {
        race, courseRow,
        ctx: {
          workoutType: String(body.workoutType || 'livre').slice(0, 20),
          goalPaceSec: goalPace, hrCeiling,
          raceName: race ? race.name : null,
          raceDate: race && race.race_date ? race.race_date : null,
          courseText: courseTextFor(courseRow, race && race.name),
        },
      };
    };
    const baseVoice = () => {
      const races = db.prepare('SELECT * FROM races WHERE user_id = ? ORDER BY race_date ASC').all(user.id);
      const activities = db.prepare("SELECT * FROM activities WHERE user_id = ? ORDER BY COALESCE(started_at, created_at) DESC").all(user.id);
      const evolution = computeEvolution(activities);
      const recentChat = db.prepare('SELECT role, content FROM chat_messages WHERE user_id = ? AND activity_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 14').all(user.id).reverse();
      return buildVoiceInstructions(user, races, activities, evolution, recentChat, plansLib.recentPlans(db, user.id));
    };
    const runJson = async () => { try { return JSON.parse((await readBody(req, 12 * 1024 * 1024)).toString('utf8') || '{}'); } catch (e) { return {}; } };
    const runOut = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify(obj)); };

    if (method === 'POST' && pathname === '/api/run/realtime-session') {
      if (!user) return runOut(401, { error: 'auth' });
      if (!billing.hasPremium(user)) return runOut(402, { error: 'premium_required' });
      const key = openaiApiKeyFor(user);
      if (!key) return runOut(412, { error: 'missing_key' });
      const body = await runJson();
      try {
        const { ctx } = runContext(body);
        const session = await mintRealtimeSession(key, phaseInstructions(baseVoice(), body.phase === 'during' ? 'during' : 'before', ctx));
        return runOut(200, session);
      } catch (e) {
        console.error('run realtime-session error', e);
        return runOut(502, { error: 'realtime_failed' });
      }
    }
    if (method === 'POST' && pathname === '/api/run/instructions') {
      if (!user) return runOut(401, { error: 'auth' });
      if (!billing.hasPremium(user)) return runOut(402, { error: 'premium_required' });
      const body = await runJson();
      const { ctx } = runContext(body);
      return runOut(200, { instructions: phaseInstructions(baseVoice(), body.phase === 'after' ? 'after' : (body.phase === 'during' ? 'during' : 'before'), ctx) });
    }
    if (method === 'POST' && pathname === '/api/run/finish') {
      if (!user) return runOut(401, { error: 'auth' });
      const body = await runJson();
      const gpx = String(body.gpx || '');
      let summary = null;
      try { summary = parseActivityFile(gpx, 'corrida.gpx'); } catch (e) { summary = null; }
      if (!summary) return runOut(422, { error: 'no_data' });
      const { ctx, race } = runContext(body);
      const typeNames = { leve: 'Rodagem leve', longao: 'Longão', ritmo: 'Ritmo de prova', tiros: 'Tiros', livre: 'Treino' };
      const title = String(body.title || '').slice(0, 80) || typeNames[ctx.workoutType] || 'Treino';
      const savedName = `${Date.now()}_corrida_ao_vivo.gpx`;
      try { fs.writeFileSync(path.join(UPLOAD_DIR, savedName), gpx); } catch (e) { /* ok */ }
      const info = db.prepare(`INSERT INTO activities
        (user_id, race_id, title, workout_type, source, raw_filename, distance_km, duration_sec, avg_pace_sec, avg_hr, max_hr, elevation_gain_m, started_at, laps_json, route_polyline)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        user.id, race ? race.id : null, title, ctx.workoutType === 'livre' ? null : ctx.workoutType, summary.source || 'gpx', savedName,
        summary.distance_km, summary.duration_sec, summary.avg_pace_sec, summary.avg_hr, summary.max_hr, summary.elevation_gain_m,
        summary.started_at, JSON.stringify(summary.laps), summary.route_polyline || null);
      let afterInstructions = null;
      if (billing.hasPremium(user)) { try { afterInstructions = phaseInstructions(baseVoice(), 'after', ctx, summary); } catch (e) { afterInstructions = null; } }
      return runOut(200, { ok: true, activity_id: info.lastInsertRowid, instructions: afterInstructions });
    }

    // ---------- activities ----------
    if (method === 'GET' && pathname === '/activities') {
      if (!requireAuth()) return;
      const activities = db.prepare('SELECT * FROM activities WHERE user_id = ? ORDER BY COALESCE(started_at, created_at) DESC').all(user.id);
      return html(res, 200, views.activitiesPage(user, activities, parsed.query.synced));
    }
    if (method === 'GET' && pathname === '/activities/new') {
      if (!requireAuth()) return;
      const races = db.prepare('SELECT * FROM races WHERE user_id = ? ORDER BY race_date ASC').all(user.id);
      return html(res, 200, views.activityNewPage(user, races, parsed.query.error));
    }
    if (method === 'POST' && pathname === '/activities/upload') {
      if (!requireAuth()) return;
      const races = db.prepare('SELECT * FROM races WHERE user_id = ? ORDER BY race_date ASC').all(user.id);
      const file = files.file;
      if (!file) return html(res, 200, views.activityNewPage(user, races, 'Selecione um arquivo .gpx ou .tcx.'));
      let summary;
      try {
        summary = parseActivityFile(file.data.toString('utf8'), file.filename);
      } catch (e) {
        summary = null;
      }
      if (!summary) return html(res, 200, views.activityNewPage(user, races, 'Não consegui ler esse arquivo. Confira se é um .gpx ou .tcx válido com pontos de GPS e horário.'));

      const savedName = `${Date.now()}_${file.filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      fs.writeFileSync(path.join(UPLOAD_DIR, savedName), file.data);

      const info = db.prepare(`INSERT INTO activities
        (user_id, race_id, title, workout_type, source, raw_filename, distance_km, duration_sec, avg_pace_sec, avg_hr, max_hr, elevation_gain_m, started_at, laps_json, route_polyline)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        user.id,
        fields.race_id ? parseInt(fields.race_id, 10) : null,
        fields.title || 'Treino',
        fields.workout_type || null,
        summary.source,
        savedName,
        summary.distance_km,
        summary.duration_sec,
        summary.avg_pace_sec,
        summary.avg_hr,
        summary.max_hr,
        summary.elevation_gain_m,
        summary.started_at,
        JSON.stringify(summary.laps),
        summary.route_polyline || null
      );
      return redirect(res, `/activities/${info.lastInsertRowid}`);
    }
    if (method === 'POST' && pathname === '/activities/manual') {
      if (!requireAuth()) return;
      const duration = parseClock(fields.duration);
      const distance = parseFloat(fields.distance_km);
      const avgPace = duration && distance ? Math.round(duration / distance) : null;
      const info = db.prepare(`INSERT INTO activities
        (user_id, title, workout_type, source, distance_km, duration_sec, avg_pace_sec, avg_hr, max_hr, started_at, notes)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        user.id, fields.title, fields.workout_type || null, 'manual',
        distance || null, duration || null, avgPace,
        fields.avg_hr ? parseInt(fields.avg_hr, 10) : null,
        fields.max_hr ? parseInt(fields.max_hr, 10) : null,
        fields.started_at || null, fields.notes || null
      );
      return redirect(res, `/activities/${info.lastInsertRowid}`);
    }

    if (method === 'GET' && (m = /^\/activities\/(\d+)$/.exec(pathname))) {
      if (!requireAuth()) return;
      const activity = db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(m[1], user.id);
      if (!activity) return notFound(res);
      const laps = activity.laps_json ? JSON.parse(activity.laps_json) : [];
      const intervals = activity.intervals_json ? JSON.parse(activity.intervals_json) : [];
      const allActivities = db.prepare('SELECT * FROM activities WHERE user_id = ?').all(user.id);
      activity.zones_obs_max = allActivities.reduce((mx, a) => Math.max(mx, a.max_hr || 0), 0);
      const evolution = computeEvolution(allActivities);
      const prInfo = detectPersonalRecord(activity, allActivities);
      const alreadyShared = !!db.prepare('SELECT 1 FROM posts WHERE activity_id = ?').get(activity.id);
      return html(res, 200, views.activityDetailPage({ user, activity, laps, intervals, evolution, prInfo, alreadyShared, aiEnabled: !!apiKeyFor(user), missing: String(parsed.query.faltou || '').split(',').filter(Boolean) }));
    }
    if (method === 'POST' && (m = /^\/activities\/(\d+)\/rename$/.exec(pathname))) {
      if (!requireAuth()) return;
      const title = (fields.title || '').trim();
      if (title) {
        db.prepare('UPDATE activities SET title = ? WHERE id = ? AND user_id = ?').run(title, m[1], user.id);
      }
      return redirect(res, `/activities/${m[1]}`);
    }
    if (method === 'POST' && (m = /^\/activities\/(\d+)\/analyze$/.exec(pathname))) {
      if (!requireAuth()) return;
      if (!billing.hasPremium(user)) return redirect(res, '/premium');
      const activity = db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(m[1], user.id);
      if (!activity) return notFound(res);
      const laps = activity.laps_json ? JSON.parse(activity.laps_json) : [];
      const intervals = activity.intervals_json ? JSON.parse(activity.intervals_json) : [];
      // Perguntas obrigatorias: sem todas as respostas, nao chama a IA.
      const parsedCtx = aicontext.parseFields(fields);
      if (!parsedCtx.ok) {
        return redirect(res, `/activities/${activity.id}?faltou=${parsedCtx.missing.join(',')}#analise`);
      }
      db.prepare('UPDATE activities SET ai_context_json = ? WHERE id = ?').run(JSON.stringify(parsedCtx.ctx), activity.id);
      try {
        const text = await analyzeActivity(apiKeyFor(user), activity, laps, intervals, parsedCtx.ctx);
        db.prepare('UPDATE activities SET ai_analysis = ? WHERE id = ?').run(text, activity.id);
      } catch (e) {
        db.prepare('UPDATE activities SET ai_analysis = ? WHERE id = ?').run(`Não foi possível gerar a análise agora (${e.message}).`, activity.id);
      }
      return redirect(res, `/activities/${activity.id}`);
    }
    if (method === 'GET' && (m = /^\/activities\/(\d+)\/story$/.exec(pathname))) {
      if (!requireAuth()) return;
      const activity = db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(m[1], user.id);
      if (!activity) return notFound(res);
      return html(res, 200, views.storyPage(user, activity));
    }
    if (method === 'POST' && (m = /^\/activities\/(\d+)\/delete$/.exec(pathname))) {
      if (!requireAuth()) return;
      db.prepare('DELETE FROM blocks WHERE activity_id = ?').run(m[1]);
      db.prepare('DELETE FROM posts WHERE activity_id = ?').run(m[1]);
      db.prepare('DELETE FROM activities WHERE id = ? AND user_id = ?').run(m[1], user.id);
      return redirect(res, '/activities');
    }

    // ---------- feed ----------
    // Shared feed: every registered athlete sees everyone else's posts by
    // default (no follow graph required to see someone — see README's "sem
    // grafo social" note, superseded per the athlete's own request). Follows
    // (below) are a curation layer on top of that: scope=following narrows
    // the same feed to just your own posts + people you follow, it never
    // hides anyone from the default "Todos" view.
    const FEED_PAGE_SIZE = 20;
    if (method === 'GET' && pathname === '/feed/noticia') {
      if (!requireAuth()) return;
      const link = (parsed.query.u || '').toString();
      const meta = { title: (parsed.query.t || '').toString().slice(0, 220), source: (parsed.query.s || '').toString().slice(0, 80), cat: (parsed.query.c || '').toString().slice(0, 20), link };
      const article = await readArticle(link);
      return html(res, 200, views.readerPage(user, article, meta));
    }
    if (method === 'GET' && pathname === '/feed') {
      if (!requireAuth()) return;
      if (parsed.query.view === 'noticias') {
        const newsCat = (parsed.query.cat || '').toString();
        const news = await getNews(newsCat);
        return html(res, 200, views.feedPage(user, [], { view: 'noticias', news, newsCat }));
      }
      const scope = parsed.query.scope === 'following' ? 'following' : 'all';
      const beforeId = parsed.query.before_id ? parseInt(parsed.query.before_id, 10) : null;

      const view = parsed.query.view === 'meu' ? 'meu' : 'pub';
      const where = [mod.notHiddenSql('p.user_id')];
      const params = [user.id, user.id];
      if (beforeId) { where.push('p.id < ?'); params.push(beforeId); }
      if (view === 'meu') {
        where.push('p.user_id = ?');
        params.push(user.id);
      } else if (scope === 'following') {
        where.push('(p.user_id = ? OR p.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?))');
        params.push(user.id, user.id);
      }
      const tag = (parsed.query.tag || '').toString().toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '').slice(0, 40);
      if (tag) { where.push("LOWER(p.body) LIKE ? ESCAPE '\\'"); params.push('%#' + tag + '%'); }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      const rows = db.prepare(`SELECT p.*, a.title as activity_title, a.workout_type as activity_workout_type,
          a.distance_km as activity_distance_km, a.duration_sec as activity_duration_sec,
          a.avg_pace_sec as activity_avg_pace_sec, a.elevation_gain_m as activity_elevation_gain_m,
          a.source as activity_source, a.laps_json as activity_laps_json,
          a.route_polyline as activity_route_polyline, a.started_at as activity_started_at, u.city as author_city,
          a.intervals_json as activity_intervals_json, a.avg_hr as activity_avg_hr, u.hr_zones_json as author_hr_zones_json,
          (SELECT MAX(max_hr) FROM activities WHERE user_id = p.user_id) as author_obs_max_hr,
          u.name as author_name, u.public_slug as author_slug, u.avatar_path as author_avatar_path
        FROM posts p
        JOIN users u ON u.id = p.user_id
        LEFT JOIN activities a ON a.id = p.activity_id
        ${whereSql}
        ORDER BY p.id DESC LIMIT ?`).all(...params, FEED_PAGE_SIZE + 1);

      const hasMore = rows.length > FEED_PAGE_SIZE;
      const posts = rows.slice(0, FEED_PAGE_SIZE);
      const nextBeforeId = hasMore ? posts[posts.length - 1].id : null;
      // Pace-by-km chart on the card (see paceBarsHtml in views.js) — parsed
      // here rather than shipping the raw JSON column into the view layer.
      // Strava API policy: data that came from a user's Strava account may
      // only be shown to that same user. For other viewers a post that points
      // at a Strava-sourced activity becomes a plain caption/photo post.
      posts.forEach((p) => {
        if (p.activity_id && p.activity_source === 'strava' && (!user || p.user_id !== user.id)) {
          p.activity_id = null; p.is_pr = 0; p.strava_hidden = 1;
          p.activity_title = p.activity_distance_km = p.activity_duration_sec = p.activity_avg_pace_sec = null;
          p.activity_elevation_gain_m = p.activity_laps_json = p.activity_route_polyline = null;
          p.activity_intervals_json = p.activity_avg_hr = p.activity_started_at = null;
        }
      });
      posts.forEach((p) => {
        try { p.activity_laps = p.activity_laps_json ? JSON.parse(p.activity_laps_json) : null; }
        catch (e) { p.activity_laps = null; }
        let photos = [];
        try { photos = p.photos_json ? JSON.parse(p.photos_json) : []; } catch (e) { photos = []; }
        if (!photos.length && p.photo_path) photos = [p.photo_path];
        p.photos = photos;
      });

      // Specific PR wording ("Pace mais rápido já registrado em ~20km")
      // instead of a bare "Recorde" badge — recomputed here against the
      // author's current full history (not stored at post-creation time, so
      // it stays accurate even if later runs change the picture), batched
      // per author so a page with several posts from the same athlete only
      // loads their activities once.
      const prPosts = posts.filter((p) => p.is_pr && p.activity_id);
      if (prPosts.length) {
        const activitiesByAuthor = new Map();
        for (const p of prPosts) {
          if (!activitiesByAuthor.has(p.user_id)) {
            activitiesByAuthor.set(p.user_id, db.prepare('SELECT * FROM activities WHERE user_id = ?').all(p.user_id));
          }
          const authorActivities = activitiesByAuthor.get(p.user_id);
          const activity = authorActivities.find((a) => a.id === p.activity_id);
          if (activity) {
            const pr = detectPersonalRecord(activity, authorActivities);
            if (pr.isPR) p.pr_label = pr.label;
          }
        }
      }

      if (posts.length) {
        const placeholders = posts.map(() => '?').join(',');
        const postIds = posts.map((p) => p.id);
        const comments = db.prepare(`SELECT c.*, u.name as author_name, u.avatar_path as author_avatar_path FROM comments c
          JOIN users u ON u.id = c.user_id
          WHERE c.post_id IN (${placeholders}) AND ${mod.notHiddenSql('c.user_id')} ORDER BY c.created_at ASC`).all(...postIds, user.id, user.id);
        const byPost = new Map();
        for (const c of comments) {
          if (!byPost.has(c.post_id)) byPost.set(c.post_id, []);
          byPost.get(c.post_id).push(c);
        }

        // Reaction counts per type + which types the current viewer already
        // used, grouped in JS rather than N separate subqueries per post —
        // one query for the whole page either way, this just avoids 4x the
        // subqueries now that there are 4 reaction types instead of 1.
        const reactionRows = db.prepare(`SELECT post_id, user_id, type FROM reactions WHERE post_id IN (${placeholders})`).all(...postIds);
        const reactionsByPost = new Map();
        for (const r of reactionRows) {
          if (!reactionsByPost.has(r.post_id)) reactionsByPost.set(r.post_id, { counts: {}, mine: new Set() });
          const entry = reactionsByPost.get(r.post_id);
          entry.counts[r.type] = (entry.counts[r.type] || 0) + 1;
          if (r.user_id === user.id) entry.mine.add(r.type);
        }

        posts.forEach((p) => {
          p.comments = byPost.get(p.id) || [];
          const entry = reactionsByPost.get(p.id);
          p.reactionCounts = entry ? entry.counts : {};
          p.myReactions = entry ? entry.mine : new Set();
        });
      }

      let shareDraft = null, shareActivity = null, isPrShare = false;
      if (parsed.query.share_activity) {
        shareActivity = db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(parsed.query.share_activity, user.id);
        if (shareActivity) {
          if (parsed.query.pr === '1') {
            const otherActivities = db.prepare('SELECT * FROM activities WHERE user_id = ?').all(user.id);
            const prInfo = detectPersonalRecord(shareActivity, otherActivities);
            shareDraft = buildPRShareDraft(shareActivity, prInfo);
            isPrShare = true;
          } else {
            shareDraft = buildShareDraft(shareActivity);
          }
        }
      }

      // A quick-pick list of recent trainings not yet posted, so opening the
      // Feed directly (not via "Compartilhar treino" on an activity) doesn't
      // start from a blank composer with no obvious next step.
      let recentUnshared = db.prepare(`SELECT id, title, workout_type, distance_km, avg_pace_sec, started_at, created_at FROM activities
        WHERE user_id = ? AND id NOT IN (SELECT activity_id FROM posts WHERE activity_id IS NOT NULL)
        ORDER BY COALESCE(started_at, created_at) DESC LIMIT 8`).all(user.id);
      // Sem escolha explícita, já deixa o treino mais recente selecionado.
      if (!shareActivity && recentUnshared.length) shareActivity = db.prepare('SELECT * FROM activities WHERE id = ?').get(recentUnshared[0].id);
      if (shareActivity && !recentUnshared.some((a) => a.id === shareActivity.id)) recentUnshared.unshift(shareActivity);

      let week = null, stories = [];
      let profile = null;
      if (view === 'meu') {
        profile = {
          posts: db.prepare('SELECT COUNT(*) AS c FROM posts WHERE user_id = ?').get(user.id).c,
          followers: db.prepare('SELECT COUNT(*) AS c FROM follows WHERE followee_id = ?').get(user.id).c,
          following: db.prepare('SELECT COUNT(*) AS c FROM follows WHERE follower_id = ?').get(user.id).c,
        };
      }
      if (!beforeId && !tag && view === 'pub') {
        try { week = weekSummary(db, user, computeWeeklyStreak); } catch (e) { console.error('[feed week]', e.message); }
        try { stories = recentStories(db, user); } catch (e) { console.error('[feed stories]', e.message); }
      }
      let mentionMap = {};
      try { mentionMap = mentionMapFor(db, posts); } catch (e) { /* menções são opcionais */ }

      return html(res, 200, views.feedPage(user, posts, {
        shareDraft, shareActivity, isPrShare, recentUnshared, scope, nextBeforeId, beforeId, week, stories, mentionMap, tag, view, profile, editBio: parsed.query.edit === '1',
      }));
    }
    if (method === 'POST' && pathname === '/feed') {
      if (!requireAuth()) return;
      const wantsJson = (req.headers['x-requested-with'] || '') === 'fetch';
      const body = (fields.body || '').trim().slice(0, 2200);
      const location = (fields.location || '').trim().slice(0, 80) || null;
      // O treino precisa ser do próprio atleta.
      let activityId = null;
      if (fields.activity_id) {
        const act = db.prepare('SELECT id FROM activities WHERE id = ? AND user_id = ?').get(parseInt(fields.activity_id, 10), user.id);
        if (act) activityId = act.id;
      }
      // Fotos (até 6): só imagens, nome gerado no servidor.
      const saved = [];
      const okExt = { '.jpg': 1, '.jpeg': 1, '.png': 1, '.webp': 1, '.gif': 1 };
      for (const f of filesAll.filter((x) => x.name === 'photo').slice(0, 6)) {
        if (!f.data || !f.data.length || f.data.length > 12 * 1024 * 1024) continue;
        let ext = path.extname(f.filename || '').toLowerCase();
        if (!okExt[ext]) {
          const ct = (f.contentType || '').toLowerCase();
          ext = ct.includes('png') ? '.png' : ct.includes('webp') ? '.webp' : ct.includes('gif') ? '.gif' : ct.includes('jpeg') || ct.includes('jpg') ? '.jpg' : '';
        }
        if (!ext) continue;
        const name = `post_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
        fs.writeFileSync(path.join(UPLOAD_DIR, name), f.data);
        saved.push(name);
      }
      // Todo post leva um treino (mapa, zonas, pace) e uma legenda.
      if (!activityId || !body) {
        saved.forEach((n) => fs.promises.unlink(path.join(UPLOAD_DIR, n)).catch(() => {}));
        const error = !activityId ? 'Escolha o treino que vai compartilhar.' : 'Escreva uma legenda para o post.';
        if (wantsJson) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error })); }
        return redirect(res, '/feed');
      }
      db.prepare('INSERT INTO posts (user_id, activity_id, body, photo_path, photos_json, location, is_pr) VALUES (?,?,?,?,?,?,?)')
        .run(user.id, activityId, body, saved[0] || null, saved.length ? JSON.stringify(saved) : null, location, fields.is_pr === '1' ? 1 : 0);
      const dest = '/feed';
      if (wantsJson) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, redirect: dest })); }
      return redirect(res, dest);
    }
    if (method === 'POST' && pathname === '/tour/done') {
      if (!requireAuth()) return;
      db.prepare("UPDATE users SET tour_seen_at = datetime('now') WHERE id = ? AND tour_seen_at IS NULL").run(user.id);
      res.writeHead(204);
      return res.end();
    }
    if (method === 'POST' && pathname === '/feed/bio') {
      if (!requireAuth()) return;
      const bio = (fields.bio || '').trim().slice(0, 300);
      db.prepare('UPDATE users SET bio = ? WHERE id = ?').run(bio || null, user.id);
      return redirect(res, '/feed?view=meu');
    }
    if (method === 'POST' && (m = /^\/feed\/(\d+)\/react$/.exec(pathname))) {
      if (!requireAuth()) return;
      const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(m[1]);
      if (!post || mod.isHidden(db, user.id, post.user_id)) return notFound(res);
      const type = REACTION_KEYS.includes(fields.type) ? fields.type : 'kudos';
      const existing = db.prepare('SELECT id FROM reactions WHERE post_id = ? AND user_id = ? AND type = ?').get(post.id, user.id, type);
      if (existing) {
        db.prepare('DELETE FROM reactions WHERE id = ?').run(existing.id);
      } else {
        db.prepare('INSERT INTO reactions (post_id, user_id, type) VALUES (?,?,?)').run(post.id, user.id, type);
        const emoji = { kudos: '👏', fire: '🔥', pr: '🏆', strong: '💪' }[type] || '👏';
        notify(db, { userId: post.user_id, actorUserId: user.id, type: 'kudos', postId: post.id, body: `${user.name} reagiu ${emoji} ao seu post` });
      }
      return redirect(res, safePath(fields.return_to, ['/feed'], '/feed'));
    }
    if (method === 'POST' && (m = /^\/feed\/(\d+)\/comment$/.exec(pathname))) {
      if (!requireAuth()) return;
      const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(m[1]);
      if (!post || mod.isHidden(db, user.id, post.user_id)) return notFound(res);
      const body = (fields.body || '').trim();
      if (body) {
        db.prepare('INSERT INTO comments (post_id, user_id, body) VALUES (?,?,?)').run(post.id, user.id, body);
        notify(db, { userId: post.user_id, actorUserId: user.id, type: 'comment', postId: post.id, body: `${user.name} comentou no seu post` });
      }
      return redirect(res, safePath(fields.return_to, ['/feed'], '/feed'));
    }
    // Only the post's own author can remove it — cleans up its photo file
    // (if any) and every row that references it (reactions, comments,
    // notifications) since this DB has no ON DELETE CASCADE set up.
    if (method === 'POST' && (m = /^\/feed\/(\d+)\/delete$/.exec(pathname))) {
      if (!requireAuth()) return;
      const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(m[1]);
      if (!post) return notFound(res);
      if (post.user_id !== user.id) { res.writeHead(403); return res.end('Você só pode excluir seus próprios posts.'); }
      if (post.photo_path) {
        const photoFile = path.join(UPLOAD_DIR, post.photo_path);
        fs.promises.unlink(photoFile).catch(() => {});
      }
      db.prepare('DELETE FROM reactions WHERE post_id = ?').run(post.id);
      db.prepare('DELETE FROM comments WHERE post_id = ?').run(post.id);
      db.prepare('DELETE FROM notifications WHERE post_id = ?').run(post.id);
      db.prepare('DELETE FROM posts WHERE id = ?').run(post.id);
      return redirect(res, safePath(fields.return_to, ['/feed'], '/feed'));
    }

    // ---------- public profile (no login) ----------
    if (method === 'GET' && (m = /^\/u\/([a-zA-Z0-9-]+)$/.exec(pathname))) {
      const profileUser = db.prepare('SELECT * FROM users WHERE public_slug = ?').get(m[1]);
      if (!profileUser) return notFound(res);
      if (user && mod.isHidden(db, user.id, profileUser.id)) return notFound(res);
      let activities = db.prepare('SELECT * FROM activities WHERE user_id = ?').all(profileUser.id);
      // Strava policy: Strava-sourced data is visible only to its owner.
      if (!user || user.id !== profileUser.id) activities = activities.filter((a) => a.source !== 'strava');
      const evolution = computeEvolution(activities);
      const medals = computeMedals(activities);
      const weeklyStreak = computeWeeklyStreak(activities);
      const upcomingRaces = db.prepare(`SELECT * FROM races WHERE user_id = ? AND (race_date IS NULL OR race_date >= date('now')) ORDER BY race_date ASC LIMIT 3`).all(profileUser.id);
      const followerCount = db.prepare('SELECT COUNT(*) as c FROM follows WHERE followee_id = ?').get(profileUser.id).c;
      const followingCount = db.prepare('SELECT COUNT(*) as c FROM follows WHERE follower_id = ?').get(profileUser.id).c;
      const isFollowing = !!user && user.id !== profileUser.id &&
        !!db.prepare('SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?').get(user.id, profileUser.id);
      return html(res, 200, views.publicProfilePage(user, profileUser, evolution, upcomingRaces, medals, { followerCount, followingCount, isFollowing, weeklyStreak }));
    }
    if (method === 'POST' && (m = /^\/u\/([a-zA-Z0-9-]+)\/follow$/.exec(pathname))) {
      if (!requireAuth()) return;
      const profileUser = db.prepare('SELECT * FROM users WHERE public_slug = ?').get(m[1]);
      if (!profileUser) return notFound(res);
      if (profileUser.id !== user.id && !mod.isHidden(db, user.id, profileUser.id)) {
        const existing = db.prepare('SELECT id FROM follows WHERE follower_id = ? AND followee_id = ?').get(user.id, profileUser.id);
        if (existing) {
          db.prepare('DELETE FROM follows WHERE id = ?').run(existing.id);
        } else {
          db.prepare('INSERT INTO follows (follower_id, followee_id) VALUES (?,?)').run(user.id, profileUser.id);
          notify(db, { userId: profileUser.id, actorUserId: user.id, type: 'follow', body: `${user.name} passou a seguir você` });
        }
      }
      return redirect(res, safePath(fields.return_to, ['/u/', '/discover'], `/u/${m[1]}`));
    }

    // ---------- notifications (in-app only) ----------
    if (method === 'GET' && pathname === '/api/notifications') {
      if (!user) { res.writeHead(401); return res.end('{"error":"auth"}'); }
      const notifications = db.prepare(`SELECT n.*, u.name as actor_name FROM notifications n
        JOIN users u ON u.id = n.actor_user_id
        WHERE n.user_id = ? ORDER BY n.created_at DESC LIMIT 30`).all(user.id);
      const unread = db.prepare('SELECT COUNT(*) as c FROM notifications WHERE user_id = ? AND read_at IS NULL').get(user.id).c;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ notifications, unread }));
    }
    if (method === 'POST' && pathname === '/api/notifications/read') {
      if (!user) { res.writeHead(401); return res.end('{"error":"auth"}'); }
      db.prepare(`UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL`).run(user.id);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end('{"ok":true}');
    }

    // ---------- settings ----------
    if (method === 'GET' && pathname === '/settings') {
      if (!requireAuth()) return;
      const slug = ensurePublicSlug(db, user);
      return html(res, 200, views.settingsPage(user, {
        saved: parsed.query.saved,
        stravaConnected: parsed.query.strava_connected,
        stravaError: parsed.query.strava_error,
        stravaDisconnected: parsed.query.strava_disconnected,
        deleteError: parsed.query.delete_error,
        stravaConfigured: strava.isConfigured(),
        publicUrl: `${baseUrl(req)}/u/${slug}`,
        aiSharedAvailable: !!SHARED_ANTHROPIC_KEY,
        aiVoiceSharedAvailable: !!SHARED_OPENAI_KEY,
      }));
    }
    if (method === 'POST' && pathname === '/settings') {
      if (!requireAuth()) return;
      const goalSec = parseClock(fields.goal_time);
      const photo = files.avatar;
      if (photo && photo.data && photo.data.length) {
        const ext = (path.extname(photo.filename || '').slice(0, 5) || '').replace(/[^.a-zA-Z0-9]/g, '') || '.jpg';
        const avatarPath = `avatar_${user.id}_${Date.now()}${ext}`;
        fs.writeFileSync(path.join(UPLOAD_DIR, avatarPath), photo.data);
        db.prepare('UPDATE users SET avatar_path=? WHERE id=?').run(avatarPath, user.id);
      }
      db.prepare('UPDATE users SET name=?, city=?, bio=?, goal_race_name=?, goal_time_sec=? WHERE id=?')
        .run(fields.name, fields.city || null, fields.bio || null, fields.goal_race_name || null, goalSec, user.id);
      return redirect(res, '/settings?saved=1');
    }
    if (method === 'POST' && pathname === '/settings/api-key') {
      if (!requireAuth()) return;
      const key = (fields.anthropic_api_key || '').trim();
      if (key && !key.includes('••')) {
        db.prepare('UPDATE users SET anthropic_api_key=? WHERE id=?').run(key, user.id);
      }
      return redirect(res, '/settings?saved=1');
    }
    if (method === 'POST' && pathname === '/settings/openai-api-key') {
      if (!requireAuth()) return;
      const key = (fields.openai_api_key || '').trim();
      if (key && !key.includes('••')) {
        db.prepare('UPDATE users SET openai_api_key=? WHERE id=?').run(key, user.id);
      }
      return redirect(res, '/settings?saved=1');
    }

    // ---------- strava ----------
    if (method === 'GET' && pathname === '/strava/connect') {
      if (!requireAuth()) return;
      if (!strava.isConfigured()) return html(res, 200, views.settingsPage(user, { stravaConfigured: false, aiSharedAvailable: !!SHARED_ANTHROPIC_KEY, aiVoiceSharedAvailable: !!SHARED_OPENAI_KEY }));
      const state = crypto.randomBytes(16).toString('hex');
      const redirectUri = `${baseUrl(req)}/strava/callback`;
      const authUrl = strava.getAuthorizeUrl(redirectUri, state);
      // Lets the welcome screen send people through the OAuth dance and get
      // dropped back on /welcome afterwards instead of /settings — a
      // brand-new signup hasn't seen the rest of the app yet, so landing on
      // Settings right away would feel like a detour. Only a known internal
      // destination is accepted here, never an arbitrary redirect target.
      const returnTo = parsed.query.return_to === 'welcome' ? 'welcome' : '';
      const setCookies = [serializeCookie('strava_state', state, { maxAge: 600 })];
      if (returnTo) setCookies.push(serializeCookie('strava_return_to', returnTo, { maxAge: 600 }));
      const headers = {
        location: authUrl,
        'set-cookie': setCookies,
      };
      res.writeHead(302, headers);
      return res.end();
    }
    if (method === 'GET' && pathname === '/strava/callback') {
      if (!requireAuth()) return;
      const { code, state, error } = parsed.query;
      const returnTo = cookies.strava_return_to === 'welcome' ? '/welcome' : '/settings';
      const clearCookies = [serializeCookie('strava_state', '', { expire: true }), serializeCookie('strava_return_to', '', { expire: true })];
      if (error) return redirect(res, `${returnTo}?strava_error=1`, clearCookies);
      if (!state || state !== cookies.strava_state) return redirect(res, `${returnTo}?strava_error=1`, clearCookies);
      try {
        const redirectUri = `${baseUrl(req)}/strava/callback`;
        const tok = await strava.exchangeCodeForToken(code, redirectUri);
        db.prepare(`UPDATE users SET strava_athlete_id=?, strava_access_token=?, strava_refresh_token=?, strava_token_expires_at=?, strava_connected_at=datetime('now') WHERE id=?`)
          .run(String(tok.athlete && tok.athlete.id), tok.access_token, tok.refresh_token, tok.expires_at, user.id);
      } catch (e) {
        console.error(e);
        return redirect(res, `${returnTo}?strava_error=1`, clearCookies);
      }
      return redirect(res, `${returnTo}?strava_connected=1`, clearCookies);
    }
    if (method === 'POST' && pathname === '/strava/disconnect') {
      if (!requireAuth()) return;
      db.prepare('UPDATE users SET strava_athlete_id=NULL, strava_access_token=NULL, strava_refresh_token=NULL, strava_token_expires_at=NULL, strava_connected_at=NULL WHERE id=?').run(user.id);
      // Strava API policy: on disconnect, permanently delete the Strava data.
      const sIds = db.prepare("SELECT id FROM activities WHERE user_id = ? AND source = 'strava'").all(user.id).map((r) => r.id);
      for (const aid of sIds) {
        db.prepare('DELETE FROM blocks WHERE activity_id = ?').run(aid);
        db.prepare('UPDATE posts SET activity_id = NULL, is_pr = 0 WHERE activity_id = ?').run(aid);
        removeUploadFiles(chatFilesOf(db.prepare('SELECT attachments_json FROM chat_messages WHERE activity_id = ?').all(aid)));
        db.prepare('DELETE FROM chat_messages WHERE activity_id = ?').run(aid);
        db.prepare('DELETE FROM activities WHERE id = ?').run(aid);
      }
      return redirect(res, '/settings?strava_disconnected=1');
    }
    if (method === 'POST' && pathname === '/strava/sync') {
      if (!requireAuth()) return;
      const full = parsed.query.full === '1' || fields.full === '1';
      const result = await strava.syncUserActivities(db, user, { full }).catch((e) => { console.error(e); return { count: 0, error: 'sync_failed' }; });
      if (result.error) return redirect(res, '/settings?strava_error=1');
      return redirect(res, `/activities?synced=${result.count}`);
    }

    // ---------- coach chat ----------
    if (method === 'GET' && pathname === '/assistant') {
      if (!requireAuth()) return;
      let activeActivity = null;
      if (parsed.query.activity) {
        activeActivity = db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(parsed.query.activity, user.id) || null;
      }
      const activeActivityId = activeActivity ? activeActivity.id : null;
      const messages = db.prepare('SELECT * FROM chat_messages WHERE user_id = ? AND activity_id IS ? ORDER BY created_at ASC, id ASC').all(user.id, activeActivityId);
      return html(res, 200, views.coachChatPage(user, messages, {
        aiEnabled: !!apiKeyFor(user),
        error: parsed.query.error,
        activeActivityId,
        activeTitle: activeActivity ? activeActivity.title : 'Geral',
      }));
    }
    if (method === 'POST' && pathname === '/assistant/clear') {
      if (!requireAuth()) return;
      const rawId = (fields.activity_id || '').trim();
      const activityId = rawId ? Number(rawId) : null;
      removeUploadFiles(chatFilesOf(db.prepare('SELECT attachments_json FROM chat_messages WHERE user_id = ? AND activity_id IS ?').all(user.id, activityId)));
      db.prepare('DELETE FROM chat_messages WHERE user_id = ? AND activity_id IS ?').run(user.id, activityId);
      if (!activityId) db.prepare('DELETE FROM coach_plans WHERE user_id = ?').run(user.id);
      return redirect(res, activityId ? `/assistant?activity=${activityId}` : '/assistant');
    }

    // Lists the athlete's coach conversations for the /assistant sidebar:
    // the always-present general thread plus one per activity that already
    // has messages (most recent first), and separately the activities that
    // don't have a thread yet, for the "nova conversa" picker.
    if (method === 'GET' && pathname === '/api/coach/threads') {
      if (!user) { res.writeHead(401); return res.end('{"error":"auth"}'); }
      const rows = db.prepare(`
        SELECT cm.activity_id AS activityId, a.title AS activityTitle
        FROM chat_messages cm
        LEFT JOIN activities a ON a.id = cm.activity_id
        WHERE cm.user_id = ?
        GROUP BY cm.activity_id
      `).all(user.id);
      if (!rows.some((r) => r.activityId == null)) {
        rows.unshift({ activityId: null, activityTitle: null });
      }
      const threads = rows.map((r) => {
        const last = db.prepare('SELECT content, created_at FROM chat_messages WHERE user_id = ? AND activity_id IS ? ORDER BY created_at DESC, id DESC LIMIT 1').get(user.id, r.activityId);
        return {
          activityId: r.activityId,
          title: r.activityId ? (r.activityTitle || 'Treino') : 'Geral',
          date: last ? last.created_at : null,
          snippet: last ? last.content.slice(0, 90) : '',
        };
      }).sort((a, b) => {
        if (!a.date && !b.date) return 0;
        if (!a.date) return 1;
        if (!b.date) return -1;
        return b.date.localeCompare(a.date);
      });
      const startable = db.prepare(`
        SELECT id AS activityId, title, started_at AS startedAt
        FROM activities
        WHERE user_id = ? AND id NOT IN (SELECT COALESCE(activity_id, -1) FROM chat_messages WHERE user_id = ?)
        ORDER BY COALESCE(started_at, created_at) DESC
        LIMIT 20
      `).all(user.id, user.id);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ threads, startable }));
    }

    // Deletes a whole coach conversation (all its messages). For the general
    // thread this just empties it — it always stays in the list — while an
    // activity thread disappears from "Conversas" and returns to the "nova
    // conversa" picker until the athlete starts it again.
    if (method === 'POST' && pathname === '/api/coach/threads/delete') {
      if (!user) { res.writeHead(401); return res.end('{"error":"auth"}'); }
      let body = {};
      try {
        const raw = await readBody(req);
        body = JSON.parse(raw.toString('utf8') || '{}');
      } catch (e) { body = {}; }
      const activityId = body.activity_id ? Number(body.activity_id) : null;
      removeUploadFiles(chatFilesOf(db.prepare('SELECT attachments_json FROM chat_messages WHERE user_id = ? AND activity_id IS ?').all(user.id, activityId)));
      db.prepare('DELETE FROM chat_messages WHERE user_id = ? AND activity_id IS ?').run(user.id, activityId);
      if (!activityId) db.prepare('DELETE FROM coach_plans WHERE user_id = ?').run(user.id);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true }));
    }

    // JSON history for the floating coach widget (lazy-loaded so it doesn't
    // slow down every page load).
    if (method === 'GET' && pathname === '/api/coach/history') {
      if (!user) { res.writeHead(401); return res.end('{"error":"auth"}'); }
      const messages = chatHistoryRows(db.prepare('SELECT role, content, created_at, channel, attachments_json FROM chat_messages WHERE user_id = ? AND activity_id IS NULL ORDER BY created_at ASC, id ASC').all(user.id));
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ messages, aiEnabled: !!apiKeyFor(user) }));
    }

    // Same as above but scoped to one activity's own chat thread, used by the
    // "conversar com o coach sobre esse treino" widget on the activity page.
    if (method === 'GET' && (m = /^\/api\/coach\/activity\/(\d+)\/history$/.exec(pathname))) {
      if (!user) { res.writeHead(401); return res.end('{"error":"auth"}'); }
      const activity = db.prepare('SELECT id FROM activities WHERE id = ? AND user_id = ?').get(m[1], user.id);
      if (!activity) { res.writeHead(404); return res.end('{"error":"not_found"}'); }
      const messages = chatHistoryRows(db.prepare('SELECT role, content, created_at, channel, attachments_json FROM chat_messages WHERE user_id = ? AND activity_id = ? ORDER BY created_at ASC, id ASC').all(user.id, activity.id));
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ messages, aiEnabled: !!apiKeyFor(user) }));
    }

    // Streams the coach's reply as plain chunked text so the client can type
    // it out live, word by word — used by the full chat page, the floating
    // widget, and the per-activity chat. The body is raw JSON ({message,
    // activity_id?}); the response body is the raw streamed answer text (no
    // SSE framing needed client-side). When activity_id is present, the
    // reply is grounded in that specific training's data and the thread is
    // kept separate from the athlete's general coach conversation.
    if (method === 'POST' && pathname === '/api/coach/send') {
      if (!user) { res.writeHead(401); return res.end('auth'); }
      if (!billing.hasPremium(user)) { res.writeHead(402, { 'content-type': 'application/json; charset=utf-8' }); return res.end('{"error":"premium_required"}'); }
      let body = {};
      try {
        const raw = await readBody(req);
        body = JSON.parse(raw.toString('utf8') || '{}');
      } catch (e) { body = {}; }
      const text = (body.message || '').trim();
      const hasImages = Array.isArray(body.images) && body.images.length > 0;
      if (!text && !hasImages) { res.writeHead(400); return res.end('empty'); }
      if (!apiKeyFor(user)) { res.writeHead(412); return res.end('missing_key'); }
      const savedImages = hasImages ? saveChatImages(body.images) : [];
      if (!text && !savedImages.length) { res.writeHead(400); return res.end('bad_image'); }
      // The Professor page sends voice:true — it's a live spoken
      // conversation during a run, not a WhatsApp-style text thread, so the
      // reply needs to start (and read aloud) differently: no artificial
      // "humano lendo a mensagem" delay (dead air mid-run reads as the
      // Professor being broken, not as realism), lower thinking effort for
      // a faster first word, and a persona note so the model doesn't read
      // out something only legible on screen (a "·"-separated splits list,
      // for instance).
      const isVoice = body.voice === true;

      let activity = null;
      if (body.activity_id) {
        activity = db.prepare('SELECT * FROM activities WHERE id = ? AND user_id = ?').get(body.activity_id, user.id);
        if (!activity) { res.writeHead(404); return res.end('activity_not_found'); }
      }
      const activityId = activity ? activity.id : null;

      db.prepare('INSERT INTO chat_messages (user_id, role, content, activity_id, attachments_json) VALUES (?,?,?,?,?)').run(user.id, 'user', text, activityId, savedImages.length ? JSON.stringify(savedImages.map((i) => i.name)) : null);

      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      });

      let full = '';
      try {
        const races = db.prepare('SELECT * FROM races WHERE user_id = ? ORDER BY race_date ASC').all(user.id);
        const activities = db.prepare("SELECT * FROM activities WHERE user_id = ? ORDER BY COALESCE(started_at, created_at) DESC").all(user.id);
        const evolution = computeEvolution(activities);
        // Treinos que o coach ja prescreveu (ou que o atleta informou como
        // combinados): voltam no contexto para ele retomar o plano em vez de recriar.
        const planRequest = !isVoice && plansLib.detectPlanRequest(text);
        if (!isVoice && plansLib.looksLikePlan(text, 160)) {
          try { plansLib.savePlan(db, user.id, { source: 'atleta', title: 'Plano informado pelo atleta', content: text }); } catch (e) { /* memoria e opcional */ }
        }
        let plans = [];
        try { plans = plansLib.recentPlans(db, user.id); } catch (e) { plans = []; }
        let context = buildContext(user, races, activities, evolution, plans);
        if (planRequest) {
          context += '\n\nO atleta está pedindo um treino, um plano ou uma orientação de treino agora. Aplique a regra 13 (prescrição completa, em linhas curtas, com os números dele) e a regra 14 (se existe plano combinado na seção acima, retome-o; se não existe e ele não disse o que é, pergunte antes de inventar).';
        }
        if (activity) {
          const laps = activity.laps_json ? JSON.parse(activity.laps_json) : [];
          const intervals = activity.intervals_json ? JSON.parse(activity.intervals_json) : [];
          context += '\n' + buildActivityFocusContext(activity, laps, intervals);
        }
        if (isVoice) {
          context += '\n\nEsta conversa está acontecendo por VOZ, ao vivo, durante a corrida do atleta — ele está te ouvindo por um sintetizador de fala, não lendo texto na tela. Isso muda a forma da resposta: 1 frase, no máximo 2, bem curtas; NUNCA liste splits/paces em sequência separados por "·" ou vírgula (regra 9 não se aplica aqui — isso é ilegível em voz alta), cite no máximo um número, falado como alguém falaria em voz alta; nunca use qualquer formatação visual. Se a pergunta pedir uma análise longa, responda só o ponto mais importante e diga que pode detalhar mais se ele quiser.';
        }
        const priorRows = db.prepare('SELECT * FROM chat_messages WHERE user_id = ? AND activity_id IS ? ORDER BY created_at ASC, id ASC').all(user.id, activityId);
        const history = priorRows.slice(0, -1).slice(-20).map((m) => {
          let n = 0;
          try { n = (JSON.parse(m.attachments_json || '[]') || []).length; } catch (e) { n = 0; }
          const note = n ? `[o atleta anexou ${n} imagem${n > 1 ? 'ns' : ''} nesta mensagem]` : '';
          return { role: m.role, content: [m.content, note].filter(Boolean).join('\n') || '(mensagem sem texto)' };
        });
        if (savedImages.length) {
          context += '\n\nO atleta anexou ' + savedImages.length + ' imagem(ns) NESTA mensagem. Pode ser print de relógio/app, foto de treino, prova, comida, tênis, exame ou lesão. Olhe com atenção, diga o que de fato aparece e relacione com o treino dele. Não invente números que não estejam legíveis; se algo estiver ilegível, diga. Se a imagem mostrar lesão, dor ou exame, oriente procurar profissional de saúde em vez de diagnosticar.';
        }
        // A human treinador never replies the instant a WhatsApp message
        // lands — hold briefly before the reply starts streaming in. That
        // realism is backwards for a live spoken exchange: dead air after
        // you finish talking just reads as the Professor hanging, so voice
        // skips straight to streaming.
        if (!isVoice) {
          await new Promise((resolve) => setTimeout(resolve, computeHumanDelayMs(text.length)));
        }
        const userContent = savedImages.length
          ? [...savedImages.map((i) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: i.b64 } })), { type: 'text', text: text || 'Veja a(s) imagem(ns) que enviei.' }]
          : text;
        full = await streamChatWithAssistant(apiKeyFor(user), context, history, userContent, (delta) => {
          res.write(delta);
        }, { effort: isVoice ? 'low' : (planRequest ? 'high' : 'medium') });
        if (planRequest && plansLib.looksLikePlan(full, 200)) {
          try { plansLib.savePlan(db, user.id, { source: 'coach', title: text, content: full }); } catch (e) { /* memoria e opcional */ }
        }

        // A request for a visual ("manda uma imagem desse treino", "quero em
        // stories"...) gets a second, separate, non-streaming call that
        // extracts a small structured "card" from the conversation (see
        // extractWorkoutCard) — kept entirely apart from the persona reply
        // above so the chat's own no-markdown/no-emoji house style is never
        // touched. The card rides along as a sentinel appended after the
        // human reply; the client (COACH_CHAT_SCRIPT) strips it out of the
        // visible text and draws it on a canvas instead. Silently skipped
        // (no sentinel at all) when the conversation doesn't actually pin
        // down a specific workout to draw.
        if (detectImageRequest(text)) {
          let focusLaps = [], focusIntervals = [];
          if (activity) {
            focusLaps = activity.laps_json ? JSON.parse(activity.laps_json) : [];
            focusIntervals = activity.intervals_json ? JSON.parse(activity.intervals_json) : [];
          }
          const card = await resolveCard({
            apiKey: apiKeyFor(user), user, races, activities, activity,
            laps: focusLaps, intervals: focusIntervals, context, history, userMessage: text,
          }).catch(() => null);
          if (card) {
            const sentinel = `\n[[STORY_CARD]]${JSON.stringify(card)}[[/STORY_CARD]]`;
            res.write(sentinel);
            full += sentinel;
          }
        }
      } catch (e) {
        const msg = `Não consegui responder agora (${e.message}).`;
        if (!full) res.write(msg);
        full = full || msg;
      }
      db.prepare('INSERT INTO chat_messages (user_id, role, content, activity_id) VALUES (?,?,?,?)').run(user.id, 'assistant', full, activityId);
      return res.end();
    }

    // ---------- live coach ----------
    if (method === 'GET' && pathname === '/coach') {
      if (!requireAuth()) return;
      return html(res, 200, coachPage(user));
    }

    // ---------- professor (voice/JARVIS-style front end) ----------
    // The page itself still shares the coach's persona/training data with
    // /assistant (see buildVoiceInstructions, which starts from the exact
    // same buildContext as the text chat) — but the live conversation now
    // runs over a direct WebRTC connection to OpenAI's Realtime API
    // (voice-to-voice, see /api/professor/realtime-session below and
    // lib/openai.js), not through /api/coach/send + the Anthropic text
    // stream + browser TTS like the text chat still does.
    if (method === 'GET' && pathname === '/professor') {
      if (!requireAuth()) return;
      return html(res, 200, professorPage(user, { voiceEnabled: !!openaiApiKeyFor(user) }));
    }

    // Mints a short-lived OpenAI Realtime API session for the Professor's
    // live voice call — called by the browser right when "Hey Professor"
    // (or the manual start) is heard, never on page load, so the athlete
    // only spends Realtime API minutes while an actual call is open. The
    // ephemeral client secret this returns expires in minutes and can only
    // open a Realtime session, so it's safe to hand to the browser (unlike
    // the athlete's real OpenAI key, which never leaves this server).
    // Audio gravado no chat (botao de microfone) -> texto, com a chave OpenAI do atleta.
    if (method === 'POST' && pathname === '/api/coach/transcribe') {
      if (!user) { res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' }); return res.end('{"error":"auth"}'); }
      if (!billing.hasPremium(user)) { res.writeHead(402, { 'content-type': 'application/json; charset=utf-8' }); return res.end('{"error":"premium_required"}'); }
      const key = openaiApiKeyFor(user);
      if (!key) { res.writeHead(412, { 'content-type': 'application/json; charset=utf-8' }); return res.end('{"error":"missing_openai_key"}'); }
      let buf = null;
      try { buf = await readBody(req, 12 * 1024 * 1024); } catch (e) { buf = null; }
      if (!buf || buf.length < 500) { res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' }); return res.end('{"error":"empty"}'); }
      try {
        const text = await transcribeAudio(key, buf, req.headers['content-type'] || 'audio/webm');
        res.writeHead(text ? 200 : 422, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(text ? { text } : { error: 'empty' }));
      } catch (e) {
        console.error('transcribe error', e.message);
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: 'transcribe_failed' }));
      }
    }

    // Salva no MESMO historico do chat (chat_messages, conversa geral) cada
    // fala da ligacao por voz: o que o atleta disse e o que o Professor
    // respondeu, marcadas com channel='voice'. Assim /assistant e /professor
    // mostram uma unica conversa, e o texto continua de onde a voz parou.
    if (method === 'POST' && pathname === '/api/professor/voice-log') {
      if (!user) { res.writeHead(401); return res.end('{"error":"auth"}'); }
      let body = {};
      try {
        const raw = await readBody(req);
        body = JSON.parse(raw.toString('utf8') || '{}');
      } catch (e) { body = {}; }
      const role = body.role === 'assistant' ? 'assistant' : (body.role === 'user' ? 'user' : null);
      const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
      if (!role || !text) { res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' }); return res.end('{"error":"bad_request"}'); }
      db.prepare('INSERT INTO chat_messages (user_id, role, content, activity_id, channel) VALUES (?,?,?,NULL,?)').run(user.id, role, text, 'voice');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end('{"ok":true}');
    }

    // O Professor ao vivo (voz) pede uma imagem do treino: monta o card (treino
    // realizado = dados reais; preparacao/treino planejado = extraido da conversa),
    // devolve para a tela do Professor desenhar e grava no MESMO historico do
    // chat (com o card), entao a imagem tambem aparece em /assistant.
    if (method === 'POST' && pathname === '/api/professor/story-card') {
      if (!user) { res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' }); return res.end('{"error":"auth"}'); }
      let body = {};
      try {
        const raw = await readBody(req);
        body = JSON.parse(raw.toString('utf8') || '{}');
      } catch (e) { body = {}; }
      const pedido = String(body.pedido || 'imagem do treino').replace(/\s+/g, ' ').trim().slice(0, 400);
      try {
        const races = db.prepare('SELECT * FROM races WHERE user_id = ? ORDER BY race_date ASC').all(user.id);
        const activities = db.prepare("SELECT * FROM activities WHERE user_id = ? ORDER BY COALESCE(started_at, created_at) DESC").all(user.id);
        const evolution = computeEvolution(activities);
        const context = buildContext(user, races, activities, evolution, plansLib.recentPlans(db, user.id));
        const priorRows = db.prepare('SELECT role, content FROM chat_messages WHERE user_id = ? AND activity_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 14').all(user.id).reverse();
        const history = priorRows.map((m) => ({ role: m.role, content: String(m.content || '').replace(/\n?\[\[STORY_CARD\]\][\s\S]*?\[\[\/STORY_CARD\]\]/g, '') }));
        const card = await resolveCard({ apiKey: apiKeyFor(user), user, races, activities, activity: null, context, history, userMessage: pedido });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        if (!card) return res.end(JSON.stringify({ ok: false, error: 'no_workout' }));
        db.prepare('INSERT INTO chat_messages (user_id, role, content, activity_id, channel) VALUES (?,?,?,NULL,?)').run(user.id, 'assistant', `[[STORY_CARD]]${JSON.stringify(card)}[[/STORY_CARD]]`, 'voice');
        return res.end(JSON.stringify({ ok: true, card }));
      } catch (e) {
        console.error('story-card error', e);
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: 'failed' }));
      }
    }

    if (method === 'POST' && pathname === '/api/professor/realtime-session') {
      if (!user) { res.writeHead(401); return res.end(JSON.stringify({ error: 'auth' })); }
      if (!billing.hasPremium(user)) { res.writeHead(402, { 'content-type': 'application/json; charset=utf-8' }); return res.end('{"error":"premium_required"}'); }
      const key = openaiApiKeyFor(user);
      if (!key) { res.writeHead(412, { 'content-type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ error: 'missing_key' })); }
      try {
        const races = db.prepare('SELECT * FROM races WHERE user_id = ? ORDER BY race_date ASC').all(user.id);
        const activities = db.prepare("SELECT * FROM activities WHERE user_id = ? ORDER BY COALESCE(started_at, created_at) DESC").all(user.id);
        const evolution = computeEvolution(activities);
        const recentChat = db.prepare('SELECT role, content FROM chat_messages WHERE user_id = ? AND activity_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 14').all(user.id).reverse();
        const instructions = buildVoiceInstructions(user, races, activities, evolution, recentChat, plansLib.recentPlans(db, user.id));
        const session = await mintRealtimeSession(key, instructions, { tools: STORY_TOOLS });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(session));
      } catch (e) {
        console.error('realtime-session error', e);
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: 'realtime_failed', message: e.message }));
      }
    }

    // The ritual's two spoken lines as ready-made MP3s (see synthesizeSpeech).
    if (method === 'GET' && pathname === '/api/professor/bomdia-voice') {
      if (!user) { res.writeHead(401); return res.end(JSON.stringify({ error: 'auth' })); }
      const line = String((parsed.query && parsed.query.line) || '');
      const period = BOMDIA_LINES[String((parsed.query && parsed.query.p) || '')] ? String(parsed.query.p) : 'manha';
      const text = BOMDIA_LINES[period][line];
      if (!text) { res.writeHead(400); return res.end(JSON.stringify({ error: 'bad_line' })); }
      const cacheKey = period + ':' + line;
      let pending = bomdiaVoiceCache.get(cacheKey);
      if (!pending) {
        const key = openaiApiKeyFor(user);
        if (!key) { res.writeHead(412, { 'content-type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ error: 'missing_key' })); }
        pending = synthesizeSpeech(key, text, { period });
        bomdiaVoiceCache.set(cacheKey, pending);
        pending.catch(() => { if (bomdiaVoiceCache.get(cacheKey) === pending) bomdiaVoiceCache.delete(cacheKey); }); // never cache a failure
      }
      try {
        const buf = await pending;
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': buf.length, 'cache-control': 'private, max-age=86400' });
        return res.end(buf);
      } catch (e) {
        console.error('bomdia-voice error', e.status || '', e.detail || e.message);
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: 'tts_failed', status: e.status || null }));
      }
    }

    // ---------- admin (Felipe-only — gated by users.is_admin) ----------
    if (method === 'GET' && pathname === '/admin') {
      if (!requireAdmin()) return;
      const users = db.prepare(`
        SELECT u.*, (SELECT COUNT(*) FROM activities a WHERE a.user_id = u.id) AS activity_count
        FROM users u ORDER BY u.id ASC
      `).all();
      const stats = {
        totalUsers: users.length,
        totalActivities: db.prepare('SELECT COUNT(*) AS n FROM activities').get().n,
        stravaConnected: users.filter((u) => u.strava_refresh_token).length,
        withOwnKey: users.filter((u) => u.anthropic_api_key).length,
        openReports: db.prepare("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'").get().n,
      };
      return html(res, 200, views.adminPage(user, { users, stats }));
    }
    if (method === 'GET' && pathname === '/admin/reports') {
      if (!requireAdmin()) return;
      const reports = db.prepare(`SELECT r.*, ru.name AS reporter_name, tu.name AS target_user_name
        FROM reports r LEFT JOIN users ru ON ru.id = r.reporter_id LEFT JOIN users tu ON tu.id = r.target_user_id
        ORDER BY (r.status = 'open') DESC, r.id DESC LIMIT 200`).all();
      return html(res, 200, modViews.adminReportsPage(user, reports));
    }
    if (method === 'POST' && (m = /^\/admin\/reports\/(\d+)\/(resolve|remove)$/.exec(pathname))) {
      if (!requireAdmin()) return;
      const rep = db.prepare('SELECT * FROM reports WHERE id = ?').get(m[1]);
      if (!rep) return notFound(res);
      if (m[2] === 'remove') {
        if (rep.target_type === 'post') {
          const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(rep.target_id);
          if (post) {
            const files = [];
            if (post.photo_path) files.push(post.photo_path);
            try { (JSON.parse(post.photos_json || '[]') || []).forEach((f) => files.push(f)); } catch (e) { /* ignore */ }
            db.prepare('DELETE FROM reactions WHERE post_id = ?').run(post.id);
            db.prepare('DELETE FROM comments WHERE post_id = ?').run(post.id);
            db.prepare('DELETE FROM notifications WHERE post_id = ?').run(post.id);
            db.prepare('DELETE FROM posts WHERE id = ?').run(post.id);
            for (const f of files) {
              if (!/^[a-zA-Z0-9._-]+$/.test(String(f))) continue;
              fs.promises.unlink(path.join(UPLOAD_DIR, String(f))).catch(() => {});
            }
          }
        } else if (rep.target_type === 'comment') {
          db.prepare('DELETE FROM comments WHERE id = ?').run(rep.target_id);
        }
        db.prepare("UPDATE reports SET status = 'removed', resolved_at = datetime('now') WHERE target_type = ? AND target_id = ? AND status = 'open'").run(rep.target_type, rep.target_id);
      } else {
        db.prepare("UPDATE reports SET status = 'resolved', resolved_at = datetime('now') WHERE id = ?").run(rep.id);
      }
      return redirect(res, '/admin/reports');
    }
    if (method === 'GET' && (m = /^\/admin\/users\/(\d+)$/.exec(pathname))) {
      if (!requireAdmin()) return;
      const athlete = db.prepare('SELECT * FROM users WHERE id = ?').get(m[1]);
      if (!athlete) return notFound(res);
      const activities = db.prepare('SELECT * FROM activities WHERE user_id = ? ORDER BY COALESCE(started_at, created_at) DESC').all(athlete.id);
      const posts = db.prepare('SELECT id FROM posts WHERE user_id = ?').all(athlete.id);
      return html(res, 200, views.adminUserDetailPage(user, { athlete, activities, posts }));
    }
    if (method === 'POST' && (m = /^\/admin\/users\/(\d+)\/delete$/.exec(pathname))) {
      if (!requireAdmin()) return;
      const targetId = Number(m[1]);
      if (targetId === user.id) return redirect(res, `/admin/users/${targetId}`);
      const target = db.prepare('SELECT id FROM users WHERE id = ?').get(targetId);
      if (!target) return notFound(res);
      // Children first, same ordering the earlier auto-post cleanup in
      // db.js uses: comments/reactions/notifications that hang off this
      // athlete's own posts, then the posts themselves, then everything
      // else that points at this user_id directly.
      const postIds = db.prepare('SELECT id FROM posts WHERE user_id = ?').all(targetId).map((p) => p.id);
      if (postIds.length) {
        const ph = postIds.map(() => '?').join(',');
        db.prepare(`DELETE FROM comments WHERE post_id IN (${ph})`).run(...postIds);
        db.prepare(`DELETE FROM reactions WHERE post_id IN (${ph})`).run(...postIds);
        db.prepare(`DELETE FROM notifications WHERE post_id IN (${ph})`).run(...postIds);
      }
      db.prepare('DELETE FROM comments WHERE user_id = ?').run(targetId);
      db.prepare('DELETE FROM reactions WHERE user_id = ?').run(targetId);
      db.prepare('DELETE FROM notifications WHERE user_id = ? OR actor_user_id = ?').run(targetId, targetId);
      db.prepare('DELETE FROM posts WHERE user_id = ?').run(targetId);
      db.prepare('DELETE FROM blocks WHERE activity_id IN (SELECT id FROM activities WHERE user_id = ?)').run(targetId);
      db.prepare('DELETE FROM activities WHERE user_id = ?').run(targetId);
      db.prepare('DELETE FROM races WHERE user_id = ?').run(targetId);
      db.prepare('DELETE FROM chat_messages WHERE user_id = ?').run(targetId);
      db.prepare('DELETE FROM coach_plans WHERE user_id = ?').run(targetId);
      db.prepare('DELETE FROM follows WHERE follower_id = ? OR followee_id = ?').run(targetId, targetId);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
      db.prepare('DELETE FROM push_tokens WHERE user_id = ?').run(targetId);
      mod.removeUserModerationData(db, targetId);
      db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
      return redirect(res, '/admin');
    }

    return notFound(res);
  } catch (err) {
    console.error(err);
    res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<h1>Erro interno</h1><pre>${(err && err.message) || err}</pre>`);
  }
}


// Permanently removes an athlete and everything that hangs off their id,
// including uploaded photos. Used by the in-app "Excluir conta" flow
// (required by the App Store / Play Store account-deletion rules).
function deleteUserCompletely(db, uid) {
  const files = [];
  const u = db.prepare('SELECT avatar_path FROM users WHERE id = ?').get(uid);
  if (u && u.avatar_path) files.push(u.avatar_path);
  const posts = db.prepare('SELECT id, photo_path, photos_json FROM posts WHERE user_id = ?').all(uid);
  for (const p of posts) {
    if (p.photo_path) files.push(p.photo_path);
    try { (JSON.parse(p.photos_json || '[]') || []).forEach((f) => files.push(f)); } catch (e) { /* ignore */ }
  }
  const postIds = posts.map((p) => p.id);
  if (postIds.length) {
    const ph = postIds.map(() => '?').join(',');
    db.prepare(`DELETE FROM comments WHERE post_id IN (${ph})`).run(...postIds);
    db.prepare(`DELETE FROM reactions WHERE post_id IN (${ph})`).run(...postIds);
    db.prepare(`DELETE FROM notifications WHERE post_id IN (${ph})`).run(...postIds);
  }
  db.prepare('DELETE FROM comments WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM reactions WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM notifications WHERE user_id = ? OR actor_user_id = ?').run(uid, uid);
  db.prepare('DELETE FROM posts WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM blocks WHERE activity_id IN (SELECT id FROM activities WHERE user_id = ?)').run(uid);
  db.prepare('DELETE FROM activities WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM races WHERE user_id = ?').run(uid);
  removeUploadFiles(chatFilesOf(db.prepare('SELECT attachments_json FROM chat_messages WHERE user_id = ?').all(uid)));
  db.prepare('DELETE FROM chat_messages WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM coach_plans WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM follows WHERE follower_id = ? OR followee_id = ?').run(uid, uid);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM push_tokens WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM subscriptions WHERE user_id = ?').run(uid);
  mod.removeUserModerationData(db, uid);
  db.prepare('DELETE FROM users WHERE id = ?').run(uid);
  for (const f of files) {
    if (!/^[a-zA-Z0-9._-]+$/.test(String(f))) continue;
    try { fs.unlinkSync(path.join(UPLOAD_DIR, String(f))); } catch (e) { /* already gone */ }
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) {
      res.writeHead(500);
      res.end('Erro interno');
    }
  });
});

server.listen(PORT, () => {
  console.log(`Runiqx app rodando em http://localhost:${PORT}`);
});
