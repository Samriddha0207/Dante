import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest, isWorkspaceUploadPath, parseWordPressPage, seedState } from '../server.mjs';

function blankPdf() {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>\nendobj\n',
    '4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n'
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) { offsets.push(Buffer.byteLength(pdf)); pdf += object; }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}

async function request(path, body, adapter) {
  const payload = JSON.stringify(body);
  const req = { method: 'POST', url: path, headers: { host: 'localhost' }, async *[Symbol.asyncIterator]() { yield payload; } };
  let status = 200, text = '';
  const res = { writeHead(code) { status = code; return this; }, end(value = '') { text = String(value); } };
  await handleRequest(req, res, adapter);
  return { status, body: JSON.parse(text) };
}

test('private uploads stay inside their workspace and designated bucket folders', () => {
  assert.equal(isWorkspaceUploadPath('workspace-a/policies/file-1/policy.pdf', 'workspace-a', 'policies'), true);
  assert.equal(isWorkspaceUploadPath('workspace-b/policies/file-1/policy.pdf', 'workspace-a', 'policies'), false);
  assert.equal(isWorkspaceUploadPath('workspace-a/logos/file-1/logo.png', 'workspace-a', 'policies'), false);
  assert.equal(isWorkspaceUploadPath('workspace-a/policies/../private.pdf', 'workspace-a', 'policies'), false);
  assert.equal(isWorkspaceUploadPath('workspace-a/other/file.pdf', 'workspace-a', 'other'), false);
});

test('document ingestion reads the private object and removes it when OCR needs consent', async () => {
  const removed = [];
  const path = 'workspace-test/policies/upload-1/guideline.pdf';
  const adapter = {
    role: 'admin', actor: 'reviewer@example.org', workspaceId: 'workspace-test',
    load: async () => seedState(), save: async () => {},
    service: { storage: { from: () => ({
      async download(requestedPath) { assert.equal(requestedPath, path); return { data: new Blob([blankPdf()]), error: null }; },
      async remove(paths) { removed.push(...paths); return { error: null }; }
    }) } }
  };
  const result = await request('/api/documents/ingest', { name: 'guideline.pdf', storagePath: path, language: 'en', ocrConsent: false }, adapter);
  assert.equal(result.status, 409);
  assert.match(result.body.error, /has not been sent to Gemini/);
  assert.deepEqual(removed, [path]);
});

test('unavailable Gemini cleans up an uploaded image rather than leaving an orphan', async t => {
  const previousKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  t.after(() => { if (previousKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previousKey; });
  const removed = [];
  const path = 'workspace-test/images/upload-2/campaign.png';
  const adapter = {
    role: 'admin', actor: 'reviewer@example.org', workspaceId: 'workspace-test',
    load: async () => seedState(), save: async () => {},
    service: { storage: { from: () => ({ async remove(paths) { removed.push(...paths); return { error: null }; } }) } }
  };
  const result = await request('/api/images/review', { name: 'campaign.png', storagePath: path, mimeType: 'image/png', aiConsent: true }, adapter);
  assert.equal(result.status, 503);
  assert.deepEqual(removed, [path]);
});

test('WordPress page parsing accepts only published public records and strips markup', () => {
  const page = parseWordPressPage({
    id: 42,
    type: 'page',
    status: 'publish',
    link: 'https://example.org/pricing/',
    title: { rendered: 'Pricing &amp; Plans' },
    content: { rendered: '<p>Our Pro plan has <strong>100 GB</strong> storage.</p><script>bad()</script>' }
  });
  assert.equal(page.title, 'Pricing & Plans');
  assert.match(page.text, /100 GB storage/);
  assert.doesNotMatch(page.text, /bad\(\)/);
  assert.equal(page.sourceUrl, 'https://example.org/pricing/');
  assert.throws(() => parseWordPressPage({ id: 43, type: 'page', status: 'draft', link: 'https://example.org/draft/', title: { rendered: 'Draft' }, content: { rendered: '<p>Not public content</p>' } }), /published WordPress/);
  assert.throws(() => parseWordPressPage({ id: 43, type: 'page', status: 'publish', link: 'http://example.org/', title: { rendered: 'Title' }, content: { rendered: '<p>Some text that is long enough to check safely.</p>' } }), /public HTTPS/);
});
