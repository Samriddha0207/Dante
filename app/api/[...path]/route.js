import { createClient } from '@supabase/supabase-js';
import { createHash } from 'node:crypto';
import { handleRequest, seedState } from '../../../server.mjs';
import { JUDGE_DEMO_EMAIL, judgeWorkspaceId, readVerifiedSessionId } from '../../lib/judge-demo.mjs';
import { createWorkspaceStore } from '../../lib/workspace-store.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
// Keep JSON/base64 uploads below Vercel's standard 4.5 MB function payload cap.
const MAX_REQUEST_BYTES = 4_400_000;

async function dispatch(request) {
  const url = new URL(request.url);
  if (url.pathname === '/api/config') {
    return Response.json({
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      geminiModel: process.env.GEMINI_MODEL || 'gemini-3.6-flash',
      supabaseConnected: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY),
      supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
      supabasePublishableKey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || '',
      persistence: process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ? 'supabase-postgres' : 'unconfigured'
    }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > MAX_REQUEST_BYTES) return Response.json({ error: 'Request is too large. File uploads are limited to 3 MB.' }, { status: 413 });

  const token = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return Response.json({ error: 'Sign in to open this workspace.' }, { status: 401 });
  const projectUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!projectUrl || !publishableKey) return Response.json({ error: 'Supabase is not configured for this deployment.' }, { status: 503 });

  const authClient = createClient(projectUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: `Bearer ${token}` } }
  });
  const { data: authData, error: authError } = await authClient.auth.getUser(token);
  if (authError || !authData.user) return Response.json({ error: 'Your session is no longer valid. Sign in again.' }, { status: 401 });
  const userId = authData.user.id;
  if (url.pathname === '/api/workspace/accept' && request.method === 'POST') {
    let body;
    try {
      const bodyBytes = Buffer.from(await request.arrayBuffer());
      if (bodyBytes.length > MAX_REQUEST_BYTES) return Response.json({ error: 'Request is too large.' }, { status: 413 });
      body = JSON.parse(bodyBytes.toString('utf8') || '{}');
    }
    catch { return Response.json({ error: 'Invitation request must contain valid JSON.' }, { status: 400 }); }
    const rawToken = String(body.token || '').trim();
    if (!rawToken || rawToken.length > 200) return Response.json({ error: 'Invalid invitation token.' }, { status: 400 });
    const inviteHash = createHash('sha256').update(rawToken).digest('hex');
    const { data, error } = await authClient.rpc('accept_dante_workspace_invite', { invite_hash: inviteHash });
    if (error) return Response.json({ error: error.message }, { status: 400 });
    return Response.json({ workspace: data?.[0] || null }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceRoleKey) return Response.json({ error: 'Workspace backend setup needed: configure SUPABASE_SERVICE_ROLE_KEY as a server-only Vercel environment variable.' }, { status: 503 });
  const supabase = createClient(projectUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });

  const isJudgeDemo = String(authData.user.email || '').trim().toLowerCase() === JUDGE_DEMO_EMAIL;
  let memberships;
  if (isJudgeDemo) {
    // The published judge account is shared. Derive an isolated workspace from
    // Supabase's verified, stable session_id so separate judge logins do not
    // see or overwrite each other's demo edits.
    const sessionId = readVerifiedSessionId(token);
    if (!sessionId) return Response.json({ error: 'Judge demo isolation needs a fresh sign-in. Sign out and sign in again.' }, { status: 401 });
    const demoWorkspaceId = judgeWorkspaceId(userId, sessionId);
    const { error: workspaceUpsertError } = await supabase.from('workspaces')
      .upsert({ id: demoWorkspaceId, name: 'Dante Judge Demo' }, { onConflict: 'id', ignoreDuplicates: true });
    if (workspaceUpsertError) return Response.json({ error: 'Could not prepare an isolated judge workspace.' }, { status: 500 });
    const { error: memberUpsertError } = await supabase.from('workspace_members')
      .upsert({ workspace_id: demoWorkspaceId, user_id: userId, email: JUDGE_DEMO_EMAIL, role: 'admin' }, { onConflict: 'workspace_id,user_id' });
    if (memberUpsertError) return Response.json({ error: 'Could not prepare judge workspace access.' }, { status: 500 });
    const { data: demoWorkspace, error: demoReadError } = await supabase.from('workspaces')
      .select('id,name,created_at').eq('id', demoWorkspaceId).single();
    if (demoReadError) return Response.json({ error: 'Could not load the isolated judge workspace.' }, { status: 500 });
    memberships = [{ workspace_id: demoWorkspaceId, user_id: userId, email: JUDGE_DEMO_EMAIL, role: 'admin', created_at: demoWorkspace.created_at, workspaces: { name: demoWorkspace.name, created_at: demoWorkspace.created_at } }];
  } else {
    const { data, error: membershipError } = await supabase.from('workspace_members')
      .select('workspace_id,user_id,email,role,created_at,workspaces(name,created_at)').eq('user_id', userId).order('created_at');
    if (membershipError) return Response.json({ error: 'Apply supabase/round3_migration.sql before using shared workspaces.' }, { status: 503 });
    memberships = data || [];
    if (!memberships.length) {
      const { data: workspace, error: workspaceError } = await supabase.from('workspaces').insert({ name: 'Dante Workspace' }).select('id,name,created_at').single();
      if (workspaceError) return Response.json({ error: 'Could not create your workspace.' }, { status: 500 });
      const { error: memberError } = await supabase.from('workspace_members').insert({ workspace_id: workspace.id, user_id: userId, email: authData.user.email || '', role: 'admin' });
      if (memberError) return Response.json({ error: 'Could not create your workspace membership.' }, { status: 500 });
      memberships = [{ workspace_id: workspace.id, user_id: userId, email: authData.user.email || '', role: 'admin', created_at: workspace.created_at, workspaces: { name: workspace.name, created_at: workspace.created_at } }];
    }
  }
  const requestedWorkspaceId = isJudgeDemo ? '' : (request.headers.get('x-dante-workspace') || '');
  const membership = memberships.find(row => row.workspace_id === requestedWorkspaceId) || memberships[0];
  if (requestedWorkspaceId && !memberships.some(row => row.workspace_id === requestedWorkspaceId)) return Response.json({ error: 'You are not a member of that workspace.' }, { status: 403 });
  const workspaceId = membership.workspace_id;
  const [{ data: members, error: membersError }, { data: workspaceData, error: workspaceError }] = await Promise.all([
    supabase.from('workspace_members').select('workspace_id,user_id,email,role,created_at').eq('workspace_id', workspaceId).order('created_at'),
    supabase.from('workspaces').select('id,name,created_at').eq('id', workspaceId).single()
  ]);
  if (membersError || workspaceError) return Response.json({ error: 'Could not load workspace membership.' }, { status: 500 });

  const workspaceStore = createWorkspaceStore({ supabase, workspaceId, userId });
  const adapter = {
    role: membership.role,
    actor: authData.user.email || userId,
    demoAccount: isJudgeDemo,
    userId,
    userEmail: authData.user.email || '',
    workspaceId,
    service: supabase,
    members,
    workspaceChoices: memberships,
    workspace: workspaceData,
    async load() {
      return workspaceStore.load(() => {
        const initialState = seedState();
        initialState.workspace = { name: workspaceData.name, institution: 'NSEC' };
        return initialState;
      });
    },
    save: workspaceStore.save
  };

  const body = request.method === 'GET' || request.method === 'HEAD' ? null : Buffer.from(await request.arrayBuffer());
  if (body?.length > MAX_REQUEST_BYTES) return Response.json({ error: 'Request is too large. File uploads are limited to 3 MB.' }, { status: 413 });
  const nodeRequest = {
    method: request.method,
    url: `${url.pathname}${url.search}`,
    headers: { host: url.host },
    async *[Symbol.asyncIterator]() { if (body?.length) yield body; }
  };

  return new Promise(resolve => {
    let status = 200;
    let headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    const nodeResponse = {
      writeHead(code, nextHeaders = {}) { status = code; headers = { ...headers, ...nextHeaders }; return this; },
      end(value = '') { resolve(new Response(value, { status, headers })); }
    };
    void handleRequest(nodeRequest, nodeResponse, adapter).catch(() => {
      resolve(Response.json({ error: 'The workspace request failed. Check the Supabase schema and try again.' }, { status: 500 }));
    });
  });
}

export const GET = dispatch;
export const POST = dispatch;
