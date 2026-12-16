// Resume analyser — web server
// Serves the frontend from /public and a JSON API under /api.
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const Fastify = require('fastify');
const { q, migrate, pool } = require('./src/db');
const { parseFile } = require('./src/parse');

const PROD = process.env.NODE_ENV === 'production';
const PORT = +process.env.PORT || 3000;
const SESSION_HOURS = +process.env.SESSION_HOURS || 12;
const RETENTION_DAYS = process.env.RETENTION_DAYS === undefined ? 365 : +process.env.RETENTION_DAYS;
const MAX_FILE_MB = +process.env.MAX_FILE_MB || 5;
const COOKIE = 'ra_sid';
const ROLES = ['admin', 'recruiter', 'viewer'];
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 12);

const app = Fastify({ logger: { level: PROD ? 'info' : 'warn' }, trustProxy: true, bodyLimit: 1024 * 1024 });

app.register(require('@fastify/helmet'), {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: PROD ? [] : null
    }
  },
  hsts: PROD
});
app.register(require('@fastify/cookie'));
app.register(require('@fastify/rate-limit'), { global: false });
app.register(require('@fastify/multipart'), { limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 20 } });
app.register(require('@fastify/static'), { root: path.join(__dirname, 'public'), index: 'index.html' });

// ---------- helpers ----------
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const audit = (userId, action, target, detail) =>
  q('INSERT INTO audit_log(user_id, action, target, detail) VALUES ($1,$2,$3,$4)', [userId || null, action, target || null, detail ? JSON.stringify(detail) : null]).catch(e => app.log.error(e));
const bad = (reply, code, msg) => reply.code(code).send({ error: msg });
const validPassword = p => typeof p === 'string' && p.length >= 10;
const cleanEmail = e => String(e || '').trim().toLowerCase();

// Every state-changing request must carry this header. Browsers can't add it cross-site without CORS, which we don't allow.
app.addHook('onRequest', async (req, reply) => {
  if (req.url.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers['x-requested-with'] !== 'resume-analyser') {
    return bad(reply, 403, 'Missing request header.');
  }
});

async function loadUser(req) {
  const tok = req.cookies[COOKIE];
  if (!tok) return null;
  const r = await q(`SELECT u.id, u.email, u.name, u.role, u.must_change_password FROM sessions s JOIN users u ON u.id = s.user_id
                     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`, [sha256(tok)]);
  return r.rows[0] || null;
}
// guard(roles) → preHandler that requires a signed-in user with one of the roles
const guard = (...roles) => async (req, reply) => {
  req.user = await loadUser(req);
  if (!req.user) return bad(reply, 401, 'Please sign in.');
  if (roles.length && !roles.includes(req.user.role)) return bad(reply, 403, 'You do not have access to this.');
  if (req.user.must_change_password && !req.url.startsWith('/api/auth/')) return bad(reply, 403, 'Please set a new password first.');
};
const ANY = guard(), STAFF = guard('admin', 'recruiter'), ADMIN = guard('admin');

// ---------- auth ----------
app.post('/api/auth/login', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
  const email = cleanEmail(req.body?.email), password = String(req.body?.password || '');
  const r = await q('SELECT * FROM users WHERE email = $1', [email]);
  const u = r.rows[0];
  // compare even when the user doesn't exist, so timing doesn't reveal which emails have accounts
  const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok || !u.active) { await audit(u?.id, 'login_failed', email); return bad(reply, 401, 'Email or password is incorrect.'); }
  const tok = crypto.randomBytes(32).toString('base64url');
  await q(`INSERT INTO sessions(token_hash, user_id, expires_at) VALUES ($1, $2, now() + ($3 || ' hours')::interval)`, [sha256(tok), u.id, String(SESSION_HOURS)]);
  await q('UPDATE users SET last_login = now() WHERE id = $1', [u.id]);
  await audit(u.id, 'login');
  reply.setCookie(COOKIE, tok, { path: '/', httpOnly: true, sameSite: 'strict', secure: PROD, maxAge: SESSION_HOURS * 3600 });
  return { user: { email: u.email, name: u.name, role: u.role, mustChangePassword: u.must_change_password } };
});

app.post('/api/auth/logout', async (req, reply) => {
  const tok = req.cookies[COOKIE];
  if (tok) await q('DELETE FROM sessions WHERE token_hash = $1', [sha256(tok)]);
  reply.clearCookie(COOKIE, { path: '/' });
  return { ok: true };
});

app.get('/api/me', { preHandler: ANY }, async req => ({ user: { email: req.user.email, name: req.user.name, role: req.user.role, mustChangePassword: req.user.must_change_password } }));

app.post('/api/auth/password', { preHandler: ANY, config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
  const { current, next } = req.body || {};
  if (!validPassword(next)) return bad(reply, 400, 'New password must be at least 10 characters.');
  const r = await q('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!(await bcrypt.compare(String(current || ''), r.rows[0].password_hash))) return bad(reply, 400, 'Current password is incorrect.');
  await q('UPDATE users SET password_hash = $1, must_change_password = FALSE WHERE id = $2', [await bcrypt.hash(next, 12), req.user.id]);
  // sign out other devices
  await q('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [req.user.id, sha256(req.cookies[COOKIE])]);
  await audit(req.user.id, 'password_changed');
  return { ok: true };
});

// ---------- profiles ----------
// Viewers (e.g. hiring managers) never receive names or file names: blind mode is enforced here, not only in the page.
function shape(row, role) {
  const d = { ...row.data, id: row.code, source: row.source, uploadedAt: row.created_at, file: row.file_name };
  if (role === 'viewer') { delete d.name; delete d.file; }
  return d;
}

app.get('/api/profiles', { preHandler: ANY }, async req => {
  const r = await q('SELECT code, source, data, file_name, created_at FROM profiles ORDER BY id');
  return { profiles: r.rows.map(row => shape(row, req.user.role)) };
});

app.post('/api/resumes', { preHandler: STAFF }, async (req, reply) => {
  const results = [];
  for await (const part of req.files()) {
    const name = path.basename(part.filename || 'resume').slice(0, 200);
    let buf;
    try { buf = await part.toBuffer(); }
    catch { results.push({ file: name, status: 'error', error: `Larger than ${MAX_FILE_MB} MB.` }); continue; }
    const hash = sha256(buf);
    const dup = await q('SELECT code FROM profiles WHERE file_hash = $1', [hash]);
    if (dup.rowCount) { results.push({ file: name, status: 'duplicate', id: dup.rows[0].code }); continue; }
    try {
      const seq = await q("SELECT nextval('profile_code_seq') AS n");
      const code = 'R-' + String(seq.rows[0].n).padStart(4, '0');
      const { kind, profile } = await parseFile(name, buf, { id: code, file: name });
      // flag a likely repeat applicant (same name and title) without blocking the upload
      const same = profile.name ? await q(`SELECT code FROM profiles WHERE lower(data->>'name') = lower($1) AND lower(data->>'title') = lower($2) LIMIT 1`, [profile.name, profile.title || '']) : { rowCount: 0 };
      await q(`INSERT INTO profiles(code, source, data, file_name, file_type, file_hash, file_bytes, uploaded_by) VALUES ($1,'upload',$2,$3,$4,$5,$6,$7)`,
        [code, JSON.stringify(profile), name, kind, hash, buf, req.user.id]);
      results.push({ file: name, status: 'added', id: code, possibleDuplicateOf: same.rowCount ? same.rows[0].code : undefined });
    } catch (e) {
      results.push({ file: name, status: 'error', error: e.message && e.message.length < 120 ? e.message : 'Could not read this file.' });
    }
  }
  const added = results.filter(r => r.status === 'added').map(r => r.id);
  if (added.length) await audit(req.user.id, 'upload', added.join(','), { count: added.length });
  return { results };
});

app.get('/api/profiles/:code/file', { preHandler: STAFF }, async (req, reply) => {
  const r = await q('SELECT file_name, file_type, file_bytes FROM profiles WHERE code = $1', [req.params.code]);
  const row = r.rows[0];
  if (!row || !row.file_bytes) return bad(reply, 404, 'No original file stored for this profile.');
  await audit(req.user.id, 'download_file', req.params.code);
  const type = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', txt: 'text/plain; charset=utf-8' }[row.file_type] || 'application/octet-stream';
  reply.header('Content-Type', type).header('Content-Disposition', `attachment; filename="${row.file_name.replace(/[^\w.\- ]/g, '_')}"`).header('Cache-Control', 'no-store');
  return reply.send(row.file_bytes);
});

app.delete('/api/profiles/:code', { preHandler: STAFF }, async (req, reply) => {
  const r = await q('DELETE FROM profiles WHERE code = $1 RETURNING code', [req.params.code]);
  if (!r.rowCount) return bad(reply, 404, 'Profile not found.');
  await audit(req.user.id, 'delete_profile', req.params.code);
  return { ok: true };
});

app.delete('/api/samples', { preHandler: ADMIN }, async req => {
  const r = await q("DELETE FROM profiles WHERE source = 'sample'");
  await audit(req.user.id, 'delete_samples', null, { count: r.rowCount });
  return { deleted: r.rowCount };
});

// ---------- openings ----------
const openingOut = r => ({ id: r.id, title: r.title, jdText: r.jd_text, requirements: r.requirements, status: r.status, updatedAt: r.updated_at });
function checkOpening(b) {
  if (!b || typeof b.title !== 'string' || !b.title.trim() || typeof b.jdText !== 'string' || typeof b.requirements !== 'object') return 'Title, job description and requirements are required.';
  if (b.title.length > 200 || b.jdText.length > 30000) return 'Title or job description is too long.';
  return null;
}
app.get('/api/openings', { preHandler: ANY }, async () => {
  const r = await q('SELECT * FROM openings ORDER BY status, updated_at DESC');
  return { openings: r.rows.map(openingOut) };
});
app.post('/api/openings', { preHandler: STAFF }, async (req, reply) => {
  const err = checkOpening(req.body); if (err) return bad(reply, 400, err);
  const r = await q('INSERT INTO openings(title, jd_text, requirements, created_by) VALUES ($1,$2,$3,$4) RETURNING *', [req.body.title.trim(), req.body.jdText, JSON.stringify(req.body.requirements), req.user.id]);
  await audit(req.user.id, 'opening_create', String(r.rows[0].id));
  return { opening: openingOut(r.rows[0]) };
});
app.put('/api/openings/:id', { preHandler: STAFF }, async (req, reply) => {
  const err = checkOpening(req.body); if (err) return bad(reply, 400, err);
  const status = req.body.status === 'closed' ? 'closed' : 'open';
  const r = await q('UPDATE openings SET title=$1, jd_text=$2, requirements=$3, status=$4, updated_at=now() WHERE id=$5 RETURNING *', [req.body.title.trim(), req.body.jdText, JSON.stringify(req.body.requirements), status, +req.params.id]);
  if (!r.rowCount) return bad(reply, 404, 'Opening not found.');
  await audit(req.user.id, 'opening_update', req.params.id);
  return { opening: openingOut(r.rows[0]) };
});
app.delete('/api/openings/:id', { preHandler: STAFF }, async (req, reply) => {
  const r = await q('DELETE FROM openings WHERE id = $1', [+req.params.id]);
  if (!r.rowCount) return bad(reply, 404, 'Opening not found.');
  await audit(req.user.id, 'opening_delete', req.params.id);
  return { ok: true };
});

// ---------- events from the page (exports) ----------
app.post('/api/events', { preHandler: ANY }, async (req, reply) => {
  const action = String(req.body?.action || '');
  if (!['export_shortlist'].includes(action)) return bad(reply, 400, 'Unknown event.');
  await audit(req.user.id, action, String(req.body?.target || '').slice(0, 200), { count: +req.body?.count || 0 });
  return { ok: true };
});

// ---------- users (admin) ----------
const userOut = u => ({ id: u.id, email: u.email, name: u.name, role: u.role, active: u.active, lastLogin: u.last_login, createdAt: u.created_at });
app.get('/api/users', { preHandler: ADMIN }, async () => ({ users: (await q('SELECT * FROM users ORDER BY active DESC, name')).rows.map(userOut) }));
app.post('/api/users', { preHandler: ADMIN }, async (req, reply) => {
  const email = cleanEmail(req.body?.email), name = String(req.body?.name || '').trim().slice(0, 100), role = req.body?.role, password = req.body?.password;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(reply, 400, 'Enter a valid email.');
  if (!ROLES.includes(role)) return bad(reply, 400, 'Choose a role.');
  if (!validPassword(password)) return bad(reply, 400, 'Temporary password must be at least 10 characters.');
  try {
    const r = await q('INSERT INTO users(email, name, password_hash, role, must_change_password) VALUES ($1,$2,$3,$4,TRUE) RETURNING *', [email, name, await bcrypt.hash(password, 12), role]);
    await audit(req.user.id, 'user_create', email, { role });
    return { user: userOut(r.rows[0]) };
  } catch (e) { if (e.code === '23505') return bad(reply, 400, 'A user with this email already exists.'); throw e; }
});
app.patch('/api/users/:id', { preHandler: ADMIN }, async (req, reply) => {
  const id = +req.params.id, b = req.body || {};
  if (id === req.user.id && (b.active === false || (b.role && b.role !== 'admin'))) return bad(reply, 400, 'You cannot remove your own admin access.');
  const sets = [], vals = [];
  if (b.role !== undefined) { if (!ROLES.includes(b.role)) return bad(reply, 400, 'Invalid role.'); vals.push(b.role); sets.push(`role = $${vals.length}`); }
  if (b.active !== undefined) { vals.push(!!b.active); sets.push(`active = $${vals.length}`); }
  if (b.password !== undefined) { if (!validPassword(b.password)) return bad(reply, 400, 'Temporary password must be at least 10 characters.'); vals.push(await bcrypt.hash(b.password, 12)); sets.push(`password_hash = $${vals.length}`, 'must_change_password = TRUE'); }
  if (!sets.length) return bad(reply, 400, 'Nothing to change.');
  vals.push(id);
  const r = await q(`UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  if (!r.rowCount) return bad(reply, 404, 'User not found.');
  if (b.active === false || b.password !== undefined || b.role !== undefined) await q('DELETE FROM sessions WHERE user_id = $1', [id]);
  await audit(req.user.id, 'user_update', r.rows[0].email, { role: b.role, active: b.active, passwordReset: b.password !== undefined });
  return { user: userOut(r.rows[0]) };
});
app.get('/api/audit', { preHandler: ADMIN }, async () => {
  const r = await q(`SELECT a.at, a.action, a.target, a.detail, u.email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.at DESC LIMIT 200`);
  return { events: r.rows };
});

// ---------- health ----------
app.get('/healthz', async (req, reply) => {
  try { await q('SELECT 1'); return { ok: true }; } catch { return bad(reply, 503, 'database unavailable'); }
});

app.setErrorHandler((err, req, reply) => {
  if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
  req.log.error(err);
  reply.code(500).send({ error: 'Something went wrong. Please try again.' });
});

// ---------- start-up ----------
async function bootstrap() {
  await migrate();
  const users = await q('SELECT count(*)::int AS n FROM users');
  if (!users.rows[0].n) {
    const email = cleanEmail(process.env.ADMIN_EMAIL), pw = process.env.ADMIN_PASSWORD;
    if (email && validPassword(pw)) {
      await q('INSERT INTO users(email, name, password_hash, role, must_change_password) VALUES ($1,$2,$3,$4,TRUE)', [email, 'Administrator', await bcrypt.hash(pw, 12), 'admin']);
      console.log('Created first admin account for', email);
    } else console.warn('No users yet: set ADMIN_EMAIL and ADMIN_PASSWORD (10+ characters) and restart.');
  }
  if (process.env.SEED_SAMPLES === 'true') {
    const bank = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed', 'bank.json'), 'utf8'));
    let n = 0;
    for (const p of bank) {
      const r = await q(`INSERT INTO profiles(code, source, data, file_name, file_type, file_hash) VALUES ($1,'sample',$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [p.id, JSON.stringify(p), p.file, p.file.split('.').pop(), 'sample:' + p.id]);
      n += r.rowCount;
    }
    if (n) console.log(`Loaded ${n} sample profiles.`);
  }
}

async function housekeeping() {
  try {
    await q('DELETE FROM sessions WHERE expires_at < now()');
    if (RETENTION_DAYS > 0) {
      const r = await q(`DELETE FROM profiles WHERE source = 'upload' AND created_at < now() - ($1 || ' days')::interval`, [String(RETENTION_DAYS)]);
      if (r.rowCount) await audit(null, 'retention_delete', null, { count: r.rowCount, days: RETENTION_DAYS });
    }
  } catch (e) { app.log.error(e); }
}

bootstrap()
  .then(() => app.listen({ port: PORT, host: '0.0.0.0' }))
  .then(() => { console.log(`Resume analyser listening on port ${PORT}`); housekeeping(); setInterval(housekeeping, 6 * 3600 * 1000).unref(); })
  .catch(e => { console.error(e); process.exit(1); });

const stop = async () => { await app.close(); await pool.end(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
