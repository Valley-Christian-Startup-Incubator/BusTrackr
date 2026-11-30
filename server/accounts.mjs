import {DatabaseSync} from 'node:sqlite';
import {createHash, randomBytes} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {z} from 'zod';
import {boundedText} from './resend.mjs';
import {renderEmail} from './email.mjs';
import {requestLimiter} from './notifications.mjs';
import {emailHash, emailKey, isSealed, seal, unseal} from './privacy.mjs';

const schema = `
CREATE TABLE IF NOT EXISTS members (email TEXT PRIMARY KEY, approved_at TEXT NOT NULL, invited_at TEXT);
CREATE TABLE IF NOT EXISTS login_tokens (hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, email TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, email_h TEXT NOT NULL, public_key BLOB NOT NULL, counter INTEGER NOT NULL,
  transports TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT);`;
// email columns hold AES-GCM ciphertext ("e1:"); email_h holds the keyed HMAC ("h1:") used for every lookup and join.
const sealedSchema = `
CREATE UNIQUE INDEX IF NOT EXISTS members_email_h ON members (email_h);
CREATE INDEX IF NOT EXISTS login_tokens_email_h ON login_tokens (email_h);
CREATE INDEX IF NOT EXISTS sessions_email_h ON sessions (email_h);`;
const sealedTables = ['members', 'login_tokens', 'sessions'];

// One-time, idempotent: add email_h, seal plaintext emails, then rewrite the file so no plaintext stays in free pages or the WAL.
export function migrateSealed(db, keys) {
  let changed = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const t of sealedTables) {
      if (!db.prepare(`SELECT 1 FROM pragma_table_info('${t}') WHERE name = 'email_h'`).get()) db.exec(`ALTER TABLE ${t} ADD COLUMN email_h TEXT`);
      const update = db.prepare(`UPDATE ${t} SET email = ?, email_h = ? WHERE rowid = ?`);
      for (const row of db.prepare(`SELECT rowid AS r, email, email_h FROM ${t}`).all()) {
        const plain = unseal(keys, row.email);
        if (plain === null) throw new Error(`BUSTRACKR_EMAIL_KEY does not open existing ${t} rows. Refusing to start; restore the key that sealed them.`);
        if (isSealed(row.email) && row.email_h) continue;
        update.run(seal(keys, plain), emailHash(keys, plain), row.r);
        changed++;
      }
    }
    db.exec(sealedSchema);
    db.exec('COMMIT');
  } catch (error) {db.exec('ROLLBACK'); throw error;}
  if (changed) {db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.exec('VACUUM'); db.exec('PRAGMA wal_checkpoint(TRUNCATE)');}
  return changed;
}
const signInMinutes = 15;
// Sessions last until sign-out or removal from the pilot. Browsers cap a cookie at 400 days, so each visit renews it.
const cookieSeconds = 400 * 86_400;
export const sessionCookie = (value, maxAge = cookieSeconds) => `bt_session=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
export const sessionToken = req => req.headers.cookie?.match(/(?:^|;\s*)bt_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1] ?? null;
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
const hash = token => createHash('sha256').update(token).digest('hex');
const token = () => randomBytes(32).toString('base64url');
export const accountsPath = env => join(dirname(env.ALERT_STATE_FILE || '.data/alerts.json'), 'accounts.sqlite');
export const pilotSiteUrl = env => new URL(env.PILOT_SITE_URL || 'https://bustrackr.valleychristianai.com');
export function verifyLink(siteUrl, login) {
  const url = new URL('/api/session/verify', siteUrl);
  url.searchParams.set('token', login);
  return url.href;
}

export function openAccounts(path, {now = () => new Date(), env = process.env} = {}) {
  const keys = emailKey(env); // throws without the key, before the database is touched
  mkdirSync(dirname(path), {recursive: true});
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON; ${schema}`);
  migrateSealed(db, keys);
  const h = email => emailHash(keys, email);
  const open = v => unseal(keys, v) ?? '(hidden)';
  function createSession(emailH, sealed) {
    const session = token();
    db.prepare("INSERT INTO sessions (hash, email_h, email, created_at, expires_at) VALUES (?, ?, ?, ?, 'never')").run(hash(session), emailH, sealed, now().toISOString());
    return session;
  }
  const passkey = row => row && {id: row.id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: JSON.parse(row.transports)};
  const later = ms => new Date(now().getTime() + ms).toISOString();
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {const result = work(); db.exec('COMMIT'); return result;} catch (error) {db.exec('ROLLBACK'); throw error;}
  }
  return {
    approve(email) {
      db.prepare('INSERT OR IGNORE INTO members (email_h, email, approved_at) VALUES (?, ?, ?)').run(h(email), seal(keys, email), now().toISOString());
      return db.prepare('SELECT approved_at AS approvedAt, invited_at AS invitedAt FROM members WHERE email_h = ?').get(h(email));
    },
    markInvited: email => {db.prepare('UPDATE members SET invited_at = ? WHERE email_h = ?').run(now().toISOString(), h(email));},
    members: () => db.prepare(`SELECT email, approved_at AS approvedAt, invited_at AS invitedAt,
      (SELECT count(*) FROM sessions WHERE sessions.email_h = members.email_h) AS sessions,
      (SELECT count(*) FROM passkeys WHERE passkeys.email_h = members.email_h) AS passkeys FROM members ORDER BY approved_at`).all()
      .map(row => ({...row, email: open(row.email)})),
    remove: email => transaction(() => {
      db.prepare('DELETE FROM passkeys WHERE email_h = ?').run(h(email));
      db.prepare('DELETE FROM sessions WHERE email_h = ?').run(h(email));
      db.prepare('DELETE FROM login_tokens WHERE email_h = ?').run(h(email));
      return db.prepare('DELETE FROM members WHERE email_h = ?').run(h(email)).changes === 1;
    }),
    isMember: email => Boolean(db.prepare('SELECT 1 FROM members WHERE email_h = ?').get(h(email))),
    issueLoginToken(email, ms = signInMinutes * 60_000) {
      const login = token();
      db.prepare('DELETE FROM login_tokens WHERE expires_at <= ?').run(now().toISOString());
      db.prepare('INSERT INTO login_tokens (hash, email_h, email, expires_at) VALUES (?, ?, ?, ?)').run(hash(login), h(email), seal(keys, email), later(ms));
      return login;
    },
    // The token is marked used and the session created together, so a double-clicked link yields one session.
    signIn: login => transaction(() => {
      const at = now().toISOString();
      const row = db.prepare(`UPDATE login_tokens SET used_at = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ?
        AND email_h IN (SELECT email_h FROM members) RETURNING email_h, email`).get(at, hash(login), at);
      return row ? createSession(row.email_h, seal(keys, open(row.email))) : null;
    }),
    sessionEmail: session => {
      const row = db.prepare('SELECT members.email AS email FROM sessions JOIN members USING (email_h) WHERE hash = ?').get(hash(session));
      return row ? open(row.email) : null;
    },
    addPasskey({id, email, publicKey, counter, transports = []}) {
      db.prepare('INSERT INTO passkeys (id, email_h, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, h(email), publicKey, counter, JSON.stringify(transports), now().toISOString());
    },
    passkeysFor: email => db.prepare('SELECT * FROM passkeys WHERE email_h = ? ORDER BY created_at').all(h(email)).map(passkey),
    passkey: id => passkey(db.prepare('SELECT passkeys.* FROM passkeys JOIN members USING (email_h) WHERE id = ?').get(id)),
    // The counter and session are written together so a replayed assertion can't slip between them.
    signInWithPasskey: (id, counter) => transaction(() => {
      const row = db.prepare(`UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND email_h IN (SELECT email_h FROM members)
        RETURNING email_h, (SELECT email FROM members WHERE members.email_h = passkeys.email_h) AS email`).get(counter, now().toISOString(), id);
      return row ? {email: open(row.email), session: createSession(row.email_h, seal(keys, open(row.email)))} : null;
    }),
    signOut: session => {db.prepare('DELETE FROM sessions WHERE hash = ?').run(hash(session));},
    close: () => db.close(),
  };
}

export function sessionRoutes({accounts, mailer, siteUrl, sample = false, allowedOrigins = [], now = Date.now}) {
  const allow = requestLimiter({max: 5, windowMs: 600_000, now});
  return async (req, res) => {
    const {pathname, searchParams} = new URL(req.url, 'http://localhost');
    if (pathname !== '/api/session' && !pathname.startsWith('/api/session/')) return false;
    const respond = (status, body, headers = {}) => {res.writeHead(status, headers); res.end(body === undefined ? undefined : JSON.stringify(body)); return true;};
    const session = sessionToken(req);
    if (req.method === 'GET' && pathname === '/api/session') {
      if (sample) return respond(200, {email: null, sample: true});
      if (!accounts) return respond(503, {error: 'Sign-in is unavailable right now.'});
      const email = session && accounts.sessionEmail(session);
      return email ? respond(200, {email}, {'Set-Cookie': sessionCookie(session)}) : respond(401, {error: 'Not signed in'});
    }
    if (req.method === 'GET' && pathname === '/api/session/verify') {
      const login = searchParams.get('token');
      const signedIn = accounts && login && accounts.signIn(login);
      if (!signedIn) return respond(303, undefined, {Location: '/signin?error=expired'});
      return respond(303, undefined, {Location: '/signin?signedin=1', 'Set-Cookie': sessionCookie(signedIn)});
    }
    if (req.method !== 'POST' || !['/api/session/link', '/api/session/logout'].includes(pathname)) return respond(404, {error: 'Not found'});
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return respond(403, {error: 'Origin is not allowed'});
    if (pathname === '/api/session/logout') {
      if (session) accounts?.signOut(session);
      return respond(200, {signedOut: true}, {'Set-Cookie': sessionCookie('', 0)});
    }
    if (!allow(req)) return respond(429, {error: 'Too many sign-in requests from this network. Try again later.'});
    if (!req.headers['content-type']?.startsWith('application/json')) return respond(415, {error: 'Use application/json'});
    let email;
    try {email = emailSchema.parse(JSON.parse(await boundedText(req, 4000)).email);}
    catch {return respond(400, {error: 'Enter a valid email address.'});}
    if (!accounts || !mailer) return respond(503, {error: 'Sign-in is unavailable right now.'});
    if (!accounts.isMember(email)) return respond(404, {error: "That email isn't in the pilot yet. Join the waitlist and we'll email you when there's a spot."});
    try {await mailer(email, signInEmail(verifyLink(siteUrl, accounts.issueLoginToken(email))));}
    catch {return respond(503, {error: "We couldn't send the email right now. Try again in a minute."});}
    return respond(200, {sent: true});
  };
}

const signInEmail = url => renderEmail({
  subject: 'Your BusTrackr sign-in link',
  paragraphs: [
    `Tap the button to sign in to BusTrackr. The link works once and expires in ${signInMinutes} minutes.`,
    "Didn't ask for this? Ignore this email and nothing happens.",
  ],
  button: {label: 'Sign in to BusTrackr', url},
});
