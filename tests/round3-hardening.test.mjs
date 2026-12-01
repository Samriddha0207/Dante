import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceStore, WorkspaceWriteConflict } from '../app/lib/workspace-store.mjs';
import { judgeWorkspaceId, readVerifiedSessionId } from '../app/lib/judge-demo.mjs';
import { effectiveMonitorSchedule, geminiAccessMessage, handleRequest, readGeminiJson, seedState } from '../server.mjs';

const sessionA = '9a947bc6-2065-4e8f-9193-301f36f16f91';
const sessionB = 'da947bc6-2065-4e8f-9193-301f36f16f92';

test('judge demo workspace ids are stable per login session and isolated across sessions', () => {
  const userId = 'user-judge';
  const first = judgeWorkspaceId(userId, sessionA);
  assert.equal(first, judgeWorkspaceId(userId, sessionA));
  assert.notEqual(first, judgeWorkspaceId(userId, sessionB));
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

  const tokenPayload = Buffer.from(JSON.stringify({ session_id: sessionA })).toString('base64url');
  assert.equal(readVerifiedSessionId(`header.${tokenPayload}.signature`), sessionA);
  assert.equal(readVerifiedSessionId('not-a-token'), null);
});

test('monitor intervals reflect the actual hosted daily cadence', () => {
  assert.equal(effectiveMonitorSchedule(15, true), 1440);
  assert.equal(effectiveMonitorSchedule(60, true), 1440);
  assert.equal(effectiveMonitorSchedule(15, false), 15);
  assert.equal(effectiveMonitorSchedule(60, false), 60);
  assert.equal(effectiveMonitorSchedule(0, false), 1440);
});

test('Gemini provider errors are translated into safe actionable messages', async () => {
  assert.match(geminiAccessMessage(403, 'PERMISSION_DENIED'), /project access to Gemini/);
  const response = new Response(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'private provider details and secret' } }), { status: 403 });
  await assert.rejects(() => readGeminiJson(response), error => {
    assert.equal(error.statusCode, 502);
    assert.match(error.message, /Check the key’s Generative Language API restriction/);
    assert.doesNotMatch(error.message, /private provider details|secret/);
    return true;
  });
});

test('optimistic workspace save refuses to overwrite a newer shared edit', async () => {
  const row = { state: { content: [{ id: 'original' }] }, updated_at: '2026-11-28T10:00:00.000Z' };
  let updatePayload;
  let expectedRevision;
  const builder = {
    select() { return this; },
    eq(field, value) { if (field === 'updated_at') expectedRevision = value; return this; },
    async maybeSingle() { return { data: { state: row.state, updated_at: row.updated_at }, error: null }; },
    update(value) { updatePayload = value; return this; },
    async selectUpdated() {
      if (expectedRevision !== row.updated_at) return { data: null, error: null };
      Object.assign(row, updatePayload);
      return { data: { updated_at: row.updated_at }, error: null };
    }
  };
  // Keep Supabase's chain shape: update().eq().eq().select().maybeSingle().
  builder.select = function () { return this; };
  builder.maybeSingle = async function () {
    if (updatePayload) return this.selectUpdated();
    return { data: { state: row.state, updated_at: row.updated_at }, error: null };
  };
  const supabase = { from() { return builder; } };
  const store = createWorkspaceStore({ supabase, workspaceId: 'workspace-1', userId: 'user-1' });
  const original = await store.load();
  assert.equal(original.content[0].id, 'original');

  row.state = { content: [{ id: 'newer-edit' }] };
  row.updated_at = '2026-11-28T10:00:01.000Z';
  await assert.rejects(() => store.save({ content: [{ id: 'stale-edit' }] }), WorkspaceWriteConflict);
  assert.equal(row.state.content[0].id, 'newer-edit');
});

test('successful save advances the revision even within the same clock millisecond', async () => {
  const revision = new Date().toISOString();
  const row = { state: { content: [] }, updated_at: revision };
  let updatePayload;
  let expectedRevision;
  const builder = {
    select() { return this; },
    eq(field, value) { if (field === 'updated_at') expectedRevision = value; return this; },
    update(value) { updatePayload = value; return this; },
    async maybeSingle() {
      if (updatePayload) {
        if (expectedRevision !== row.updated_at) return { data: null, error: null };
        Object.assign(row, updatePayload);
        return { data: { updated_at: row.updated_at }, error: null };
      }
      return { data: { state: row.state, updated_at: row.updated_at }, error: null };
    }
  };
  const store = createWorkspaceStore({ supabase: { from() { return builder; } }, workspaceId: 'workspace-1', userId: 'user-1' });
  await store.load();
  const realNow = Date.now;
  Date.now = () => Date.parse(revision);
  try {
    await store.save({ content: [{ id: 'saved' }] });
  } finally {
    Date.now = realNow;
  }
  assert.ok(Date.parse(row.updated_at) > Date.parse(revision));
  assert.equal(row.state.content[0].id, 'saved');
});

test('a write conflict is returned as a recoverable 409 response', async () => {
  const state = seedState();
  const adapter = {
    role: 'admin', actor: 'judge@example.org',
    async load() { return structuredClone(state); },
    async save() { throw new WorkspaceWriteConflict(); }
  };
  const body = JSON.stringify({ title: 'Conflict example', channel: 'Web', sourceId: 'pro-storage', body: 'The Pro plan includes 200 GB of cloud storage.' });
  const req = { method: 'POST', url: '/api/content/analyze', headers: { host: 'localhost' }, async *[Symbol.asyncIterator]() { yield body; } };
  let status = 200;
  let responseText = '';
  const res = { writeHead(code) { status = code; return this; }, end(value = '') { responseText = String(value); } };
  await handleRequest(req, res, adapter);
  assert.equal(status, 409);
  assert.match(JSON.parse(responseText).error, /Refresh the workspace and retry/);
});

test('public judge demo account cannot invite other users', async () => {
  const adapter = {
    role: 'admin', actor: 'textemaildante@gmail.com', demoAccount: true,
    async load() { return seedState(); },
    async save() { assert.fail('A blocked invite must not save workspace state.'); }
  };
  const payload = JSON.stringify({ email: 'someone@example.org', role: 'reviewer' });
  const req = { method: 'POST', url: '/api/workspace/invite', headers: { host: 'localhost' }, async *[Symbol.asyncIterator]() { yield payload; } };
  let status = 200;
  let responseText = '';
  const res = { writeHead(code) { status = code; return this; }, end(value = '') { responseText = String(value); } };
  await handleRequest(req, res, adapter);
  assert.equal(status, 403);
  assert.match(JSON.parse(responseText).error, /cannot invite users/);
});
