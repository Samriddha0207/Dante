import { createClient } from '@supabase/supabase-js';
import { handleRequest } from '../../../../server.mjs';
import { createWorkspaceStore } from '../../../lib/workspace-store.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const PAGE_SIZE = 100;
const WORKSPACE_CONCURRENCY = 8;

async function forEachConcurrent(rows, concurrency, callback) {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
    while (next < rows.length) {
      const index = next++;
      await callback(rows[index]);
    }
  });
  await Promise.all(workers);
}

async function runWorkspace(row, supabase) {
  const adapter = {
    role: 'admin', actor: 'Dante scheduled monitor', userId: row.user_id,
    workspaceId: row.workspace_id, service: supabase, cron: true,
    ...createWorkspaceStore({ supabase, workspaceId: row.workspace_id, userId: row.user_id })
  };
  const req = { method: 'POST', url: '/api/monitors/check-due', headers: { host: 'localhost' }, async *[Symbol.asyncIterator]() { yield '{}'; } };
  let status = 200;
  let responseBody = '';
  const res = { writeHead(code) { status = code; return this; }, end(value = '') { responseBody = String(value); } };
  await handleRequest(req, res, adapter);
  if (status >= 400) return { workspaceId: row.workspace_id, status };
  return { checked: JSON.parse(responseBody || '{}').checked || 0 };
}

export async function GET(request) {
  const secret = process.env.CRON_SECRET;
  const authorization = request.headers.get('authorization') || '';
  if (!secret || authorization !== `Bearer ${secret}`) return Response.json({ error: 'Unauthorized.' }, { status: 401 });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return Response.json({ error: 'Workspace persistence is not configured.' }, { status: 503 });

  const supabase = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  let offset = 0;
  let totalWorkspaces = 0;
  let checked = 0;
  const errors = [];
  while (true) {
    const { data: rows, error } = await supabase.from('dante_workspace_state')
      .select('user_id,workspace_id,state').order('workspace_id').range(offset, offset + PAGE_SIZE - 1);
    if (error) return Response.json({ error: 'Could not load workspaces for scheduled checks.' }, { status: 500 });
    const page = rows || [];
    if (!page.length) break;
    totalWorkspaces += page.length;
    await forEachConcurrent(page, WORKSPACE_CONCURRENCY, async row => {
      if (!(row.state?.monitors || []).some(monitor => !monitor.pending && monitor.approvedHash && Date.parse(monitor.nextCheckAt || 0) <= Date.now())) return;
      try {
        const result = await runWorkspace(row, supabase);
        if (result.status) errors.push(result);
        else checked += result.checked;
      } catch {
        errors.push({ workspaceId: row.workspace_id, status: 500 });
      }
    });
    offset += page.length;
    if (page.length < PAGE_SIZE) break;
  }
  return Response.json({ workspaces: totalWorkspaces, checked, errors }, { headers: { 'Cache-Control': 'no-store' } });
}
