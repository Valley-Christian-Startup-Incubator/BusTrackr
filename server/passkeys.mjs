import {createHash} from 'node:crypto';
import {generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse} from '@simplewebauthn/server';
import {boundedText} from './resend.mjs';
import {requestLimiter} from './notifications.mjs';
import {sessionCookie, sessionToken} from './accounts.mjs';

const challengeMs = 5 * 60_000;

// Challenges live in memory: a worker restart only means a person taps the passkey button again.
function challenges(now) {
  const pending = new Map();
  return {
    issue(challenge, entry) {
      for (const [key, value] of pending) if (value.expiresAt <= now()) pending.delete(key);
      pending.set(challenge, {...entry, expiresAt: now() + challengeMs});
    },
    take(challenge, purpose, email = null) {
      const entry = pending.get(challenge);
      pending.delete(challenge);
      return Boolean(entry && entry.purpose === purpose && entry.email === email && entry.expiresAt > now());
    },
  };
}

export function passkeyRoutes({accounts, siteUrl, allowedOrigins = [], now = Date.now}) {
  const rpID = siteUrl.hostname;
  const expectedOrigin = siteUrl.origin;
  const pending = challenges(now);
  const allow = requestLimiter({max: 30, windowMs: 600_000, now});
  return async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    if (!pathname.startsWith('/api/session/passkey/')) return false;
    const respond = (status, body, headers = {}) => {res.writeHead(status, headers); res.end(JSON.stringify(body)); return true;};
    if (req.method !== 'POST') return respond(404, {error: 'Not found'});
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return respond(403, {error: 'Origin is not allowed'});
    if (!accounts) return respond(503, {error: 'Sign-in is unavailable right now.'});
    if (!allow(req)) return respond(429, {error: 'Too many passkey attempts from this network. Try again later.'});
    let body;
    try {body = JSON.parse(await boundedText(req, 20_000) || '{}');}
    catch {return respond(400, {error: 'Invalid request'});}
    const session = sessionToken(req);
    const email = session && accounts.sessionEmail(session);

    if (pathname === '/api/session/passkey/register-options') {
      if (!email) return respond(401, {error: 'Sign in with your email link first, then add a passkey.'});
      const options = await generateRegistrationOptions({
        rpName: 'BusTrackr', rpID, userName: email,
        userID: createHash('sha256').update(email).digest().subarray(0, 16),
        attestationType: 'none',
        authenticatorSelection: {residentKey: 'required', userVerification: 'preferred'},
        excludeCredentials: accounts.passkeysFor(email).map(({id, transports}) => ({id, transports})),
      });
      pending.issue(options.challenge, {purpose: 'register', email});
      return respond(200, options);
    }
    if (pathname === '/api/session/passkey/register') {
      if (!email) return respond(401, {error: 'Your session ended. Sign in again, then add a passkey.'});
      try {
        const {verified, registrationInfo} = await verifyRegistrationResponse({
          response: body, expectedChallenge: challenge => pending.take(challenge, 'register', email),
          expectedOrigin, expectedRPID: rpID, requireUserVerification: false,
        });
        if (!verified) throw new Error('unverified');
        const {credential} = registrationInfo;
        accounts.addPasskey({id: credential.id, email, publicKey: credential.publicKey, counter: credential.counter, transports: credential.transports});
      } catch {return respond(400, {error: "That passkey couldn't be saved. Try again."});}
      return respond(200, {saved: true});
    }
    if (pathname === '/api/session/passkey/login-options') {
      const options = await generateAuthenticationOptions({rpID, userVerification: 'preferred'});
      pending.issue(options.challenge, {purpose: 'login', email: null});
      return respond(200, options);
    }
    if (pathname === '/api/session/passkey/login') {
      const credential = typeof body.id === 'string' && accounts.passkey(body.id);
      if (!credential) return respond(401, {error: "This passkey isn't linked to a pilot account. Sign in with your email instead."});
      let signedIn;
      try {
        const {verified, authenticationInfo} = await verifyAuthenticationResponse({
          response: body, expectedChallenge: challenge => pending.take(challenge, 'login'),
          expectedOrigin, expectedRPID: rpID, credential, requireUserVerification: false,
        });
        if (!verified) throw new Error('unverified');
        signedIn = accounts.signInWithPasskey(credential.id, authenticationInfo.newCounter);
      } catch {signedIn = null;}
      if (!signedIn) return respond(401, {error: "That passkey didn't work. Try again or sign in with your email."});
      return respond(200, {email: signedIn.email}, {'Set-Cookie': sessionCookie(signedIn.session)});
    }
    return respond(404, {error: 'Not found'});
  };
}
