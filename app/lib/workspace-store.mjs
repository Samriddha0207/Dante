export class WorkspaceWriteConflict extends Error {
  constructor() {
    super('Another workspace update was saved first. Refresh the workspace and retry your action.');
    this.statusCode = 409;
  }
}

export function createWorkspaceStore({ supabase, workspaceId, userId }) {
  let revision = null;
  let loaded = false;

  async function readRow() {
    const { data, error } = await supabase.from('dante_workspace_state')
      .select('state,updated_at').eq('workspace_id', workspaceId).maybeSingle();
    if (error) throw error;
    return data;
  }

  async function load(makeInitialState) {
    let row = await readRow();
    if (row) {
      revision = row.updated_at;
      loaded = true;
      return row.state;
    }
    if (!makeInitialState) throw new Error('Workspace state is missing.');
    const state = makeInitialState();
    const updatedAt = new Date().toISOString();
    const { data, error } = await supabase.from('dante_workspace_state')
      .insert({ user_id: userId, workspace_id: workspaceId, state, updated_at: updatedAt })
      .select('updated_at').maybeSingle();
    if (error?.code === '23505') {
      row = await readRow();
      if (row) {
        revision = row.updated_at;
        loaded = true;
        return row.state;
      }
    }
    if (error) throw error;
    revision = data?.updated_at || updatedAt;
    loaded = true;
    return state;
  }

  async function save(state) {
    if (!loaded || !revision) throw new Error('Load workspace state before saving it.');
    const stored = structuredClone(state);
    delete stored.workspaceAccess;
    delete stored.workspaceMembers;
    delete stored.currentUser;
    delete stored.workspaceChoices;
    const previousMillis = Date.parse(revision);
    const updatedAt = new Date(Math.max(Date.now(), Number.isFinite(previousMillis) ? previousMillis + 1 : 0)).toISOString();
    const { data, error } = await supabase.from('dante_workspace_state')
      .update({ state: stored, updated_at: updatedAt })
      .eq('workspace_id', workspaceId).eq('updated_at', revision)
      .select('updated_at').maybeSingle();
    if (error) throw error;
    if (!data) throw new WorkspaceWriteConflict();
    revision = data.updated_at || updatedAt;
  }

  return { load, save };
}
