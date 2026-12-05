import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { handleRequest, seedState } from '../server.mjs';

function blankPdf() {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>\nendobj\n',
    '4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n'
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += object;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}

function docxWithDeclaredExpansion(expandedBytes, compressedPayload = Buffer.alloc(0), compression = 0) {
  const name = Buffer.from('word/document.xml');
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(compression, 8);
  local.writeUInt32LE(compressedPayload.length, 18);
  local.writeUInt32LE(compression === 0 ? expandedBytes : 0, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(compression, 10);
  central.writeUInt32LE(compressedPayload.length, 20);
  central.writeUInt32LE(compression === 0 ? expandedBytes : 0, 24);
  central.writeUInt16LE(name.length, 28);
  name.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + compressedPayload.length, 16);
  return Buffer.concat([local, compressedPayload, central, end]);
}

function makeAdapter(state = seedState(), role = 'admin', withStorage = false) {
  let current = structuredClone(state);
  const adapter = {
    role, actor: 'test@example.org', userId: 'user-test', userEmail: 'test@example.org', workspaceId: 'workspace-test',
    async load() { return structuredClone(current); },
    async save(next) { current = structuredClone(next); },
    read() { return structuredClone(current); }
  };
  if (withStorage) {
    adapter.service = { storage: { from: () => ({
      async upload() { return { error: null }; },
      async createSignedUrl() { return { data: { signedUrl: 'https://storage.example/signed-test' }, error: null }; }
    }) } };
  }
  return adapter;
}

async function apiRequest(path, { adapter, body, method = 'POST' }) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = {
    method, url: path, headers: { host: 'localhost' },
    async *[Symbol.asyncIterator]() { if (payload) yield payload; }
  };
  let status = 200;
  let text = '';
  const res = {
    writeHead(code) { status = code; return this; },
    end(value = '') { text = String(value); }
  };
  await handleRequest(req, res, adapter);
  return { status, body: text ? JSON.parse(text) : null };
}

test('exact product-fact conflict is saved with evidence and routed for review', async () => {
  const adapter = makeAdapter();
  const result = await apiRequest('/api/content/analyze', { adapter, body: {
    title: 'Pricing page', channel: 'Website', sourceId: 'pro-storage', language: 'en',
    body: 'The Pro plan includes 200 GB of cloud storage.', aiConsent: false
  } });
  assert.equal(result.status, 201);
  const item = result.body.content.find(row => row.title === 'Pricing page');
  assert.equal(item.status, 'needs_review');
  assert.equal(item.finding.result, 'conflict');
  assert.match(item.finding.evidenceText, /200 GB/);
});

test('content longer than the declared review limit is rejected instead of silently truncated', async () => {
  const adapter = makeAdapter();
  const result = await apiRequest('/api/content/analyze', { adapter, body: {
    title: 'Long draft', channel: 'Website', sourceId: 'pro-storage', language: 'en',
    body: `The Pro plan includes 100 GB of storage. ${'x'.repeat(12001)}`, aiConsent: false
  } });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /12,000 characters/);
  assert.equal(adapter.read().content.length, seedState().content.length);
});

test('scanned-PDF OCR requires consent, preserves page citations, and stays pending approval', async t => {
  const oldKey = process.env.GEMINI_API_KEY;
  const oldFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'test-only-key';
  let geminiCalls = 0;
  globalThis.fetch = async (_url, options) => {
    geminiCalls += 1;
    assert.equal(new URL(_url).searchParams.has('key'), false);
    assert.equal(options.headers['x-goog-api-key'], 'test-only-key');
    const request = JSON.parse(options.body);
    assert.equal(request.generationConfig.temperature, undefined);
    assert.equal(request.contents[0].parts[1].inline_data.mime_type, 'application/pdf');
    return { ok: true, async json() { return { candidates: [{ content: { parts: [{ text: JSON.stringify({ pages: [{ pageNumber: 1, text: 'El contenido debe ser claro para todas las personas.' }] }) }] } }] }; } };
  };
  t.after(() => { globalThis.fetch = oldFetch; if (oldKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = oldKey; });

  const adapter = makeAdapter(seedState(), 'admin', true);
  const data = blankPdf().toString('base64');
  const blocked = await apiRequest('/api/documents/ingest', { adapter, body: { name: 'policy.pdf', data, language: 'es-MX', ocrConsent: false } });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /has not been sent to Gemini/);
  assert.equal(geminiCalls, 0);

  const ingested = await apiRequest('/api/documents/ingest', { adapter, body: { name: 'policy.pdf', data, language: 'es-MX', ocrConsent: true } });
  assert.equal(ingested.status, 201);
  const doc = ingested.body.documents[0];
  assert.equal(doc.ocrUsed, true);
  assert.equal(doc.language, 'es-MX');
  assert.equal(doc.candidates[0].pageNumber, 1);
  assert.equal(doc.candidates[0].quote, 'El contenido debe ser claro para todas las personas.');
  assert.equal(doc.status, 'pending_review');
  assert.match(doc.extractionWarnings[0], /Verify every extracted quote/);
  assert.equal(geminiCalls, 1);

  const opened = await apiRequest('/api/documents/open-original', { adapter, body: { documentId: doc.id } });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.expiresInSeconds, 60);
  assert.match(opened.body.url, /signed-test/);
});

test('DOCX archive expansion is bounded before document extraction', async () => {
  const adapter = makeAdapter();
  const bomb = docxWithDeclaredExpansion(26 * 1024 * 1024);
  const result = await apiRequest('/api/documents/ingest', { adapter, body: {
    name: 'oversized-expansion.docx', data: bomb.toString('base64'), language: 'en'
  } });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /expands beyond the 25 MB processing limit/);
  assert.equal(adapter.read().documents.length, 0);
});

test('DOCX size metadata cannot hide a compressed expansion bomb', async () => {
  const adapter = makeAdapter();
  const compressed = deflateRawSync(Buffer.alloc(26 * 1024 * 1024, 65));
  const bomb = docxWithDeclaredExpansion(0, compressed, 8);
  const result = await apiRequest('/api/documents/ingest', { adapter, body: {
    name: 'underreported-expansion.docx', data: bomb.toString('base64'), language: 'en'
  } });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /expands beyond the 25 MB processing limit/);
  assert.equal(adapter.read().documents.length, 0);
});

test('admin Gemini connection test checks model access then performs one synthetic generation', async t => {
  const oldKey = process.env.GEMINI_API_KEY;
  const oldModel = process.env.GEMINI_MODEL;
  const oldFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'test-only-key';
  process.env.GEMINI_MODEL = 'test-model';
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    if (String(url).endsWith('/models/test-model')) return new Response(JSON.stringify({ supportedGenerationMethods: ['generateContent'] }), { status: 200 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = oldKey;
    if (oldModel === undefined) delete process.env.GEMINI_MODEL; else process.env.GEMINI_MODEL = oldModel;
  });

  const result = await apiRequest('/api/gemini/test', { adapter: makeAdapter(), body: { purpose: 'connection-test' } });
  assert.equal(result.status, 200);
  assert.deepEqual({ configured: result.body.configured, available: result.body.available, model: result.body.model }, { configured: true, available: true, model: 'test-model' });
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(new URL(request.url).searchParams.has('key'), false);
    assert.equal(request.options.headers['x-goog-api-key'], 'test-only-key');
  }
  const prompt = JSON.parse(requests[1].options.body).contents[0].parts[0].text;
  assert.match(prompt, /Dante connection test/);
  assert.doesNotMatch(prompt, /user|workspace|policy|content/i);
});

test('Gemini connection test turns provider 403 into safe actionable status', async t => {
  const oldKey = process.env.GEMINI_API_KEY;
  const oldFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'test-only-key';
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'internal details not for the client' } }), { status: 403 });
  t.after(() => { globalThis.fetch = oldFetch; if (oldKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = oldKey; });

  const result = await apiRequest('/api/gemini/test', { adapter: makeAdapter(), body: {} });
  assert.equal(result.status, 200);
  assert.equal(result.body.available, false);
  assert.match(result.body.message, /project access to Gemini/);
  assert.doesNotMatch(JSON.stringify(result.body), /internal details|test-only-key/);
});

test('image review keeps the Gemini key out of the URL and sends the opted-in image', async t => {
  const oldKey = process.env.GEMINI_API_KEY;
  const oldFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'test-only-key';
  let sentRequest;
  globalThis.fetch = async (url, options) => {
    sentRequest = { url: String(url), options };
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      visibleText: [], logoAssessment: 'No logo reference selected.', contrastWarnings: [], limitations: ['Advisory visual estimate.']
    }) }] } }] }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = oldFetch; if (oldKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = oldKey; });

  const result = await apiRequest('/api/images/review', { adapter: makeAdapter(), body: {
    name: 'test.png', mimeType: 'image/png', data: Buffer.from('12345678').toString('base64'), aiConsent: true
  } });
  assert.equal(result.status, 200);
  assert.equal(result.body.imageReviews[0].method, 'gemini-visual-advisory');
  assert.equal(new URL(sentRequest.url).searchParams.has('key'), false);
  assert.equal(sentRequest.options.headers['x-goog-api-key'], 'test-only-key');
  const parts = JSON.parse(sentRequest.options.body).contents[0].parts;
  assert.ok(parts.some(part => part.inline_data?.mime_type === 'image/png'));
});

test('only an admin can open the private original policy document', async () => {
  const state = seedState();
  state.documents = [{ id: 'doc-private', storagePath: 'workspace-test/policies/doc-private/policy.pdf' }];
  const adapter = makeAdapter(state, 'creator', true);
  const result = await apiRequest('/api/documents/open-original', { adapter, body: { documentId: 'doc-private' } });
  assert.equal(result.status, 403);
});

test('cross-language rule review uses normalized tags and verifies original-script quotes', async t => {
  const oldKey = process.env.GEMINI_API_KEY;
  const oldFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'test-only-key';
  let prompt = '';
  globalThis.fetch = async (_url, options) => {
    prompt = JSON.parse(options.body).contents[0].parts[0].text;
    return { ok: true, async json() { return { candidates: [{ content: { parts: [{ text: JSON.stringify({
      verdict: 'conflict', contentQuote: 'The product must not collect location data.', sourceQuote: 'El producto no debe recopilar datos de ubicación.', rationale: 'The draft removes the source prohibition.', suggestedFix: 'Keep the prohibition.'
    }) }] } }] }; } };
  };
  t.after(() => { globalThis.fetch = oldFetch; if (oldKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = oldKey; });

  const state = seedState();
  state.sources.push({ id: 'rule-es', title: 'Location privacy', language: 'ES-mx', kind: 'rule', guidance: 'El producto no debe recopilar datos de ubicación.', version: 1, status: 'approved' });
  const adapter = makeAdapter(state);
  const result = await apiRequest('/api/content/analyze', { adapter, body: {
    title: 'English privacy notice', channel: 'Website', sourceId: 'rule-es', language: 'en-us',
    body: 'The product must not collect location data.', aiConsent: true
  } });
  assert.equal(result.status, 201);
  const item = result.body.content.find(row => row.title === 'English privacy notice');
  assert.equal(item.language, 'en-US');
  assert.equal(item.status, 'needs_review');
  assert.equal(item.finding.aiVerdict, 'conflict');
  assert.equal(item.finding.sourceEvidence, 'El producto no debe recopilar datos de ubicación.');
  assert.match(prompt, /es-MX/);
  assert.match(prompt, /en-US/);
  assert.match(prompt, /negation, obligation, exceptions, and idioms/);
});

test('persistent workspace reset is blocked even for an admin', async () => {
  const adapter = makeAdapter(seedState(), 'admin', true);
  const result = await apiRequest('/api/reset', { adapter, body: {} });
  assert.equal(result.status, 409);
});

test('review assignment only accepts active reviewer or admin workspace members', async () => {
  const state = seedState();
  state.content[0].status = 'needs_review';
  state.content[0].finding = { type: 'Fact conflict' };
  const adapter = makeAdapter(state);
  adapter.members = [
    { user_id: 'reviewer-1', email: 'reviewer@example.org', role: 'reviewer' },
    { user_id: 'creator-1', email: 'creator@example.org', role: 'creator' }
  ];
  const assigned = await apiRequest('/api/content/assign', { adapter, body: { contentId: state.content[0].id, userId: 'reviewer-1' } });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.body.content[0].assignedReviewerEmail, 'reviewer@example.org');
  const auditCount = assigned.body.audit.length;
  const duplicate = await apiRequest('/api/content/assign', { adapter, body: { contentId: state.content[0].id, userId: 'reviewer-1' } });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.audit.length, auditCount);
  const rejected = await apiRequest('/api/content/assign', { adapter, body: { contentId: state.content[0].id, userId: 'creator-1' } });
  assert.equal(rejected.status, 400);
  const cleared = await apiRequest('/api/content/assign', { adapter, body: { contentId: state.content[0].id, userId: '' } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.content[0].assignedReviewerId, undefined);
});

test('review evaluation accepts workspace labels and reports false positive and miss counts', async () => {
  const adapter = makeAdapter();
  const saved = await apiRequest('/api/evaluation/label', { adapter, body: {
    sourceId: 'pro-storage', text: 'Pro plan includes 250 GB of storage.', expected: 'conflict'
  } });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.evaluationCases[0].expected, 'conflict');
  const summary = await apiRequest('/api/evaluation/summary', { adapter, method: 'GET' });
  assert.equal(summary.status, 200);
  assert.equal(summary.body.savedLabels, 1);
  assert.equal(summary.body.cases, 11);
  assert.equal(summary.body.missedReviewFlags, 2);
  assert.ok(summary.body.matrix.conflict);
  const reviewer = makeAdapter(seedState(), 'reviewer');
  const denied = await apiRequest('/api/evaluation/label', { adapter: reviewer, body: {
    sourceId: 'pro-storage', text: 'Pro plan includes 250 GB of storage.', expected: 'conflict'
  } });
  assert.equal(denied.status, 403);
});

test('only reviewers can create monitors and scheduled jobs require a persistent service adapter', async () => {
  const creator = makeAdapter(seedState(), 'creator');
  const deniedCreate = await apiRequest('/api/monitors/create', { adapter: creator, body: { title: 'Pricing', url: 'https://example.com', sourceId: 'pro-storage' } });
  assert.equal(deniedCreate.status, 403);
  const localAdmin = makeAdapter(seedState(), 'admin');
  const deniedCron = await apiRequest('/api/monitors/check-due', { adapter: localAdmin, body: {} });
  assert.equal(deniedCron.status, 403);
  const scheduledAdapter = makeAdapter(seedState(), 'admin');
  scheduledAdapter.cron = true;
  scheduledAdapter.service = {};
  const emptyRun = await apiRequest('/api/monitors/check-due', { adapter: scheduledAdapter, body: {} });
  assert.equal(emptyRun.status, 200);
  assert.deepEqual(emptyRun.body, { checked: 0, results: [] });
});
