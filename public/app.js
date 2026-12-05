const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
let appState = null;
let activeView = 'overview';
let toastTimer = null;
let pendingSourceChange = null;
let integrationConfig = { geminiConfigured: false, supabaseConnected: false, persistence: 'local-json' };
let evaluationSummary = null;
let authReady = Promise.resolve();
if (window.parent !== window) {
  authReady = new Promise(resolve => {
    const receiveSession = event => {
      if (event.origin !== window.location.origin || event.data?.type !== 'dante-auth-session') return;
      if (event.data.accessToken) sessionStorage.setItem('dante-access-token', event.data.accessToken);
      else sessionStorage.removeItem('dante-access-token');
      if(event.data.workspaceId) sessionStorage.setItem('dante-workspace-id',event.data.workspaceId);
      window.removeEventListener('message', receiveSession);
      resolve();
    };
    window.addEventListener('message', receiveSession);
    window.parent.postMessage({ type: 'dante-auth-request' }, window.location.origin);
  });
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function currentSource() { return appState?.sources?.find(source => source.id === 'pro-storage'); }
function linkedItems() { return (appState?.content || []).filter(item => item.linkedSourceIds?.length); }
function sourceLinkedItems(sourceId) { return (appState?.content || []).filter(item => item.linkedSourceIds?.includes(sourceId)); }
function pendingItems() { return (appState?.content || []).filter(item => item.status === 'needs_review' && item.finding).sort((a, b) => (b.finding.priorityScore || 0) - (a.finding.priorityScore || 0)); }
function fmtDate(value) {
  if (!value) return 'just now';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'just now';
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
}
function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}

async function api(url, body) {
  if (window.DanteDemo?.standalone) return window.DanteDemo.api(url, body);
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  const accessToken = sessionStorage.getItem('dante-access-token');
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  const workspaceId=sessionStorage.getItem('dante-workspace-id'); if(workspaceId) headers['x-dante-workspace']=workspaceId;
  const response = await fetch(url, body ? {
    method: 'POST', headers, body: JSON.stringify(body)
  } : { cache: 'no-store', headers });
  const result = await response.json();
  if (response.status === 409 && result.error?.startsWith('Another workspace update was saved first.')) {
    try {
      const refreshed = await fetch('/api/state', { cache: 'no-store', headers });
      if (refreshed.ok) { appState = await refreshed.json(); render(); if (window.parent !== window) window.parent.postMessage({ type: 'dante-workspace-updated' }, window.location.origin); }
    } catch { /* Keep the conflict message actionable even if refresh fails. */ }
  }
  if (!response.ok) throw new Error(result.error || 'Request failed.');
  if (body && window.parent !== window) window.parent.postMessage({ type: 'dante-workspace-updated' }, window.location.origin);
  return result;
}

function statusChip(status) {
  if (status === 'needs_review') return '<span class="status-pill status-review">Needs review</span>';
  if (status === 'exception') return '<span class="status-pill status-exception">Exception approved</span>';
  return '<span class="status-pill status-current"><span></span>In sync</span>';
}

function renderStats() {
  const source = currentSource();
  const linked = linkedItems();
  const pending = pendingItems();
  const stats = [
    ['Approved sources', appState.sources.filter(item => item.status === 'approved').length, 'Current, team-approved guidance', '▤', ''],
    ['Linked content', linked.length, 'Connected to approved sources', '▧', ''],
    ['Needs review', pending.length, pending.length ? 'A source change needs a decision' : 'No open review decisions', '◎', pending.length ? 'stat-alert' : ''],
    ['Source version', `v${source.version}`, 'Latest approved version', '↻', '']
  ];
  $('#stats').innerHTML = stats.map(([label, value, note, icon, extra]) => `<article class="stat-card ${extra}"><div class="stat-top"><span>${label}</span><span class="stat-icon">${icon}</span></div><div class="stat-value">${value}</div><div class="stat-note">${note}</div></article>`).join('');
}

function renderIntegrationStatus() {
  const node = $('#integration-status');
  if (!node) return;
  if (window.DanteDemo?.standalone) {
    node.innerHTML = '<b>Public demo — no account required.</b><span> Changes are saved only in this browser. Gemini is disabled in this demo.</span>';
    return;
  }
  const check = integrationConfig.geminiCheck;
  const gemini = integrationConfig.geminiConfigured
    ? check
      ? escapeHtml(check.message)
      : `Gemini key is configured (${escapeHtml(integrationConfig.geminiModel)}); run a test to verify generation access.`
    : 'Gemini is not configured, so rule checks stay in manual review.';
  const database = integrationConfig.supabaseConnected
    ? 'Supabase Postgres is connected; workspace state is protected by your signed-in account.'
    : 'Supabase is not connected; this workspace saves to local JSON.';
  const canTest = integrationConfig.geminiConfigured && appState?.workspaceAccess?.role === 'admin';
  node.innerHTML = `<b>${gemini}</b><span> ${escapeHtml(database)}</span>${canTest ? '<small>The test sends one fixed, synthetic sentence to Google and does not save it.</small><button class="quiet-button" type="button" id="test-gemini-connection">Run Gemini test</button>' : ''}`;
}

function renderTrendChart() {
  const target = $('#trend-chart');
  if (!target) return;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(today); date.setDate(today.getDate() - 6 + index);
    return { date, key: `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`, findings: 0, resolved: 0, passed: 0 };
  });
  const dayKey = value => { const date = new Date(value); return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`; };
  for (const event of appState.audit || []) {
    const day = days.find(row => row.key === dayKey(event.at));
    if (!day) continue;
    if (event.type === 'finding_created') day.findings += 1;
    if (event.type === 'review_resolved') day.resolved += 1;
    if (event.type === 'content_reviewed' && event.result === 'supported') day.passed += 1;
  }
  const total = days.reduce((sum, day) => sum + day.findings + day.resolved + day.passed, 0);
  if (!total) {
    target.innerHTML = '<div class="trend-empty">No review activity has been recorded in the last seven days.</div>';
    return;
  }
  const max = Math.max(1, ...days.map(day => day.findings + day.resolved + day.passed));
  const chartHeight = 128, baseline = 151, chartTop = 18, slot = 100, start = 35, barWidth = 11, gap = 3;
  const bars = days.map((day, index) => {
    const x = start + index * slot;
    const values = [['findings', day.findings, '#df6f62'], ['resolved', day.resolved, '#339b71'], ['passed', day.passed, '#7782d6']];
    const dailyTotal = values.reduce((sum, [, value]) => sum + value, 0);
    const tallest = Math.max(...values.map(([, value]) => value));
    const rects = values.map(([key, value, color], barIndex) => {
      const height = value ? Math.max(2, (value / max) * chartHeight) : 0;
      return `<rect x="${x + barIndex * (barWidth + gap)}" y="${baseline - height}" width="${barWidth}" height="${height}" rx="3" fill="${color}"><title>${value} ${key}</title></rect>`;
    }).join('');
    const label = new Intl.DateTimeFormat('en-US', { weekday: 'short' }).format(day.date);
    const totalLabel = dailyTotal ? `<text x="${x + 20}" y="${Math.max(13, baseline - (tallest / max) * chartHeight - 6)}" text-anchor="middle" class="trend-total">${dailyTotal}</text>` : '';
    return `${rects}${totalLabel}<text x="${x + 20}" y="177" text-anchor="middle">${label}</text>`;
  }).join('');
  target.innerHTML = `<svg class="trend-svg" viewBox="0 0 700 190" role="img" aria-label="Recorded checks over the last seven days"><line x1="16" y1="${baseline}" x2="685" y2="${baseline}" stroke="#e8e9ef"/><line x1="16" y1="${chartTop}" x2="685" y2="${chartTop}" stroke="#f1f1f5" stroke-dasharray="3 5"/>${bars}</svg>`;
}

function renderStatusAndFacts() {
  const source = currentSource();
  const linked = linkedItems();
  const first = sourceLinkedItems(source.id)[0];
  const claim = first?.finding?.evidenceSpan?.claim || first?.latestCheck?.evidenceSpan?.claim || `${source.value} ${source.unit}`;
  $('#fact-value').innerHTML = `${source.value} <small>${escapeHtml(source.unit)}</small>`;
  $('#source-version').textContent = `v${source.version}`;
  $('#source-updated').textContent = fmtDate(source.updatedAt);
  $('#visual-source-value').textContent = `${source.value} ${source.unit}`;
  $('#visual-version').textContent = `v${source.version}`;
  $('#visual-content-value').textContent = claim;
  updateSelectedSourceHint();
  $('#source-nav-count').textContent = appState.sources.length;
  const isStale = first?.status === 'needs_review';
  $('#visual-status').textContent = isStale ? 'REVIEW NEEDED' : first?.status === 'exception' ? 'EXCEPTION' : 'IN SYNC';
  $('#visual-status').className = `node-status ${isStale ? 'node-status-warning' : ''}`;
  $('#visual-impact-title').textContent = isStale ? 'A changed fact surfaced an old claim' : 'Connected, so change is traceable';
  $('#visual-impact-copy').textContent = isStale ? `${pendingItems().length} item needs a human decision` : `${appState.sources.filter(item => item.status === 'approved').length} approved source · ${linked.length} linked ${linked.length === 1 ? 'item' : 'items'}`;
  $('#queue-count').textContent = pendingItems().length;
  $('#content-queue-count').textContent = pendingItems().length;
  $('#impact-nav-dot').classList.toggle('visible', pendingItems().length > 0);
  $('#simulate-change').innerHTML = source.value === 100 ? 'Update approved fact <span>→</span>' : 'Try another source change <span>→</span>';
  renderImpact();
}

function renderContentTable(selector) {
  const rows = [...appState.content];
  if (!rows.length) {
    $(selector).innerHTML = '<tr><td colspan="5"><div class="empty-panel"><strong>No content yet</strong>Submit a draft to connect it to an approved source.</div></td></tr>';
    return;
  }
  $(selector).innerHTML = rows.map(item => {
    const source = appState.sources.find(row => item.linkedSourceIds?.includes(row.id));
    const version = source ? `v${item.sourceVersions?.[source.id] || source.version}` : 'No linked source';
    return `<tr><td><span class="content-title-cell"><span class="file-icon">▧</span>${escapeHtml(item.title)}</span></td><td>${escapeHtml(item.channel)}</td><td class="link-cell">${source ? `${escapeHtml(source.title)} · ${version}` : '—'}</td><td>${statusChip(item.status)}</td><td>${item.status === 'needs_review' ? `<button class="small-action" data-open-review="${escapeHtml(item.id)}">Review</button>` : ''}</td></tr>`;
  }).join('');
}

function findingCard(item) {
  const finding = item.finding;
  const span = finding.evidenceSpan;
  let revisedText = item.body;
  if (span?.claim && finding.result === 'conflict') {
    const at = revisedText.indexOf(span.claim);
    if (at >= 0) revisedText = `${revisedText.slice(0, at)}${finding.newValue} ${finding.newUnit || 'GB'}${revisedText.slice(at + span.claim.length)}`;
  }
  const excerpt = span ? `${escapeHtml(span.before)}<mark class="claim-highlight">${escapeHtml(span.claim)}</mark>${escapeHtml(span.after)}`
    : (finding.candidates || []).map(candidate => `<span class="candidate-claim">${escapeHtml(candidate.evidence?.before || '')}<mark class="claim-highlight">${escapeHtml(candidate.exact)}</mark>${escapeHtml(candidate.evidence?.after || '')}</span>`).join('<br>') || 'No matching claim in this text; reviewer confirmation required.';
  const sourceEvidence = finding.sourceEvidence ? `<div class="finding-source-quote"><b>Approved source evidence</b><br>“${escapeHtml(finding.sourceEvidence)}”</div>` : '';
  const monitorNotices = (finding.monitorChangeNotices || []).map(notice => `<div class="monitor-review-notice"><b>Page change: ${escapeHtml(notice.title)}</b><p>${escapeHtml(notice.note || '')}</p>${notice.excerpt ? `<small>New page text: ${escapeHtml(notice.excerpt)}</small>` : ''}</div>`).join('');
  const aiSummary = finding.aiVerdict ? `<div class="ai-result"><b>Gemini assist: ${escapeHtml(finding.aiVerdict)}</b> · Advisory only; reviewer decides.</div>` : '';
  const suggestion = finding.suggestedFix ? `<div class="finding-suggestion"><b>Possible edit</b><br>${escapeHtml(finding.suggestedFix)}</div>` : '';
  const canReview=['admin','reviewer'].includes(appState.workspaceAccess?.role||'admin');
  const actions = item.status === 'needs_review' ? `<div class="finding-evidence">${escapeHtml(finding.evidenceText || '')}</div><div class="finding-source"><span class="source-chip">SOURCE v${escapeHtml(finding.sourceVersion || '')}</span>${escapeHtml(finding.sourceTitle || 'Approved source')} ${finding.newValue ? `· ${escapeHtml(finding.newValue)} ${escapeHtml(finding.newUnit || '')}` : ''}</div>${sourceEvidence}${monitorNotices}${aiSummary}${suggestion}${canReview?`<details class="revision-editor"><summary>Review or edit the proposed content</summary><textarea class="revised-content" rows="3" aria-label="Revised content for ${escapeHtml(item.title)}">${escapeHtml(revisedText)}</textarea><small>The saved revision is checked again against the current approved source.</small></details><textarea class="resolution-note" rows="2" placeholder="Reviewer note (required for exceptions or a manual rule decision)" aria-label="Decision note for ${escapeHtml(item.title)}"></textarea><div class="queue-actions"><button class="small-action primary" data-resolve="revise" data-content-id="${escapeHtml(item.id)}">Save revision and verify</button><button class="small-action" data-resolve="exception" data-content-id="${escapeHtml(item.id)}">Approve exception</button></div>`:'<p class="review-waiting-note">Awaiting a workspace reviewer decision.</p>'}` : `<div class="finding-evidence">${escapeHtml(finding.resolutionNote || '')}</div>${monitorNotices}`;
  const priority = finding.priority || 'Standard';
  const members = appState.workspaceMembers || [];
  const assignment = appState.workspaceAccess?.role === 'admin' && item.status === 'needs_review' && members.some(member => ['admin','reviewer'].includes(member.role)) ? `<label class="review-assignment">Assign reviewer<select data-review-assignment="${escapeHtml(item.id)}"><option value="">Unassigned</option>${members.filter(member => ['admin','reviewer'].includes(member.role)).map(member => `<option value="${escapeHtml(member.user_id)}" ${item.assignedReviewerId === member.user_id ? 'selected' : ''}>${escapeHtml(member.email || member.user_id)} · ${escapeHtml(member.role)}</option>`).join('')}</select></label>` : item.assignedReviewerEmail ? `<small class="review-assigned-to">Assigned to ${escapeHtml(item.assignedReviewerEmail)}</small>` : '';
  return `<article class="queue-item"><div class="queue-top"><span class="issue-pill">${escapeHtml(finding.type || 'Needs review')}</span><span class="priority-pill ${priority === 'High priority' ? 'priority-high' : priority === 'Review soon' ? 'priority-medium' : ''}">${escapeHtml(priority)}</span><span class="review-age">${fmtDate(finding.createdAt || item.reviewedAt)}</span></div><h4>${escapeHtml(item.title)}</h4>${assignment}<div class="quote-box">${excerpt}</div>${actions}</article>`;
}

function renderReviewQueue() {
  const currentUserId = appState.currentUser?.id;
  const pending = pendingItems().sort((a, b) => Number(b.assignedReviewerId === currentUserId) - Number(a.assignedReviewerId === currentUserId) || (b.finding.priorityScore || 0) - (a.finding.priorityScore || 0));
  const overview = $('#review-queue-body');
  const full = $('#full-review-queue');
  const assignedCount = pending.filter(item => currentUserId && item.assignedReviewerId === currentUserId).length;
  const assignmentNotice = $('#assigned-review-notice');
  if (assignmentNotice) assignmentNotice.textContent = assignedCount ? `${assignedCount} item${assignedCount === 1 ? '' : 's'} assigned to you. Assigned work appears first.` : 'Assigned items are highlighted for the signed-in reviewer.';
  if (!pending.length) {
    const empty = '<div class="queue-empty"><span class="empty-check">✓</span><span><b>All clear</b><br>There are no content items waiting for review.</span></div>';
    overview.innerHTML = empty;
    full.innerHTML = `<div class="empty-panel"><strong>Nothing needs a decision</strong>When a check needs a person, the evidence will appear here.</div>`;
  } else {
    overview.innerHTML = findingCard(pending[0]);
    full.innerHTML = pending.map(findingCard).join('');
  }
}

function renderEvaluation() {
  const panel = $('#evaluation-panel');
  if (!panel) return;
  panel.classList.toggle('hidden', Boolean(window.DanteDemo?.standalone));
  $('#evaluation-label-form')?.classList.toggle('hidden', (appState.workspaceAccess?.role || 'admin') !== 'admin');
  const select = $('#evaluation-source');
  if (select) {
    const previous = select.value;
    const sources = (appState.sources || []).filter(item => item.status === 'approved' && (item.kind === 'fact' || !item.kind));
    select.innerHTML = sources.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)}</option>`).join('') || '<option value="">No approved fact source</option>';
    if (sources.some(item => item.id === previous)) select.value = previous;
  }
  if (!evaluationSummary) return;
  $('#evaluation-metrics').innerHTML = `<div><b>${evaluationSummary.cases}</b><span>labeled checks</span></div><div><b>${Math.round(evaluationSummary.precision * 100)}%</b><span>review precision</span></div><div><b>${Math.round(evaluationSummary.recall * 100)}%</b><span>review recall</span></div><div><b>${evaluationSummary.falsePositives}</b><span>false alarms</span></div><div><b>${evaluationSummary.missedReviewFlags}</b><span>missed review flags</span></div>`;
  const labels = ['supported','conflict','needs_context','missing','ambiguous'];
  $('#evaluation-confusion').innerHTML = `<p>Confusion matrix · rows are reviewer labels; columns are checker results. Any non-supported result counts as sent for review.</p><div class="evaluation-table-wrap"><table><thead><tr><th>Reviewer ↓ / Checker →</th>${labels.map(label => `<th>${escapeHtml(label.replace('_',' '))}</th>`).join('')}</tr></thead><tbody>${labels.map(expected => `<tr><th>${escapeHtml(expected.replace('_',' '))}</th>${labels.map(result => `<td>${evaluationSummary.matrix?.[expected]?.[result] || 0}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  $('#evaluation-caption').textContent = `${evaluationSummary.savedLabels} workspace examples labeled by reviewers · ${evaluationSummary.cases - evaluationSummary.savedLabels} curated baseline cases · small-set prototype evaluation.`;
}

function renderSourceLibrary() {
  const source = currentSource();
  renderPageMonitors();
  $('#source-library-list').innerHTML = `<article class="panel source-library-card"><div class="source-card-top"><div class="source-title-group"><span class="panel-icon purple-icon">▤</span><div><h3 class="source-card-title">${escapeHtml(source.title)}</h3><div class="source-card-meta">${escapeHtml(source.category)} · Approved by Samriddha Chaudhury</div></div></div><span class="status-pill status-approved"><span></span>Approved</span></div><div class="source-fact-large"><div><small>APPROVED VALUE</small><b>${source.value} ${escapeHtml(source.unit)}</b><p>Used by ${sourceLinkedItems(source.id).length} linked ${sourceLinkedItems(source.id).length === 1 ? 'content item' : 'content items'}</p></div><span class="version-badge">VERSION ${source.version}</span></div><form id="source-update-form" class="source-update-form"><label>New approved storage value<input id="source-value-input" type="number" min="1" step="1" value="${source.value}" required></label><button class="button button-primary" type="submit">Approve source update <span>→</span></button></form></article>`;
  const history = [...source.history].reverse();
  $('#version-history').innerHTML = history.map((entry, index) => `<div class="version-row"><span class="version-badge">v${entry.version}</span><div><b>${entry.value} ${escapeHtml(entry.unit)}</b><small>${index === 0 ? 'Current approved fact' : 'Previous approved fact'}</small></div><time>${fmtDate(entry.approvedAt)}</time></div>`).join('');
  const sourceSelect = $('#content-source');
  const chosen = sourceSelect?.value;
  const approved = appState.sources.filter(item => item.status === 'approved' && item.kind !== 'asset');
  if (sourceSelect) {
    sourceSelect.innerHTML = approved.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)} · ${escapeHtml(item.category || item.kind)}</option>`).join('');
    if (approved.some(item => item.id === chosen)) sourceSelect.value = chosen;
    updateSelectedSourceHint();
  }
  const extra = $('#additional-sources');
  const query = ($('#source-search')?.value || '').trim().toLocaleLowerCase();
  const matches = item => `${item.title} ${item.category || ''} ${item.guidance || ''} ${item.value || ''} ${item.unit || ''}`.toLocaleLowerCase().includes(query);
  $('#source-library-list').classList.toggle('hidden', Boolean(query) && !matches(source));
  const matchingSources = appState.sources.filter(item => item.id !== 'pro-storage' && matches(item));
  if (extra) extra.innerHTML = matchingSources.map(item => `<article class="additional-source"><div><span class="source-chip">${escapeHtml(item.category || item.kind)}</span><h4>${escapeHtml(item.title)}</h4><p>${escapeHtml(item.guidance || '')}</p><small>${item.status === 'pending' ? 'Pending approval' : `Approved · version ${item.version}`}</small></div>${item.pendingAsset&&appState.workspaceAccess?.role==='admin'?`<button class="small-action primary" data-approve-logo-update="${escapeHtml(item.id)}">Approve logo v${Number(item.version||1)+1}</button>`:item.status === 'pending' && ['admin','reviewer'].includes(appState.workspaceAccess?.role||'admin') ? `<button class="small-action primary" data-approve-source="${escapeHtml(item.id)}">Approve source</button>` : item.status === 'pending' ? '<span class="status-pill status-review">Pending approval</span>' : '<span class="status-pill status-approved"><span></span>Approved</span>'}</article>`).join('') || (query && !matches(source) ? '<div class="empty-panel">No approved source matches this search.</div>' : '');
}

function renderPageMonitors() {
  const panel = $('#page-monitor-panel');
  if (!panel) return;
  const standalone = Boolean(window.DanteDemo?.standalone);
  panel.classList.toggle('hidden', standalone);
  if (standalone) return;
  const role = appState.workspaceAccess?.role || 'admin';
  const canMonitor = ['admin','reviewer'].includes(role);
  $('#monitor-create-form')?.classList.toggle('hidden', !canMonitor);
  const select = $('#monitor-source');
  const selected = select.value;
  const approved = (appState.sources || []).filter(item => item.status === 'approved' && item.kind !== 'asset');
  select.innerHTML = approved.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)} · ${escapeHtml(item.category || item.kind)}</option>`).join('');
  if (approved.some(item => item.id === selected)) select.value = selected;
  const list = $('#page-monitor-list');
  const monitors = appState.monitors || [];
  if (!monitors.length) {
    list.innerHTML = '<div class="monitor-empty">No webpages monitored yet. Add a public page above to save its first snapshot.</div>';
    return;
  }
  list.innerHTML = monitors.map(monitor => {
    const pending = monitor.pending;
    const openReviews = pending?.action === 'flag-linked' ? (appState.content || []).filter(item => item.status === 'needs_review' && (item.finding?.monitorId === monitor.id || item.finding?.relatedMonitorIds?.includes(monitor.id))).length : 0;
    const blocks = (values, empty) => values?.length ? `<ul>${values.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul>` : `<p>${empty}</p>`;
    const changeDetail = pending?.initial
      ? `<div class="monitor-initial-copy">${escapeHtml(pending.text || pending.initialExcerpt || '')}</div><small class="monitor-diff-limit">This is the full extracted snapshot; scroll to review it before approval.</small>`
      : pending ? `<div class="monitor-diff-columns"><div><b>Removed text blocks</b>${blocks(pending.diff?.removedBlocks, 'No readable removed text.')}</div><div><b>Added text blocks</b>${blocks(pending.diff?.addedBlocks, 'No readable added text.')}</div></div>${pending.diff?.truncated ? `<small class="monitor-diff-limit">${pending.diff.omittedBlocks || 'Some'} additional changed blocks are omitted from this preview.</small>` : ''}` : '';
    let evidence = '';
    if (pending?.action === 'flag-linked') {
      evidence = `<details class="monitor-diff" open><summary>${pending.initial ? 'Initial snapshot under review' : `Detected text changes · ${fmtDate(pending.detectedAt)}`}</summary>${changeDetail}</details><div class="monitor-waiting"><b>${openReviews} linked content review${openReviews === 1 ? '' : 's'} still open</b><p>The new page snapshot will not become the comparison baseline until every linked review is resolved.</p></div>`;
    } else if (pending) {
      const summary = pending.initial ? 'Initial snapshot - review before monitoring' : `Detected text changes · ${fmtDate(pending.detectedAt)}`;
      const acknowledge = pending.initial ? 'Approve this starting snapshot' : 'Mark reviewed - guidance unaffected';
      evidence = `<details class="monitor-diff" open><summary>${summary}</summary>${changeDetail}</details><label class="monitor-note-label">Reviewer note<textarea class="monitor-review-note" rows="2" placeholder="What does this page snapshot mean for the approved source?" required></textarea></label><div class="monitor-review-actions"><button class="small-action" data-monitor-review="acknowledge" data-monitor-id="${escapeHtml(monitor.id)}">${acknowledge}</button><button class="small-action primary" data-monitor-review="flag-linked" data-monitor-id="${escapeHtml(monitor.id)}">Send linked content to review</button></div>`;
    }
    const status = pending?.action === 'flag-linked' ? `<span class="status-pill status-review">${openReviews} review${openReviews === 1 ? '' : 's'} pending</span>` : pending?.initial ? '<span class="status-pill status-review">Baseline needs approval</span>' : pending ? '<span class="status-pill status-review">Change needs review</span>' : '<span class="status-pill status-current"><span></span>Up to date</span>';
    const checkLabel = pending?.action === 'flag-linked' ? 'Reviews pending' : pending ? 'Resolve first' : 'Check now';
    const intervalLabel = 'daily scheduled';
    return `<article class="monitor-card" data-monitor-card="${escapeHtml(monitor.id)}"><div class="monitor-card-head"><div><h4>${escapeHtml(monitor.title)}</h4><a href="${escapeHtml(monitor.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(monitor.url)}</a><small>Linked source: ${escapeHtml(monitor.sourceTitle)} · ${intervalLabel} · next check ${fmtDate(monitor.nextCheckAt)}</small></div><div class="monitor-card-controls">${status}${canMonitor ? `<button class="small-action" data-monitor-check="${escapeHtml(monitor.id)}" ${pending ? 'disabled' : ''}>${checkLabel}</button>` : ''}</div></div>${evidence}</article>`;
  }).join('');
}

function updateSelectedSourceHint() {
  const select = $('#content-source');
  const label = $('#form-current-fact');
  const source = appState?.sources?.find(item => item.id === select?.value);
  if (label) label.textContent = source ? source.kind === 'fact' || !source.kind ? `${source.value} ${source.unit}` : source.guidance : 'Choose an approved source';
  const consent = $('#content-form .ai-consent');
  const consentText = consent?.querySelector('span');
  const usesGemini = source?.kind === 'rule';
  consent?.classList.toggle('hidden', !usesGemini || !integrationConfig.geminiConfigured);
  if (consentText && usesGemini) consentText.textContent = 'Allow Gemini to review this rule. If selected, the draft and approved rule are sent to Google; the result is advisory and a reviewer decides.';
}

function renderImpact() {
  const source = currentSource();
  const history = source.history || [];
  const previous = history.length > 1 ? history[history.length - 2] : history[history.length - 1];
  const hasChange = history.length > 1;
  const affected = appState.content.filter(item => item.status !== 'exception' && item.linkedSourceIds?.includes(source.id) && (item.status === 'needs_review' || (item.sourceVersions?.[source.id] || source.version) < source.version));
  $('#impact-summary-title').textContent = hasChange ? `Version ${source.version} changed from ${previous.value} to ${source.value} GB` : 'Waiting for a source change';
  $('#impact-summary-subtitle').textContent = hasChange ? 'Dante checked linked content against the newly approved source.' : 'Update the Pro plan storage fact to see Dante trace the impact.';
  $('#impact-event-status').textContent = hasChange ? 'Change detected' : 'No recent change';
  $('#impact-event-status').className = `status-pill ${hasChange ? 'status-review' : 'status-neutral'}`;
  $('#impact-old').textContent = `${previous.value} ${source.unit}`;
  $('#impact-new').textContent = `${source.value} ${source.unit}`;
  $('#impact-old-version').textContent = `Version ${previous.version}`;
  $('#impact-new-version').textContent = `Version ${source.version}`;
  const linked = appState.content.filter(item => item.linkedSourceIds?.includes(source.id));
  const sourceBlock = `<div class="dependency-source"><span class="dependency-source-icon">▤</span><div><small>APPROVED SOURCE · v${source.version}</small><b>${escapeHtml(source.title)}</b><strong>${source.value} ${escapeHtml(source.unit)}</strong></div><span class="status-pill status-approved"><span></span>Approved</span></div>`;
  const contentBlocks = linked.map(item => {
    const statusClass = item.status === 'needs_review' ? 'map-needs-review' : item.status === 'exception' ? 'map-exception' : 'map-current';
    const proof = item.finding?.candidates?.length ? 'Multiple possible claims need a reviewer to choose.'
      : item.finding?.evidenceSpan?.claim ? `Claim: ${item.finding.evidenceSpan.claim}`
        : item.latestCheck?.evidenceSpan?.claim ? `Verified claim: ${item.latestCheck.evidenceSpan.claim}`
          : item.finding?.evidenceText || (item.status === 'current' ? `Verified against v${item.sourceVersions?.[source.id] || source.version}` : 'Linked to this approved source');
    return `<div class="dependency-edge"><article class="dependency-content"><span class="dependency-doc">▧</span><div class="dependency-content-copy"><b>${escapeHtml(item.title)}</b><small>${escapeHtml(item.channel)} · linked at v${escapeHtml(item.sourceVersions?.[source.id] || 1)}</small><p>${escapeHtml(proof)}</p></div>${statusChip(item.status)}</article></div>`;
  }).join('');
  $('#impact-map').innerHTML = `<div class="dependency-layout">${sourceBlock}<div class="dependency-branches"><div class="branch-caption">${linked.length} saved content ${linked.length === 1 ? 'link' : 'links'}</div>${contentBlocks || '<div class="empty-panel">No content is linked to this source.</div>'}</div></div>`;
  $('#affected-count').textContent = affected.length;
  if (!affected.length) {
    $('#affected-list').innerHTML = '<div class="queue-empty"><span class="empty-check">✓</span><span><b>No unresolved impact items</b><br>When linked content differs from a new approved fact, Dante lists it here.</span></div>';
  } else {
    $('#affected-list').innerHTML = affected.map(item => `<article class="affected-item"><span class="affected-doc">▧</span><div class="affected-main"><h4>${escapeHtml(item.title)}</h4><p>${escapeHtml(item.finding?.evidenceText || 'This item uses an earlier source version.')}<br><span class="source-chip">${escapeHtml(item.channel)}</span> · Previously reviewed against v${escapeHtml(item.sourceVersions?.[source.id] || 1)}</p><button class="small-action" data-open-review="${escapeHtml(item.id)}">Open review details</button></div>${statusChip(item.status)}</article>`).join('');
  }
}

function renderAudit() {
  const events = [...(appState.audit || [])].reverse().slice(0, 12);
  $('#audit-history').innerHTML = events.length ? events.map(event => {
    const label = ({ source_submitted: 'Source submitted', source_approved: 'Source approved', content_linked: 'Source linked', content_reviewed: 'Content checked', finding_created: 'Review finding', review_resolved: 'Reviewer decision', finding_auto_cleared: 'Finding cleared', monitor_created: 'Webpage monitoring started', monitor_change_detected: 'Page change detected', monitor_reviewed: 'Page change reviewed' })[event.type] || 'Workspace event';
    return `<article class="audit-row"><span class="audit-marker ${event.type === 'finding_created' ? 'audit-warning' : event.type === 'review_resolved' ? 'audit-decision' : ''}"></span><div><div class="audit-title">${escapeHtml(label)} <span>${fmtDate(event.at)}</span></div><p>${escapeHtml(event.details)}</p><small>${escapeHtml(event.actor)}</small></div></article>`;
  }).join('') : '<div class="empty-panel">No changes recorded yet.</div>';
}

function renderDocumentsAndImages() {
  const standalone=Boolean(window.DanteDemo?.standalone);
  ['document-panel','image-review-panel','workspace-panel','publishing-panel'].forEach(id=>document.getElementById(id)?.classList.toggle('hidden',standalone));
  if(standalone) return;
  const role=appState.workspaceAccess?.role||'admin';
  const docs = $('#document-review-list');
  if (docs) docs.innerHTML = (appState.documents || []).map(doc => {
    const openOriginal = role === 'admin' && doc.storagePath ? `<button class="small-action" data-document-open="${escapeHtml(doc.id)}">Open original PDF/DOCX</button>` : '';
    const warnings = doc.extractionWarnings?.map(w => `<p>${escapeHtml(w)}</p>`).join('') || '';
    const candidates = doc.status === 'pending_review'
      ? `<div class="candidate-list">${(doc.candidates || []).map(candidate => `<label><input type="checkbox" data-doc-candidate="${escapeHtml(doc.id)}" value="${escapeHtml(candidate.id)}"><span><q>${escapeHtml(candidate.quote)}</q><small>${candidate.pageNumber ? `Page ${candidate.pageNumber}` : `Paragraph ${candidate.paragraphNumber}`}</small></span></label>`).join('') || '<p>No likely rules found.</p>'}</div>${role === 'admin' ? `<button class="small-action primary" data-document-approve="${escapeHtml(doc.id)}">Approve selected statements</button>` : '<p class="review-waiting-note">An administrator must approve selected statements.</p>'}`
      : '<span class="status-pill status-approved">Approved</span>';
    return `<article class="feature-record"><div><b>${escapeHtml(doc.name)}</b><small>${escapeHtml(doc.status)} · ${doc.pageCount} pages/paragraphs · ${escapeHtml(doc.language || 'en')}</small>${warnings}${openOriginal}</div>${candidates}</article>`;
  }).join('') || '<div class="empty-panel">No policy documents imported yet.</div>';
  const images = $('#image-review-list');
  if (images) images.innerHTML = (appState.imageReviews || []).map(item => `<article class="feature-record"><b>${escapeHtml(item.name)}</b><small>${fmtDate(item.reviewedAt)} · Gemini visual advisory · ${escapeHtml(item.reviewedBy)}</small><p><b>Logo:</b> ${escapeHtml(item.result.logoAssessment || 'No assessment')}</p><div><b>Detected text</b>${item.result.visibleText?.map(row => `<p><q>${escapeHtml(row.text)}</q> <small>${escapeHtml(row.location)}</small></p>`).join('') || '<p>No visible copy detected.</p>'}</div><div><b>Contrast warnings</b>${item.result.contrastWarnings?.map(row => `<p>${escapeHtml(row.severity)}: ${escapeHtml(row.text)} — ${escapeHtml(row.reason)}</p>`).join('') || '<p>No likely contrast issue flagged.</p>'}</div>${item.result.limitations?.length ? `<small>Limitations: ${escapeHtml(item.result.limitations.join('; '))}</small>` : ''}</article>`).join('') || '<div class="empty-panel">No campaign images reviewed yet.</div>';
  const logoSelect=$('#image-logo-source'); if(logoSelect){const previous=logoSelect.value;const logos=(appState.sources||[]).filter(row=>row.kind==='asset'&&row.status==='approved');logoSelect.innerHTML='<option value="">No logo reference</option>'+logos.map(row=>`<option value="${escapeHtml(row.id)}">${escapeHtml(row.title)}</option>`).join('');if(logos.some(row=>row.id===previous))logoSelect.value=previous;}
  const logoVersionSelect=$('#logo-version-select');if(logoVersionSelect){const previous=logoVersionSelect.value;const logos=(appState.sources||[]).filter(row=>row.kind==='asset'&&row.status==='approved');logoVersionSelect.innerHTML='<option value="">Create new logo reference</option>'+logos.map(row=>`<option value="${escapeHtml(row.id)}">Upload next version · ${escapeHtml(row.title)} v${row.version}</option>`).join('');if(logos.some(row=>row.id===previous))logoVersionSelect.value=previous;}
  const roleBadge=$('#workspace-role-badge'); if(roleBadge) roleBadge.textContent=`Your role: ${role}`;
  $('#source-update-form')?.classList.toggle('hidden',!['admin','reviewer'].includes(role));$('#publishing-config-form')?.classList.toggle('hidden',role!=='admin');
  const workspaceSelect=$('#workspace-selector');if(workspaceSelect){const choices=appState.workspaceChoices||[];const active=appState.workspaceAccess?.workspaceId||sessionStorage.getItem('dante-workspace-id')||'';workspaceSelect.innerHTML=choices.length?choices.map(row=>`<option value="${escapeHtml(row.workspace_id)}">${escapeHtml(row.workspaces?.name||'Dante workspace')}</option>`).join(''):'<option value="">Dante workspace</option>';if(active&&choices.some(row=>row.workspace_id===active))workspaceSelect.value=active;}
  const memberList=$('#workspace-member-list'); if(memberList) memberList.innerHTML=(appState.workspaceMembers||[]).map(member=>`<article class="feature-record member-row"><div><b>${escapeHtml(member.email||member.user_id)}</b><small>${escapeHtml(member.role)}</small></div>${role==='admin'?`<select data-member-role="${escapeHtml(member.user_id)}"><option value="admin" ${member.role==='admin'?'selected':''}>Admin</option><option value="reviewer" ${member.role==='reviewer'?'selected':''}>Reviewer</option><option value="creator" ${member.role==='creator'?'selected':''}>Creator</option></select>`:''}</article>`).join('')||'<div class="empty-panel">Workspace roles appear after Supabase migration setup.</div>';
  $('#workspace-invite-form')?.classList.toggle('hidden',role!=='admin'||Boolean(appState.workspaceAccess?.demoAccount)); $('#logo-upload-form')?.classList.toggle('hidden',role!=='admin');
  const publishing=$('#publishing-content-list'); if(publishing) publishing.innerHTML=`<p class="integration-status">${appState.integrations?.publishing?.url?`Webhook configured · ${escapeHtml(new URL(appState.integrations.publishing.url).hostname)} · reviewer gate active`:'No publishing webhook configured.'}</p>`+(appState.content||[]).filter(row=>row.status==='current').slice(0,12).map(item=>`<article class="feature-record publish-row"><div><b>${escapeHtml(item.title)}</b><small>${escapeHtml(item.channel)} · ${escapeHtml(item.campaign||'Unassigned')} · ${item.publishApproval?'Reviewer approved':'Awaiting human approval'}</small></div>${item.publishDispatch?.status==='sent'?'<span class="status-pill status-approved">Sent</span>':!['admin','reviewer'].includes(role)?'<span class="status-pill status-neutral">Reviewer only</span>':item.publishApproval?`<button class="small-action primary" data-publish-send="${escapeHtml(item.id)}">Send to publisher</button>`:`<label>Reviewer note<textarea data-publish-note="${escapeHtml(item.id)}" rows="2" placeholder="Why is this ready to publish? (8+ characters)"></textarea></label><button class="small-action primary" data-publish-approve="${escapeHtml(item.id)}">Authorize publishing</button>`}</article>`).join('');
}

function downloadAudit(format) {
  const events = appState.audit || [];
  let content, type, filename;
  if (format === 'json') { content = JSON.stringify({ workspace: appState.workspace?.name || 'Dante', exportedAt: new Date().toISOString(), events }, null, 2); type = 'application/json'; filename = 'dante-audit.json'; }
  else {
    const columns = ['at','actor','type','details','contentId','sourceId','sourceVersion','action'];
    const cell = value => { let text = String(value ?? '').replace(/[\r\n]+/g, ' '); if (/^[=+@-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
    content = [columns.map(cell).join(','), ...events.map(row => columns.map(key => cell(row[key])).join(','))].join('\r\n'); type = 'text/csv;charset=utf-8'; filename = 'dante-audit.csv';
  }
  const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob([content], { type })); link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function renderPreview(preview) {
  pendingSourceChange = { sourceId: preview.sourceId, value: preview.proposed, expectedVersion: preview.currentVersion };
  $('#preview-current').textContent = `${preview.current} ${preview.unit}`;
  $('#preview-proposed').textContent = `${preview.proposed} ${preview.unit}`;
  $('#preview-impact-count').textContent = preview.affected.length;
  $('#preview-unchanged-count').textContent = preview.unchanged.length;
  $('#preview-subtitle').textContent = `${preview.sourceTitle} · v${preview.currentVersion} · ${preview.linkedCount} linked ${preview.linkedCount === 1 ? 'item' : 'items'} checked`;
  if (!preview.items.length) {
    $('#preview-items').innerHTML = '<div class="empty-panel">No content is linked to this source yet.</div>';
  } else {
    $('#preview-items').innerHTML = preview.items.map(item => {
      const ok = item.status === 'supported';
      const quote = item.evidenceSpan
        ? `${escapeHtml(item.evidenceSpan.before)}<mark class="claim-highlight">${escapeHtml(item.evidenceSpan.claim)}</mark>${escapeHtml(item.evidenceSpan.after)}`
        : (item.candidates || []).map(candidate => `<span>${escapeHtml(candidate.evidence?.before || '')}<mark class="claim-highlight">${escapeHtml(candidate.exact)}</mark>${escapeHtml(candidate.evidence?.after || '')}</span>`).join('<br>') || 'No matching claim found.';
      return `<article class="preview-item"><span class="preview-status ${ok ? 'preview-ok' : 'preview-risk'}">${ok ? 'MATCHES' : 'REVIEW'}</span><div class="preview-item-main"><b>${escapeHtml(item.title)}</b><small>${escapeHtml(item.channel)} · ${escapeHtml(item.priority)}</small><div class="preview-quote">${quote}</div><p>${escapeHtml(item.evidenceText)}</p></div></article>`;
    }).join('');
  }
  $('#impact-preview-modal').classList.remove('hidden');
}

function render() {
  if (!appState) return;
  const resetButton = $('#reset-demo');
  if (resetButton) resetButton.classList.toggle('hidden', Boolean(appState.workspaceAccess?.workspaceId));
  renderStats(); renderTrendChart(); renderStatusAndFacts(); renderIntegrationStatus(); renderReviewQueue(); renderSourceLibrary(); renderAudit(); renderDocumentsAndImages(); renderEvaluation();
  renderContentTable('#content-table-body'); renderContentTable('#content-table-full');
  const dateText = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date()).toUpperCase();
  $('.eyebrow').textContent = dateText;
}

function showView(name) {
  activeView = name;
  $$('.view').forEach(view => view.classList.toggle('hidden', view.id !== `view-${name}`));
  $$('.nav-item').forEach(link => link.classList.toggle('active', link.dataset.view === name));
  $('#crumb-current').textContent = ({ overview: 'Overview', sources: 'Approved sources', content: 'Content review', impact: 'Change impact' })[name] || 'Overview';
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function openImpactPreview(value) {
  const source = currentSource();
  const preview = await api('/api/source/preview', { sourceId: source.id, value });
  renderPreview(preview);
}

async function approveSourceChange() {
  if (!pendingSourceChange) return;
  appState = await api('/api/source/approve', pendingSourceChange);
  pendingSourceChange = null;
  $('#impact-preview-modal').classList.add('hidden');
  render();
  showToast(`Version ${currentSource().version} approved. ${pendingItems().length} item${pendingItems().length === 1 ? '' : 's'} need review.`);
}

document.addEventListener('click', async event => {
  const nav = event.target.closest('[data-view]');
  const viewLink = event.target.closest('[data-view-link]');
  const resolveButton = event.target.closest('[data-resolve]');
  const openReview = event.target.closest('[data-open-review]');
  try {
    const testGemini = event.target.closest('#test-gemini-connection');
    if (testGemini) {
      testGemini.disabled = true;
      testGemini.textContent = 'Checking…';
      try {
        integrationConfig.geminiCheck = await api('/api/gemini/test', { purpose: 'connection-test' });
        renderIntegrationStatus();
        showToast(integrationConfig.geminiCheck.available ? 'Gemini connection confirmed.' : integrationConfig.geminiCheck.message);
      } catch (error) {
        integrationConfig.geminiCheck = { available: false, message: error.message };
        renderIntegrationStatus();
        showToast(error.message);
      }
      return;
    }
    if (event.target.closest('#audit-export-csv')) { downloadAudit('csv'); return; }
    if (event.target.closest('#audit-export-json')) { downloadAudit('json'); return; }
    const openDocument = event.target.closest('[data-document-open]');
    if (openDocument) {
      const preview = window.open('about:blank', '_blank');
      if (preview) preview.opener = null;
      try {
        const result = await api('/api/documents/open-original', { documentId: openDocument.dataset.documentOpen });
        if (preview) preview.location.replace(result.url);
        else showToast('Allow pop-ups to open the private original document.');
      } catch (error) { preview?.close(); showToast(error.message); }
      return;
    }
    const approveDocument = event.target.closest('[data-document-approve]');
    if (approveDocument) {
      const selected = $$(`[data-doc-candidate="${CSS.escape(approveDocument.dataset.documentApprove)}"]:checked`).map(input => input.value);
      if (!selected.length) { showToast('Select at least one candidate statement.'); return; }
      appState = await api('/api/documents/approve', { documentId: approveDocument.dataset.documentApprove, candidateIds: selected }); render(); showToast('Selected cited rules are now approved sources.'); return;
    }
    const approveLogoVersion=event.target.closest('[data-approve-logo-update]');if(approveLogoVersion){appState=await api('/api/assets/logo/approve-update',{sourceId:approveLogoVersion.dataset.approveLogoUpdate});render();showToast('New logo version approved. Earlier versions remain in the audit history.');return;}
    const publishApprove=event.target.closest('[data-publish-approve]');
    if(publishApprove){const id=publishApprove.dataset.publishApprove;const note=$(`[data-publish-note="${CSS.escape(id)}"]`)?.value||'';appState=await api('/api/content/approve-publish',{contentId:id,note});render();showToast('Human publishing approval recorded.');return;}
    const publishSend=event.target.closest('[data-publish-send]');
    if(publishSend){appState=await api('/api/content/publish',{contentId:publishSend.dataset.publishSend});render();showToast('Approved content sent to the publishing webhook.');return;}
    if (nav) { event.preventDefault(); showView(nav.dataset.view); return; }
    if (viewLink) { showView(viewLink.dataset.viewLink); return; }
    if (event.target.closest('#simulate-change') || event.target.closest('#impact-update')) {
      const source = currentSource();
      await openImpactPreview(source.value === 100 ? 200 : source.value + 50);
      return;
    }
    if (event.target.closest('#preview-close') || event.target.closest('#preview-cancel')) { $('#impact-preview-modal').classList.add('hidden'); return; }
    if (event.target.closest('#preview-approve')) { await approveSourceChange(); return; }
    if (event.target.id === 'impact-preview-modal') { event.target.classList.add('hidden'); return; }
    if (event.target.closest('#reset-demo')) {
      try { appState = await api('/api/reset', {}); render(); showView('overview'); showToast('Demo scenario reset to the approved 100 GB fact.'); }
      catch (error) { showToast(error.message); }
      return;
    }
    const monitorCheck = event.target.closest('[data-monitor-check]');
    if (monitorCheck) { monitorCheck.disabled = true; appState = await api('/api/monitors/check', { monitorId: monitorCheck.dataset.monitorCheck }); render(); showToast('Page check complete.'); return; }
    const monitorReview = event.target.closest('[data-monitor-review]');
    if (monitorReview) {
      const card = monitorReview.closest('[data-monitor-card]');
      const note = card?.querySelector('.monitor-review-note')?.value?.trim() || '';
      if (note.length < 8) { showToast('Add a reviewer note of at least 8 characters.'); return; }
      const monitorId = monitorReview.dataset.monitorId;
      const wasInitial = appState.monitors.find(row => row.id === monitorId)?.pending?.initial === true;
      appState = await api('/api/monitors/review', { monitorId, action: monitorReview.dataset.monitorReview, note });
      const updatedMonitor = appState.monitors.find(row => row.id === monitorId);
      render();
      showToast(monitorReview.dataset.monitorReview === 'flag-linked'
        ? updatedMonitor?.status === 'current' ? 'No open linked items; snapshot approved after review.' : 'Linked items queued; the monitor stays pending until reviews close.'
        : wasInitial ? 'Initial snapshot approved; monitoring is active.' : 'Change recorded; approved guidance left unchanged.'); return;
    }
    const approveSourceButton = event.target.closest('[data-approve-source]');
    if (approveSourceButton) { appState = await api('/api/sources/approve', { sourceId: approveSourceButton.dataset.approveSource }); render(); showToast('Source approved and available for content review.'); return; }
    if (resolveButton) {
      const itemCard = resolveButton.closest('.queue-item');
      const note = itemCard?.querySelector('.resolution-note')?.value?.trim() || '';
      const revisedText = itemCard?.querySelector('.revised-content')?.value || '';
      if (resolveButton.dataset.resolve === 'exception' && !note) { showToast('Add a reason before approving an exception.'); return; }
      appState = await api('/api/review/resolve', { contentId: resolveButton.dataset.contentId, action: resolveButton.dataset.resolve, note, revisedText });
      render(); showToast(resolveButton.dataset.resolve === 'revise' ? 'Content revised to match the current source.' : 'Exception recorded for reviewer follow-up.'); return;
    }
    if (openReview) { showView('content'); return; }
    if (event.target.closest('[data-action="open-review"]')) showView('content');
  } catch (error) { const monitorButton = event.target.closest('[data-monitor-check]'); if (monitorButton) monitorButton.disabled = false; showToast(error.message); }
});

document.addEventListener('submit', async event => {
  const submittedForm = event.target;
  if (submittedForm.dataset.submitting === 'true') { event.preventDefault(); return; }
  submittedForm.dataset.submitting = 'true';
  const submitButton = submittedForm.querySelector('button[type="submit"]');
  if (submitButton) submitButton.disabled = true;
  try {
  if(event.target.id==='logo-upload-form'){
    event.preventDefault();const form=new FormData(event.target);const file=form.get('file');
    try{const upload=await uploadPrivateFile(file,'logos');appState=await api('/api/assets/logo',{sourceId:form.get('sourceId')||undefined,name:file.name,...upload,mimeType:file.type,guidance:form.get('guidance')});render();event.target.reset();showToast('Logo or new logo version submitted for approval.');}catch(error){showToast(error.message);}
  }
  if(event.target.id==='workspace-invite-form'){
    event.preventDefault();const form=new FormData(event.target);
    try{const result=await api('/api/workspace/invite',{email:form.get('email'),role:form.get('role')});appState=result.state;render();$('#workspace-invite-result').innerHTML=`<div class="invite-link-result"><b>Invitation link</b><input readonly value="${escapeHtml(result.inviteUrl)}"><small>Share this link with ${escapeHtml(result.email)}. It expires in ${result.expiresInDays} days.</small></div>`;event.target.reset();}catch(error){showToast(error.message);}
  }
  if(event.target.id==='publishing-config-form'){
    event.preventDefault();const form=new FormData(event.target);
    try{appState=await api('/api/integrations/publishing/configure',{url:form.get('url'),secret:form.get('secret')});render();event.target.reset();showToast('Reviewer-gated webhook saved.');}catch(error){showToast(error.message);}
  }
  if (event.target.id === 'document-upload-form') {
    event.preventDefault(); const form = new FormData(event.target); const file = form.get('file');
    try { const upload = await uploadPrivateFile(file,'policies'); appState = await api('/api/documents/ingest', { name:file.name, ...upload, language:form.get('language') || 'en', ocrConsent:form.get('ocrConsent') === 'on' }); render(); event.target.reset(); showToast('Document extracted. Verify every OCR-assisted quote against the original before approval.'); }
    catch (error) { showToast(error.message); }
  }
  if (event.target.id === 'image-review-form') {
    event.preventDefault(); const form = new FormData(event.target); const file = form.get('file');
    try { const upload = await uploadPrivateFile(file,'images'); appState = await api('/api/images/review', { name:file.name, ...upload, mimeType:file.type, logoSourceId:form.get('logoSourceId') || undefined, context:form.get('context'), aiConsent:form.get('aiConsent') === 'on' }); render(); event.target.reset(); showToast('Visual review saved. Verify the advisory findings manually.'); }
    catch (error) { showToast(error.message); }
  }
  if (event.target.id === 'source-update-form') {
    event.preventDefault();
    const value = Number($('#source-value-input').value);
    try { await openImpactPreview(value); }
    catch (error) { showToast(error.message); }
  }
  if (event.target.id === 'content-form') {
    event.preventDefault();
    const form = new FormData(event.target);
    try {
      appState = await api('/api/content/analyze', { title: form.get('title'), channel: form.get('channel'), campaign:form.get('campaign'),language:form.get('language')||'en',sourceId: form.get('sourceId'), body: form.get('body'), aiConsent: form.get('aiConsent') === 'yes' });
      render(); event.target.reset();
      const latest = appState.content[0];
      showToast(latest.status === 'needs_review' ? 'Review created with an evidence link.' : 'Content matches the current approved fact.');
    } catch (error) { showToast(error.message); }
  }
  if (event.target.id === 'source-create-form') {
    event.preventDefault();
    const form = new FormData(event.target);
    try { appState = await api('/api/sources/create', { title: form.get('title'), kind: form.get('kind'), language:form.get('language')||'en',guidance: form.get('guidance') }); render(); event.target.reset(); showToast('New source saved as pending approval.'); }
    catch (error) { showToast(error.message); }
  }
  if (event.target.id === 'monitor-create-form') {
    event.preventDefault();
    const form = new FormData(event.target);
    try { appState = await api('/api/monitors/create', { title: form.get('title'), url: form.get('url'), sourceType: form.get('sourceType') || 'webpage', sourceId: form.get('sourceId'), scheduleMinutes: Number(form.get('scheduleMinutes')) }); render(); event.target.reset(); showToast('Initial snapshot captured. Approve it to start scheduled checks.'); }
    catch (error) { showToast(error.message); }
  }
  if (event.target.id === 'evaluation-label-form') {
    event.preventDefault(); const form = new FormData(event.target);
    try { appState = await api('/api/evaluation/label', { text: form.get('text'), sourceId: form.get('sourceId'), expected: form.get('expected') }); evaluationSummary = await api('/api/evaluation/summary'); render(); event.target.reset(); showToast('Reviewer label saved; quality metrics updated.'); }
    catch (error) { showToast(error.message); }
  }
  } finally {
    delete submittedForm.dataset.submitting;
    if (submitButton) submitButton.disabled = false;
  }
});

document.addEventListener('change', event => { if (event.target.id === 'content-source') updateSelectedSourceHint(); });
document.addEventListener('change',async event=>{const select=event.target.closest('[data-member-role]');if(!select)return;try{appState=await api('/api/workspace/member-role',{userId:select.dataset.memberRole,role:select.value});render();showToast('Workspace role updated.');}catch(error){showToast(error.message);render();}});
document.addEventListener('change',async event=>{const select=event.target.closest('[data-review-assignment]');if(!select)return;try{appState=await api('/api/content/assign',{contentId:select.dataset.reviewAssignment,userId:select.value});render();showToast(select.value?'Reviewer assigned.':'Reviewer assignment cleared.');}catch(error){showToast(error.message);render();}});
document.addEventListener('change',async event=>{if(event.target.id!=='workspace-selector'||!event.target.value)return;const id=event.target.value;sessionStorage.setItem('dante-workspace-id',id);window.parent.postMessage({type:'dante-workspace-select',workspaceId:id},window.location.origin);try{appState=await api('/api/state');render();showToast(`Switched to ${event.target.selectedOptions[0]?.textContent||'workspace'}.`);}catch(error){showToast(error.message);}});
document.addEventListener('input', event => { if (event.target.id === 'source-search') renderSourceLibrary(); });

async function boot() {
  try { await authReady; [appState, integrationConfig] = await Promise.all([api('/api/state'), api('/api/config')]); render(); }
  catch (error) { document.body.innerHTML = `<main style="font:14px Segoe UI,Arial;padding:50px;color:#202334"><h1>Dante could not load</h1><p>${escapeHtml(error.message)}</p></main>`; }
  if (appState && !window.DanteDemo?.standalone) { try { evaluationSummary = await api('/api/evaluation/summary'); renderEvaluation(); } catch {} }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    if (!file || typeof file.size !== 'number') return reject(new Error('Choose a file to upload.'));
    if (file.size > 3 * 1024 * 1024) return reject(new Error('This deployment accepts files up to 3 MB. Compress the file or use a smaller export.'));
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.readAsDataURL(file);
  });
}

async function uploadPrivateFile(file, area) {
  if (!file || typeof file.size !== 'number') throw new Error('Choose a file to upload.');
  // The standalone local prototype has no Supabase session; preserve its small-file path.
  if (window.DanteDemo?.standalone || !integrationConfig.supabaseConnected) {
    return { data: await fileToBase64(file) };
  }
  if (file.size > 10 * 1024 * 1024) throw new Error('Files must be 10 MB or smaller.');
  const token = sessionStorage.getItem('dante-access-token');
  const workspaceId = appState?.workspaceAccess?.workspaceId || sessionStorage.getItem('dante-workspace-id');
  if (!token || !workspaceId || !integrationConfig.supabaseUrl || !integrationConfig.supabasePublishableKey) {
    throw new Error('Secure upload is unavailable. Refresh the workspace and sign in again.');
  }
  const cleanName = String(file.name || 'upload').replace(/[^\w.-]+/g, '-').slice(-120) || 'upload';
  const storagePath = `${workspaceId}/${area}/${crypto.randomUUID()}/${cleanName}`;
  const encodedPath = storagePath.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${integrationConfig.supabaseUrl.replace(/\/$/, '')}/storage/v1/object/dante-sources/${encodedPath}`, {
    method: 'POST',
    headers: {
      apikey: integrationConfig.supabasePublishableKey,
      Authorization: `Bearer ${token}`,
      'Content-Type': file.type || 'application/octet-stream',
      'x-upsert': 'false'
    },
    body: file,
    cache: 'no-store'
  });
  if (!response.ok) {
    if (response.status === 413) throw new Error('Supabase rejected the file size. Keep uploads at or below 10 MB.');
    if (response.status === 401 || response.status === 403) throw new Error('Your workspace role cannot upload this file, or your sign-in expired.');
    throw new Error('Could not save the file to private workspace storage. Check the Supabase storage migration and retry.');
  }
  return { storagePath };
}
boot();
