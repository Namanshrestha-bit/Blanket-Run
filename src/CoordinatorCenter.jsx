import { AllocationForm, AssignmentForm } from './DispatchForms.jsx';
import { useCallback, useEffect, useState } from 'react';
import { Activity, AlertTriangle, BarChart3, Bell, Boxes, Building2, ClipboardList, Truck, Users } from 'lucide-react';
import { apiRequest } from './api.js';
import CoordinatorReports from './CoordinatorReports.jsx';
import StockBreakdown from './StockBreakdown.jsx';

const TABS = [
  ['overview', 'Overview', Activity], ['inventory', 'Inventory', Boxes], ['shelters', 'Shelters', Building2],
  ['requests', 'Request Queue', ClipboardList], ['deliveries', 'Deliveries', Truck], ['volunteers', 'Volunteers', Users], ['issues', 'Issues', AlertTriangle],
  ['reports', 'Reports', BarChart3], ['audit-logs', 'Audit Logs', ClipboardList],
  ['notifications', 'Notifications', Bell],
];

export default function CoordinatorCenter({ user, onExit }) {
  const [activeTab, setActiveTab] = useState('overview');
  const [data, setData] = useState(null);
  const [auditLogs, setAuditLogs] = useState([]);
  const [requests, setRequests] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [reason, setReason] = useState('');
  const [pointId, setPointId] = useState('');
  const [item, setItem] = useState('blankets');
  const [category, setCategory] = useState('physical');
  const [delta, setDelta] = useState('');
  const [evidence, setEvidence] = useState('');
  const [transferTarget, setTransferTarget] = useState('');
  const [transferQuantity, setTransferQuantity] = useState('');
  const [transferReason, setTransferReason] = useState('');

  const refresh = useCallback(async () => {
    setError('');
    try {
      const summary = await apiRequest('/coordinator/summary');
      setData(summary);
      const requestResult = await apiRequest('/requests');
      setRequests(requestResult.requests ?? []);
      const notificationResult = await apiRequest('/notifications');
      setNotifications(notificationResult.notifications ?? []);
      if (summary.collection_points?.length && !summary.collection_points.some((p) => p.point_id === pointId)) setPointId(summary.collection_points[0].point_id);
      if (activeTab === 'audit-logs' || activeTab === 'reports') {
        const result = await apiRequest('/audit-logs');
        setAuditLogs(result.audit_logs ?? []);
      }
    } catch (err) { setError(err.message); }
  }, [activeTab, pointId]);

  useEffect(() => { const startup = window.setTimeout(refresh, 0); const timer = window.setInterval(refresh, 15000); return () => { window.clearTimeout(startup); window.clearInterval(timer); }; }, [refresh]);

  const act = async (key, path, options, success) => {
    setBusyId(key);
    try { await apiRequest(path, options); setReason(''); setDelta(''); setEvidence(''); await refresh(); window.alert(success); }
    catch (err) { setError(err.message); }
    finally { setBusyId(''); }
  };
  const post = (body) => ({ method: 'POST', body: JSON.stringify(body) });
  const reviewRequest = (request, decision) => {
    const priority = window.prompt('Confirm priority (P0, P1, P2 or P3):', request.priority);
    if (!priority) return;
    const reason = decision === 'APPROVED' && priority === request.priority ? '' : window.prompt(`Reason for ${decision.toLowerCase().replace('_', ' ')} or priority override?`);
    if ((decision !== 'APPROVED' || priority !== request.priority) && !reason?.trim()) return;
    const approved_needs = decision === 'PARTIALLY_APPROVED' ? Object.fromEntries(Object.entries(request.requested_needs).map(([item, amount]) => [item, Number(window.prompt(`Approve ${item} (max ${amount})`, String(amount)) ?? 0)])) : undefined;
    act(`review-${request.request_id}`, `/requests/${encodeURIComponent(request.request_id)}/review`, post({ decision, reason: reason?.trim() ?? '', approved_needs, priority }), `Request ${decision.toLowerCase().replace('_', ' ')}.`);
  };
  const reroute = (delivery) => {
    const candidates = requests.filter((r) => r.request_id !== delivery.request_id && ['APPROVED', 'PARTIALLY_APPROVED', 'ALLOCATED'].includes(r.status));
    const requestId = window.prompt(`Destination approved request ID: ${candidates.map((r) => r.request_id).join(', ')}`);
    if (!requestId) return;
    const reason = window.prompt('Reason for rerouting (required):');
    if (reason?.trim()) act('reroute-' + delivery.delivery_id, '/deliveries/' + encodeURIComponent(delivery.delivery_id) + '/reroute', post({ request_id: requestId.trim(), reason }), 'Delivery rerouted.');
  };

  const adjustStock = (event) => {
    event.preventDefault();
    act('stock', '/inventory/adjustments', post({ point_id: pointId, item, category, delta: Number(delta), reason, evidence }), 'Inventory adjustment recorded.');
  };
  const transferStock = (event) => {
    event.preventDefault();
    act('transfer', '/inventory/transfers', post({ from_point_id: pointId, to_point_id: transferTarget, item, quantity: Number(transferQuantity), reason: transferReason }), 'Stock transfer committed and audited.');
    setTransferQuantity('');
    setTransferReason('');
  };
  const changePriority = (shelterId, priority) => {
    const note = window.prompt(`Reason for setting ${priority} priority?`);
    if (note?.trim()) act(`priority-${shelterId}`, `/shelters/${encodeURIComponent(shelterId)}/priority`, post({ priority, reason: note.trim() }), 'Shelter priority updated and audited.');
  };
  const overrideNeeds = (shelter) => {
    const blankets = window.prompt('Approved remaining blankets:', String(shelter.needs?.blankets ?? 0));
    if (blankets === null) return;
    const jackets = window.prompt('Approved remaining jackets:', String(shelter.needs?.jackets ?? 0));
    if (jackets === null) return;
    const note = window.prompt('Reason for the operational override (required):');
    if (note?.trim()) act(`needs-${shelter.shelter_id}`, `/shelters/${encodeURIComponent(shelter.shelter_id)}/needs/override`, post({ blankets: Number(blankets), jackets: Number(jackets), reason: note.trim() }), 'Operational need updated. Reported NGO request was preserved.');
  };
  const cancelDelivery = (deliveryId) => {
    const note = window.prompt('Why is this pending delivery being cancelled?');
    if (note?.trim()) act(`cancel-${deliveryId}`, `/deliveries/${encodeURIComponent(deliveryId)}/cancel`, post({ reason: note.trim() }), 'Pending delivery cancelled. Uncollected stock and shelter need were restored.');
  };
  const resolveIssue = (issueId) => {
    const note = window.prompt('Resolution note (required):');
    if (note?.trim()) act(`resolve-${issueId}`, `/coordinator/issues/${encodeURIComponent(issueId)}/resolve`, post({ reason: note.trim() }), 'Issue resolution recorded.');
  };
  const toggleVolunteer = (volunteer) => {
    const note = window.prompt(`Reason to ${volunteer.suspended ? 'reinstate' : 'suspend'} ${volunteer.name}?`);
    if (note?.trim()) act(`volunteer-${volunteer.volunteer_id}`, `/coordinator/volunteers/${encodeURIComponent(volunteer.volunteer_id)}/suspension`, post({ suspended: !volunteer.suspended, reason: note.trim() }), 'Volunteer eligibility updated and audited.');
  };

  if (!data) return <div className="p-6"><p className="text-sm text-slate-500">Loading Relief Operations Control Center…</p>{error && <p className="mt-3 text-sm text-red-700">{error}</p>}<button onClick={onExit} className="mt-4 rounded-lg border border-slate-300 px-3 py-2 text-sm">Sign out</button></div>;
  const activeDeliveries = data.deliveries.filter((d) => ['CLAIMED', 'ALLOCATED', 'ASSIGNED', 'ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'RECEIPT_PENDING', 'RECEIVED', 'NEEDS_REROUTE'].includes(d.status));
  const totalStock = data.metrics.total_stock;

  return <div className="min-h-screen bg-slate-50 text-slate-900">
    <header className="border-b border-slate-200 bg-slate-950 px-5 py-5 text-white md:px-8">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
        <div><p className="text-xs font-semibold uppercase tracking-[.2em] text-cyan-300">Relief Operations Controller</p><h1 className="mt-1 text-2xl font-bold">Control Center</h1><p className="mt-1 text-sm text-slate-300">Network monitoring · {user.region ?? 'Assigned region'} · Signed in as {user.name}</p></div>
        <button onClick={onExit} className="rounded-lg border border-slate-600 px-3 py-2 text-sm hover:bg-slate-800">Sign out</button>
      </div>
    </header>
    <div className="sticky top-0 z-10 border-b border-slate-200 bg-white px-4 shadow-sm"><nav className="mx-auto flex max-w-7xl gap-1 overflow-x-auto py-2" aria-label="Coordinator modules">
      {TABS.map(([id, title, Icon]) => <button key={id} onClick={() => setActiveTab(id)} aria-current={activeTab === id ? 'page' : undefined} className={`flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium ${activeTab === id ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'}`}><Icon className="h-4 w-4" />{title}</button>)}
    </nav></div>
    <main className="mx-auto max-w-7xl space-y-5 p-4 md:p-7">
      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</div>}
      {activeTab === 'overview' && <>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><Metric label="Network stock units" value={totalStock} /><Metric label="Remaining shelter needs" value={data.metrics.open_needs} /><Metric label="Active deliveries" value={data.metrics.active_deliveries} /><Metric label="Open operational issues" value={data.metrics.unresolved_issues} alert={data.metrics.unresolved_issues > 0} /></div>
        <Panel title="Priority request queue">{requests.filter((r) => ['SUBMITTED', 'INFO_REQUIRED'].includes(r.status)).slice(0, 6).map((r) => <Row key={r.request_id} title={r.priority + ' · ' + r.shelter_id} meta={r.affected_people + ' affected · ' + r.status} />)}<button className="action mt-3" onClick={() => setActiveTab('requests')}>Review requests</button></Panel>
        <div className="grid gap-5 lg:grid-cols-2"><Panel title="Operational alerts">{data.issues.filter((i) => i.status !== 'RESOLVED').slice(0, 8).map((issue) => <Row key={issue.issue_id} title={issue.title} meta={`${issue.severity} · ${issue.type}`} />)}{!data.issues.some((i) => i.status !== 'RESOLVED') && <Quiet>No open operational alerts.</Quiet>}</Panel><Panel title="Delivery pulse">{activeDeliveries.slice(0, 8).map((d) => <Row key={d.delivery_id} title={`${d.delivery_id} · ${d.volunteer_name}`} meta={`${d.shelter_id} · ${d.status.replaceAll('_', ' ')}`} />)}{!activeDeliveries.length && <Quiet>No active deliveries.</Quiet>}</Panel></div>
      </>}
      {activeTab === 'inventory' && <><Panel title="Network inventory"><StockBreakdown points={data.collection_points} /></Panel><Panel title="Register verified stock or correct a count"><form onSubmit={adjustStock} className="grid gap-3 md:grid-cols-5"><label className="text-xs">Centre<select className="control mt-1" value={pointId} onChange={(e) => setPointId(e.target.value)}>{data.collection_points.map((p) => <option key={p.point_id} value={p.point_id}>{p.name}</option>)}</select></label><label className="text-xs">Item<select className="control mt-1" value={item} onChange={(e) => setItem(e.target.value)}><option value="blankets">Blankets</option><option value="jackets">Jackets</option><option value="caps">Caps</option><option value="socks">Socks</option><option value="gloves">Gloves</option></select></label><label className="text-xs">Stock category<select className="control mt-1" value={category} onChange={(e) => setCategory(e.target.value)}><option value="physical">Physical</option><option value="damaged">Damaged</option></select></label><label className="text-xs">Adjustment (+ or −)<input required type="number" step="1" className="control mt-1" value={delta} onChange={(e) => setDelta(e.target.value)} /></label><label className="text-xs md:col-span-2">Reason<input required maxLength="500" className="control mt-1" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Verified donation, damage, missing stock…" /></label><label className="text-xs md:col-span-4">Supporting evidence reference<input className="control mt-1" value={evidence} onChange={(e) => setEvidence(e.target.value)} /></label><button disabled={busyId === 'stock'} className="h-10 self-end rounded-lg bg-slate-900 px-4 text-sm font-semibold text-white disabled:opacity-50">Record change</button></form><p className="mt-3 text-xs text-slate-500">Every change requires a reason and records old stock, new stock and supporting evidence reference.</p></Panel><Panel title="Transfer stock between centres"><form onSubmit={transferStock} className="grid gap-3 md:grid-cols-5"><label className="text-xs">From<select required className="control mt-1" value={pointId} onChange={(e) => setPointId(e.target.value)}>{data.collection_points.map((p) => <option key={p.point_id} value={p.point_id}>{p.name}</option>)}</select></label><label className="text-xs">To<select required className="control mt-1" value={transferTarget} onChange={(e) => setTransferTarget(e.target.value)}><option value="">Choose centre</option>{data.collection_points.filter((p) => p.point_id !== pointId).map((p) => <option key={p.point_id} value={p.point_id}>{p.name}</option>)}</select></label><label className="text-xs">Item<select className="control mt-1" value={item} onChange={(e) => setItem(e.target.value)}><option value="blankets">Blankets</option><option value="jackets">Jackets</option><option value="caps">Caps</option><option value="socks">Socks</option><option value="gloves">Gloves</option></select></label><label className="text-xs">Quantity<input required min="1" type="number" className="control mt-1" value={transferQuantity} onChange={(e) => setTransferQuantity(e.target.value)} /></label><label className="text-xs">Reason<input required maxLength="500" className="control mt-1" value={transferReason} onChange={(e) => setTransferReason(e.target.value)} /></label><button disabled={busyId === 'transfer'} className="h-10 rounded-lg bg-slate-900 px-4 text-sm font-semibold text-white">Transfer atomically</button></form></Panel></>}
      {activeTab === 'requests' && <Panel title="Need based request approvals">{requests.map((r) => <div key={r.request_id} className="border-b border-slate-100 py-4 last:border-0"><div className="flex flex-wrap justify-between gap-3"><div><b>{r.priority} · {r.shelter_id} · {r.request_id}</b><p className="text-sm text-slate-500">{r.status} · {r.affected_people} affected · {r.severity} exposure</p><p className="mt-1 text-xs text-slate-600">{r.reason}</p><p className="mt-1 text-xs text-slate-500">Requested {JSON.stringify(r.requested_needs)} · recommended score {r.priority_score}</p></div><div className="flex flex-wrap items-start gap-2">{['SUBMITTED', 'INFO_REQUIRED'].includes(r.status) && <><button className="action" onClick={() => reviewRequest(r, 'APPROVED')}>Approve</button><button className="action" onClick={() => reviewRequest(r, 'PARTIALLY_APPROVED')}>Partial approval</button><button className="action" onClick={() => reviewRequest(r, 'REJECTED')}>Reject</button><button className="action" onClick={() => reviewRequest(r, 'INFO_REQUIRED')}>Request info</button></>}{['APPROVED', 'PARTIALLY_APPROVED', 'ALLOCATED'].includes(r.status) && <AllocationForm request={r} points={data.collection_points} busy={Boolean(busyId)} reserve={body => act(r.request_id, "/requests/" + encodeURIComponent(r.request_id) + "/allocate", post(body), "Stock reserved.")} />}</div></div></div>)}{!requests.length && <Quiet>No requests in your region.</Quiet>}</Panel>}
      {activeTab === 'shelters' && <Panel title="Shelter needs and emergency priorities">{data.shelters.map((s) => <div key={s.shelter_id} className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 py-4 last:border-0"><div><b>{s.name}</b><p className="text-sm text-slate-500">{s.location?.address} · Blankets {s.needs.blankets} · Jackets {s.needs.jackets}</p><p className="mt-1 text-xs text-slate-400">Reported: {s.reported_needs?.blankets ?? '—'} blankets, {s.reported_needs?.jackets ?? '—'} jackets · Operational remaining need is separate.</p></div><div className="flex flex-wrap items-center gap-2"><span className="text-xs text-slate-500">{s.urgency}</span><button onClick={() => overrideNeeds(s)} className="action">Override need</button>{['HIGH', 'MEDIUM', 'LOW'].filter((p) => p !== s.urgency).map((p) => <button key={p} disabled={busyId === `priority-${s.shelter_id}`} onClick={() => changePriority(s.shelter_id, p)} className="rounded border border-slate-200 px-2 py-1 text-xs hover:bg-slate-100">Set {p}</button>)}</div></div>)}</Panel>}
      {activeTab === 'deliveries' && <Panel title="Dispatch and delivery control">{data.deliveries.map((d) => <div key={d.delivery_id} className="border-b border-slate-100 py-4 last:border-0"><div className="flex flex-wrap justify-between gap-3"><div><b>{d.delivery_id}</b><p className="text-sm text-slate-600">{d.volunteer_name || 'Unassigned'} · {d.point_id} → {d.shelter_id}</p><p className="text-xs text-slate-500">{d.status} · {JSON.stringify(d.items)}</p></div><div className="flex flex-wrap gap-2">{['ALLOCATED', 'ASSIGNED', 'ACCEPTED', 'ASSIGNMENT_DECLINED'].includes(d.status) && <AssignmentForm key={d.delivery_id + d.status + d.volunteer_id} delivery={d} deliveries={data.deliveries} volunteers={data.volunteers} busy={Boolean(busyId)} assign={body => act(d.delivery_id, "/deliveries/" + encodeURIComponent(d.delivery_id) + "/assign", post(body), "Volunteer assigned.")} />}{['ALLOCATED', 'ASSIGNED', 'ACCEPTED', 'ASSIGNMENT_DECLINED'].includes(d.status) && <button onClick={() => cancelDelivery(d.delivery_id)} className="action danger">Cancel before pickup</button>}{['ALLOCATED', 'ASSIGNED', 'ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'ASSIGNMENT_DECLINED'].includes(d.status) && <button onClick={() => reroute(d)} className="action">Reroute</button>}{d.status === 'RECEIVED' && <button onClick={() => act('verify-' + d.delivery_id, '/deliveries/' + encodeURIComponent(d.delivery_id) + '/verify', post({}), 'Delivery verified.')} className="action">Verify receipt</button>}</div></div></div>)}</Panel>}
      {activeTab === 'volunteers' && <Panel title="Volunteer roster and allocation">{data.volunteers.map((v) => { const workload = data.deliveries.filter((d) => d.volunteer_id === v.volunteer_id && ['CLAIMED', 'IN_TRANSIT'].includes(d.status)).length; return <div key={v.volunteer_id} className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 py-3 last:border-0"><div><b className="text-sm">{v.name} · {v.volunteer_id}</b><p className="text-xs text-slate-500">{v.availability} · {workload}/{v.max_active_deliveries ?? 3} active · {v.email} · {v.phone ?? 'No phone'}{v.suspended ? ' · Dispatch suspended' : ''}</p></div><button onClick={() => toggleVolunteer(v)} className={`action ${v.suspended ? '' : 'danger'}`}>{v.suspended ? 'Reinstate' : 'Suspend dispatch'}</button></div>; })}{!data.volunteers.length && <Quiet>No volunteer roster has been configured.</Quiet>}</Panel>}
      {activeTab === 'issues' && <Panel title="Issue resolution">{data.issues.map((issue) => <div key={issue.issue_id} className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 py-3 last:border-0"><div><b>{issue.title}</b><p className="text-xs text-slate-500">{issue.severity} · {issue.status} · {issue.issue_id}</p></div>{issue.status !== 'RESOLVED' && !issue.automatic && <button disabled={busyId === `resolve-${issue.issue_id}`} onClick={() => resolveIssue(issue.issue_id)} className="action">Resolve with note</button>}{issue.automatic && <span className="text-xs text-slate-400">Resolve the linked operational action to clear</span>}</div>)}{!data.issues.length && <Quiet>No current issues.</Quiet>}</Panel>}
      {activeTab === 'reports' && <CoordinatorReports data={data} requests={requests} auditLogs={auditLogs} />}
      {activeTab === 'notifications' && <Panel title="Notification centre"><button className="action mb-3" onClick={() => act('read-all', '/notifications/read-all', post({}), 'Notifications marked read.')}>Mark all read</button>{notifications.map((n) => <button key={n.notification_id} className="block w-full border-b py-3 text-left" onClick={() => act(n.notification_id, '/notifications/' + encodeURIComponent(n.notification_id) + '/read', { method: 'PATCH', body: '{}' }, 'Notification marked read.')}><b>{n.priority} · {n.title}</b><p className="text-sm text-slate-600">{n.message}</p></button>)}</Panel>}
      {activeTab === 'audit-logs' && <Panel title="Append-only activity history">{auditLogs.map((entry) => <div key={entry.event_id} className="border-b border-slate-100 py-3 last:border-0"><div className="flex flex-wrap justify-between gap-2"><b className="text-sm">{entry.action} · {entry.target_id}</b><time className="text-xs text-slate-500">{new Date(entry.timestamp).toLocaleString()}</time></div><p className="mt-1 text-xs text-slate-600">{entry.actor_name ?? entry.actor_role} · {entry.actor_role} · {entry.actor_id}{entry.reason ? ` · ${entry.reason}` : ''}</p>{entry.old_value !== undefined && <p className="mt-1 text-xs text-slate-500">{entry.item ?? 'Value'}: {JSON.stringify(entry.old_value)} → {JSON.stringify(entry.new_value)}</p>}</div>)}{!auditLogs.length && <Quiet>No audited actions recorded yet.</Quiet>}</Panel>}
    </main>
  </div>;
}

function Panel({ title, children }) { return <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm md:p-5"><h2 className="mb-3 font-semibold">{title}</h2>{children}</section>; }
function Row({ title, meta }) { return <div className="flex flex-wrap justify-between gap-2 border-b border-slate-100 py-3 last:border-0"><span className="text-sm font-medium">{title}</span><span className="text-xs text-slate-500">{meta}</span></div>; }
function Quiet({ children }) { return <p className="py-5 text-sm text-slate-500">{children}</p>; }
function Metric({ label, value, alert }) { return <div className={`rounded-xl border bg-white p-4 shadow-sm ${alert ? 'border-amber-300' : 'border-slate-200'}`}><p className="text-xs text-slate-500">{label}</p><p className="mt-1 text-2xl font-bold">{value.toLocaleString()}</p></div>; }
