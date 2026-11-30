import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openAccounts} from './accounts.mjs';

const env = {BUSTRACKR_EMAIL_KEY: Buffer.alloc(32, 7).toString('base64')};

test('member emails are sealed at rest, including rows written before sealing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bustrackr-privacy-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'accounts.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE members (email TEXT PRIMARY KEY, approved_at TEXT NOT NULL, invited_at TEXT);
    CREATE TABLE sessions (hash TEXT PRIMARY KEY, email TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    INSERT INTO members VALUES ('old@example.com', '2026-11-10T00:00:00Z', NULL);`);
  legacy.close();

  const accounts = openAccounts(path, {env});
  accounts.approve('new@example.com');
  const session = accounts.signIn(accounts.issueLoginToken('old@example.com'));
  assert.equal(accounts.sessionEmail(session), 'old@example.com');
  assert.deepEqual(accounts.members().map(m => m.email), ['old@example.com', 'new@example.com']);
  accounts.close();

  const bytes = await readFile(path);
  assert(!bytes.includes('example.com'), 'no plaintext email in the database file');
  assert.throws(() => openAccounts(path, {env: {BUSTRACKR_EMAIL_KEY: Buffer.alloc(32, 8).toString('base64')}}), /does not open existing/);
  assert.throws(() => openAccounts(path, {env: {}}), /BUSTRACKR_EMAIL_KEY/);
});
