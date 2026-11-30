process.env.BUSTRACKR_EMAIL_KEY ??= Buffer.alloc(32, 7).toString('base64');
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash, generateKeyPairSync, randomBytes, sign} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openAccounts, sessionRoutes} from './accounts.mjs';
import {passkeyRoutes} from './passkeys.mjs';

const site = new URL('https://bustrackr.example');
const b64 = bytes => Buffer.from(bytes).toString('base64url');
const sha256 = bytes => createHash('sha256').update(bytes).digest();
function cbor(value) {
  const head = (major, n) => Buffer.from(n < 24 ? [major << 5 | n] : n < 256 ? [major << 5 | 24, n] : [major << 5 | 25, n >> 8, n & 255]);
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])]);
}

// A platform authenticator in software: one ES256 key, "none" attestation.
function authenticator({origin = site.origin, rpID = site.hostname} = {}) {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'P-256'});
  const {x, y} = publicKey.export({format: 'jwk'});
  const id = randomBytes(16);
  let counter = 0;
  const clientData = (type, challenge) => Buffer.from(JSON.stringify({type, challenge, origin, crossOrigin: false}));
  const authData = (flags, extra = Buffer.alloc(0)) => {
    const count = Buffer.alloc(4); count.writeUInt32BE(counter);
    return Buffer.concat([sha256(rpID), Buffer.from([flags]), count, extra]);
  };
  return {
    create(options) {
      const key = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
      const length = Buffer.alloc(2); length.writeUInt16BE(id.length);
      const attestation = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData(0x45, Buffer.concat([Buffer.alloc(16), length, id, key]))]]));
      return {id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {},
        response: {clientDataJSON: b64(clientData('webauthn.create', options.challenge)), attestationObject: b64(attestation), transports: ['internal']}};
    },
    get(options) {
      counter += 1;
      const data = authData(0x05), json = clientData('webauthn.get', options.challenge);
      return {id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {},
        response: {authenticatorData: b64(data), clientDataJSON: b64(json), signature: b64(sign('sha256', Buffer.concat([data, sha256(json)]), privateKey))}};
    },
  };
}

async function pilot(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bustrackr-passkeys-'));
  const accounts = openAccounts(join(dir, 'accounts.sqlite'));
  accounts.approve('rider@example.com');
  const routes = [passkeyRoutes({accounts, siteUrl: site, allowedOrigins: [site.origin]}), sessionRoutes({accounts, siteUrl: site, allowedOrigins: [site.origin]})];
  const server = createServer(async (req, res) => {for (const route of routes) if (await route(req, res)) return; res.writeHead(404); res.end();});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {await new Promise(resolve => server.close(resolve)); accounts.close(); await rm(dir, {recursive: true, force: true});});
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body = {}, cookie) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json', Origin: site.origin, ...(cookie ? {Cookie: cookie} : {})}, body: JSON.stringify(body)});
  const emailSession = `bt_session=${accounts.signIn(accounts.issueLoginToken('rider@example.com'))}`;
  return {accounts, post, emailSession, session: cookie => fetch(base + '/api/session', {headers: {Cookie: cookie}})};
}
async function register(app, device, cookie = app.emailSession) {
  const options = await (await app.post('/api/session/passkey/register-options', {}, cookie)).json();
  return app.post('/api/session/passkey/register', device.create(options), cookie);
}
async function login(app, device) {
  const options = await (await app.post('/api/session/passkey/login-options')).json();
  return app.post('/api/session/passkey/login', device.get(options));
}

test('a signed-in member saves a passkey and later signs in with it alone', async t => {
  const app = await pilot(t);
  const phone = authenticator();
  const saved = await register(app, phone);
  assert.equal(saved.status, 200);
  assert.equal(app.accounts.members()[0].passkeys, 1);

  const signedIn = await login(app, phone);
  assert.equal(signedIn.status, 200);
  assert.deepEqual(await signedIn.json(), {email: 'rider@example.com'});
  const cookie = signedIn.headers.get('set-cookie');
  assert.match(cookie, /^bt_session=[\w-]{43}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=34560000$/);
  assert.equal((await app.session(cookie.split(';')[0])).status, 200);
});

test('a passkey assertion cannot be replayed, forged for another site, or used after removal', async t => {
  const app = await pilot(t);
  const phone = authenticator();
  await register(app, phone);
  const options = await (await app.post('/api/session/passkey/login-options')).json();
  const assertion = phone.get(options);
  assert.equal((await app.post('/api/session/passkey/login', assertion)).status, 200);
  assert.equal((await app.post('/api/session/passkey/login', assertion)).status, 401, 'the challenge works once');

  assert.equal((await login(app, authenticator())).status, 401, 'an unknown passkey is refused');
  const phishing = authenticator({origin: 'https://bustrackr.evil'});
  assert.equal((await register(app, phishing)).status, 400, 'a credential made for another origin is refused');

  app.accounts.remove('rider@example.com');
  assert.equal((await login(app, phone)).status, 401, 'removing a member revokes their passkeys');
});

test('adding a passkey needs a session', async t => {
  const app = await pilot(t);
  assert.equal((await app.post('/api/session/passkey/register-options')).status, 401);
  assert.equal((await register(app, authenticator(), 'bt_session=' + 'x'.repeat(43))).status, 401);
  assert.equal((await app.post('/api/session/passkey/login-options', {})).status, 200, 'anyone may start a passkey sign-in');
});
