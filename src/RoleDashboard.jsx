import { useCallback, useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import { apiRequest } from './api.js';
import StockBreakdown from './StockBreakdown.jsx';

const ITEMS = ['blankets', 'jackets', 'caps', 'socks', 'gloves'];
const labels = { NGO: ['Overview', 'My shelters', 'Relief requests', 'Incoming deliveries', 'Notifications'], DISTRIBUTOR: ['Overview', 'My collection centres', 'Receive donations', 'Pickup handovers', 'Stock history', 'Notifications'], VOLUNTEER: ['Overview', 'Available assignments', 'My deliveries', 'Delivery history', 'Activity', 'Notifications'] };
const post = (body) => ({ method: 'POST', body: JSON.stringify(body) });
const card = 'rounded-xl border border-slate-200 bg-white p-4 shadow-sm';

export default function RoleDashboard({ user }) {
  const tabs = labels[user.role] ?? [];
  const [tab, setTab] = useState('Overview');
  const [dashboard, setDashboard] = useState(null);
  const [requests, setRequests] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ shelter_id: '', affected_people: 20, severity: 'HIGH', stock_on_site: { blankets: 0, jackets: 0, caps: 0, socks: 0, gloves: 0 }, reason: '', needs: { blankets: 20, jackets: 0, caps: 0, socks: 0, gloves: 0 } });
  const [stock, setStock] = useState({ point_id: '', blankets: 0, jackets: 0, caps: 0, socks: 0, gloves: 0 });
  const [otp, setOtp] = useState({});
  const refresh = useCallback(async () => {
    try {
      const [data, req, notif, audit] = await Promise.all([apiRequest('/dashboard'), apiRequest('/requests'), apiRequest('/notifications'), user.role === 'NGO' ? Promise.resolve({ audit_logs: [] }) : apiRequest('/audit-logs')]);
      setDashboard(data); setRequests(req.requests ?? []); setNotifications(notif.notifications ?? []); setError('');
      setAuditLogs(audit.audit_logs ?? []);
      setForm((old) => ({ ...old, shelter_id: data.shelters?.some((s) => s.shelter_id === old.shelter_id) ? old.shelter_id : data.shelters?.[0]?.shelter_id ?? '' }));
      setStock((old) => ({ ...old, point_id: data.collection_points?.some((p) => p.point_id === old.point_id) ? old.point_id : data.collection_points?.[0]?.point_id ?? '' }));
    } catch (e) { setError(e.message); }
  }, [setForm, setStock, user.role]);
  useEffect(() => { const startup = window.setTimeout(refresh, 0); const timer = window.setInterval(refresh, 15000); return () => { window.clearTimeout(startup); window.clearInterval(timer); }; }, [refresh]);
  const act = async (path, options, message) => { setBusy(true); try { await apiRequest(path, options); window.alert(message); await refresh(); } catch (e) { setError(e.message); } finally { setBusy(false); } };
  if (!dashboard) return <main className="p-6" role="status">{error || "Loading your workspace…"} {error && <button className="action" onClick={refresh}>Retry</button>}</main>;
  const deliveries = dashboard.deliveries ?? [];
  const active = deliveries.filter((d) => !['RECEIVED', 'VERIFIED', 'DELIVERED', 'COMPLETED', 'ASSIGNMENT_DECLINED', 'CANCELLED'].includes(d.status));

  return <main className="mx-auto max-w-7xl space-y-5 px-5 py-6 md:px-8">
    <div><p className="text-xs font-bold uppercase tracking-widest text-blue-700">{user.role} workspace</p><h2 className="mt-1 text-2xl font-bold">{user.role === 'NGO' ? 'Shelter needs and incoming relief' : user.role === 'DISTRIBUTOR' ? 'Collection centre operations' : 'Assigned relief deliveries'}</h2></div>
    {error && <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error} <button className="ml-2 underline" onClick={refresh}>Retry</button></div>}
    <nav className="flex flex-wrap gap-2">{tabs.map((t) => <button key={t} onClick={() => setTab(t)} className={`rounded-lg px-3 py-2 text-sm font-semibold ${tab === t ? 'bg-slate-900 text-white' : 'border bg-white text-slate-600'}`}>{t === 'Notifications' && <Bell className="mr-1 inline h-4 w-4" />}{t}{t === 'Notifications' && notifications.some((n) => !n.read) ? ' · ' + notifications.filter((n) => !n.read).length : ''}</button>)}</nav>
    {tab === 'Overview' && <><section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{(user.role === 'NGO' ? [['My active requests', requests.filter((r) => !['REJECTED', 'COMPLETED'].includes(r.status)).length], ['Awaiting approval', requests.filter((r) => ['SUBMITTED', 'INFO_REQUIRED'].includes(r.status)).length], ['Shelters', dashboard.shelters.length], ['Incoming deliveries', active.length]] : user.role === 'DISTRIBUTOR' ? [['Collection centres', dashboard.collection_points.length], ['Available blankets', dashboard.collection_points.reduce((n, p) => n + (p.inventory?.blankets ?? 0) - (p.inventory?.reserved?.blankets ?? 0) - (p.inventory?.damaged?.blankets ?? 0), 0)], ['Reserved blankets', dashboard.collection_points.reduce((n, p) => n + (p.inventory?.reserved?.blankets ?? 0), 0)], ['Pickup handovers', deliveries.filter((d) => d.status === 'ACCEPTED').length]] : [['Available assignments', deliveries.filter((d) => d.status === 'ASSIGNED').length], ['My active tasks', active.length], ['In transit', deliveries.filter((d) => d.status === 'IN_TRANSIT').length], ['Completed', deliveries.filter((d) => ['COMPLETED', 'VERIFIED', 'DELIVERED'].includes(d.status)).length]]).map(([label, value]) => <div className={card} key={label}><p className="text-xs text-slate-500">{label}</p><p className="mt-2 text-2xl font-bold">{value}</p></div>)}</section>
      {user.role === 'NGO' && <section className={card}><h3 className="font-semibold">Submit a relief request</h3><RequestForm form={form} setForm={setForm} shelters={dashboard.shelters} submit={(e) => { e.preventDefault(); act('/requests', post(form), 'Request submitted to the coordinator queue.'); }} busy={busy} /> </section>}
      {user.role === 'DISTRIBUTOR' && <StockForm stock={stock} setStock={setStock} points={dashboard.collection_points} submit={(e) => { e.preventDefault(); const { point_id, ...items } = stock; act(`/collection-points/${encodeURIComponent(point_id)}/inventory`, post({ ...items, verified: true }), 'Donation received into centre stock.'); }} busy={busy} />}
      <section className={card}><h3 className="mb-3 font-semibold">{user.role === 'NGO' ? 'My shelters' : user.role === 'DISTRIBUTOR' ? 'My collection centres' : 'Current deliveries'}</h3>{user.role === 'NGO' ? dashboard.shelters.map((s) => <p className="border-t py-3 text-sm" key={s.shelter_id}>{s.name} · needs {s.needs?.blankets ?? 0} blankets, {s.needs?.jackets ?? 0} jackets</p>) : user.role === 'DISTRIBUTOR' ? dashboard.collection_points.map((p) => <p className="border-t py-3 text-sm" key={p.point_id}>{p.name} · blankets {p.inventory?.blankets ?? 0} · jackets {p.inventory?.jackets ?? 0}</p>) : deliveries.map((d) => <Delivery key={d.delivery_id} delivery={d} role={user.role} act={act} otp={otp} setOtp={setOtp} />)}</section></>}
    {tab === 'My shelters' && <section className={card}>{dashboard.shelters.map((s) => <p className="border-b py-3" key={s.shelter_id}><b>{s.name}</b><span className="ml-3 text-sm text-slate-600">{JSON.stringify(s.needs)}</span></p>)}</section>}
    {tab === 'Relief requests' && <section className={card}><h3 className="mb-3 font-semibold">My relief requests</h3>{requests.map((r) => <div className="border-t py-3 text-sm" key={r.request_id}><b>{r.priority}</b> · {r.status} · {r.request_id} · {JSON.stringify(r.requested_needs)}{r.review_reason && <p className="text-slate-600">{r.review_reason}</p>}{r.status === 'INFO_REQUIRED' && <button className="action mt-2" onClick={() => { const response = window.prompt('Provide the requested information:'); if (response) act('/requests/' + r.request_id + '/respond', post({ response }), 'Response sent to coordinator.'); }}>Respond</button>}</div>)}</section>}
    {tab === 'My collection centres' && <section className={card}><StockBreakdown points={dashboard.collection_points} /></section>}
    {tab === 'Receive donations' && <StockForm stock={stock} setStock={setStock} points={dashboard.collection_points} submit={(e) => { e.preventDefault(); const { point_id, ...items } = stock; act(`/collection-points/${encodeURIComponent(point_id)}/inventory`, post({ ...items, verified: true }), 'Donation received into centre stock.'); }} busy={busy} />}
    {['Available assignments', 'My deliveries', 'Delivery history', 'Pickup handovers', 'Incoming deliveries'].includes(tab) && <section className="space-y-3">{deliveries.filter((d) => tab === 'Available assignments' ? d.status === 'ASSIGNED' : tab === 'Delivery history' ? ['COMPLETED', 'VERIFIED', 'DELIVERED'].includes(d.status) : tab === 'Pickup handovers' ? d.status === 'ACCEPTED' : tab === 'Incoming deliveries' ? ['PICKUP_CONFIRMED', 'IN_TRANSIT', 'RECEIPT_PENDING'].includes(d.status) : true).map((d) => <Delivery key={d.delivery_id} delivery={d} role={user.role} act={act} otp={otp} setOtp={setOtp} />)}</section>}
    {tab === 'Notifications' && <section className={card}><div className="mb-3 flex justify-between"><h3 className="font-semibold">Notifications ({notifications.filter((n) => !n.read).length} unread)</h3><button className="text-sm underline" onClick={() => act('/notifications/read-all', post({}), 'Notifications marked read.')}>Mark all read</button></div>{notifications.map((n) => <button key={n.notification_id} onClick={() => act(`/notifications/${encodeURIComponent(n.notification_id)}/read`, { method: 'PATCH', body: '{}' }, 'Notification marked read.')} className="block w-full border-t py-3 text-left"><b>{n.title}</b> <span className="text-xs text-slate-500">· {n.created_at}</span><p className="text-sm">{n.message}</p></button>)}</section>}
    {['Stock history', 'Activity'].includes(tab) && <section className={card}><h3 className="mb-3 font-semibold">My activity history</h3>{auditLogs.map((entry) => <p className="border-t py-3 text-sm" key={entry.event_id}><b>{entry.action}</b> · {entry.target_id} · {new Date(entry.timestamp).toLocaleString()}</p>)}</section>}
  </main>;
}

function RequestForm({ form, setForm, shelters, submit, busy }) {
  return <form onSubmit={submit} className="mt-4 space-y-4">
    <div className="grid gap-3 sm:grid-cols-3">
      <label className="text-xs">Shelter<select required className="control mt-1" value={form.shelter_id} onChange={(e) => setForm({ ...form, shelter_id: e.target.value })}>{shelters.map((s) => <option value={s.shelter_id} key={s.shelter_id}>{s.name}</option>)}</select></label>
      <label className="text-xs">Affected people<input className="control mt-1" type="number" min="1" value={form.affected_people} onChange={(e) => setForm({ ...form, affected_people: Number(e.target.value) })} /></label>
      <label className="text-xs">Exposure severity<select className="control mt-1" value={form.severity} onChange={(e) => setForm({ ...form, severity: e.target.value })}>{['CRITICAL', 'HIGH', 'MODERATE', 'LOW'].map((v) => <option key={v}>{v}</option>)}</select></label>
    </div>
    <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">{ITEMS.map((item) => <div className="space-y-2" key={item}>
      <label className="text-xs capitalize">{item} requested<input className="control mt-1" type="number" min="0" value={form.needs[item]} onChange={(e) => setForm({ ...form, needs: { ...form.needs, [item]: Number(e.target.value) } })} /></label>
      <label className="text-xs">Already on site<input className="control mt-1" type="number" min="0" value={form.stock_on_site?.[item] ?? 0} onChange={(e) => setForm({ ...form, stock_on_site: { ...form.stock_on_site, [item]: Number(e.target.value) } })} /></label>
    </div>)}</div>
    <label className="block text-xs">Reason<textarea required minLength="8" className="control mt-1" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></label>
    <button disabled={busy || !form.shelter_id} className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">Submit request</button>
  </form>;
}
function StockForm({ stock, setStock, points, submit, busy }) { return <section className={card}><h3 className="font-semibold">Receive verified donated stock</h3><form onSubmit={(e) => { e.preventDefault(); if (window.confirm('Confirm these donated quantities were physically verified?')) submit(e); }} className="mt-3 grid gap-3 sm:grid-cols-3 lg:grid-cols-6"><select required className="control" value={stock.point_id} onChange={(e) => setStock({ ...stock, point_id: e.target.value })}>{points.map((p) => <option key={p.point_id} value={p.point_id}>{p.name}</option>)}</select>{ITEMS.map((item) => <label className="text-xs capitalize" key={item}>{item}<input className="control mt-1" type="number" min="0" value={stock[item]} onChange={(e) => setStock({ ...stock, [item]: Number(e.target.value) })} /></label>)}<button disabled={busy} className="rounded-lg bg-slate-900 px-4 py-2 text-sm text-white">Record donation</button></form></section>; }
function enterQuantities(defaults) {
  const values = {};
  for (const item of ITEMS) {
    const answer = window.prompt(`Actual ${item} quantity:`, String(defaults?.[item] ?? 0));
    if (answer === null) return null;
    values[item] = Number(answer);
  }
  return values;
}
function Delivery({ delivery: d, role, act, otp, setOtp }) {
  const pickup = () => {
    const items = enterQuantities(d.items);
    if (items) act(`/deliveries/${d.delivery_id}/pickup`, post({ items }), 'Pickup and stock handover confirmed.');
  };
  const deliver = () => {
    const items = enterQuantities(d.picked_items ?? d.items);
    if (!items) return;
    const evidence_ref = window.prompt('Delivery evidence reference (photo or handover record):');
    if (evidence_ref?.trim()) act(`/deliveries/${d.delivery_id}/delivered`, post({ items, evidence_ref }), 'Receipt confirmation sent to shelter.');
  };
  const receive = () => {
    const items = enterQuantities(d.actual_delivered ?? d.picked_items ?? d.items);
    if (!items) return;
    const hasShortage = ITEMS.some((item) => items[item] < (d.picked_items?.[item] ?? d.items?.[item] ?? 0));
    const damaged_items = hasShortage ? enterQuantities({}) : {};
    if (!damaged_items) return;
    const reason = window.prompt('Describe any missing or damaged supplies (leave blank if complete):');
    if (reason === null) return;
    act(`/deliveries/${d.delivery_id}/receipt`, post({ otp: otp[d.delivery_id], items, damaged_items, reason }), 'Receipt confirmed.');
  };
  const report = () => {
    const reason = window.prompt('Describe the delivery issue:');
    if (reason?.trim()) act(`/deliveries/${d.delivery_id}/exceptions`, post({ reason, severity: 'HIGH' }), 'Issue reported to coordinator.');
  };
  return <article className={card}>
    <div className="flex flex-wrap items-start justify-between gap-2"><div><b>{d.delivery_id}</b><p className="text-sm text-slate-600">{d.point_id} → {d.shelter_id} · {JSON.stringify(d.items)}</p></div><span className="rounded bg-slate-100 px-2 py-1 text-xs font-semibold">{d.status}</span></div>
    <div className="mt-3 flex flex-wrap gap-2">
      {role === 'VOLUNTEER' && d.status === 'ASSIGNED' && <><button className="action" onClick={() => act(`/deliveries/${d.delivery_id}/accept`, post({}), 'Assignment accepted.')}>Accept</button><button className="action" onClick={() => { const reason = window.prompt('Reason for declining?'); if (reason) act(`/deliveries/${d.delivery_id}/decline`, post({ reason }), 'Assignment declined.'); }}>Decline</button></>}
      {role === 'DISTRIBUTOR' && d.status === 'ACCEPTED' && <button className="action" onClick={pickup}>Confirm pickup</button>}
      {role === 'VOLUNTEER' && d.status === 'PICKUP_CONFIRMED' && <button className="action" onClick={() => act(`/deliveries/${d.delivery_id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'IN_TRANSIT' }) }, 'Route started.')}>Start route</button>}
      {role === 'VOLUNTEER' && d.status === 'IN_TRANSIT' && <button className="action" onClick={deliver}>Record delivery</button>}
      {role === 'VOLUNTEER' && d.status === 'RECEIPT_PENDING' && <button className="action" onClick={() => { if (d.evidence_ref) act('/deliveries/' + d.delivery_id + '/delivered', post({ items: d.actual_delivered, evidence_ref: d.evidence_ref }), 'Receipt code resent.'); }}>Resend receipt code</button>}
      {role === 'VOLUNTEER' && !['COMPLETED', 'CANCELLED'].includes(d.status) && <button className="action danger" onClick={report}>Report issue</button>}
      {role === 'NGO' && d.status === 'RECEIPT_PENDING' && <><input className="control w-32" placeholder="Receiver OTP" value={otp[d.delivery_id] ?? ''} onChange={(e) => setOtp({ ...otp, [d.delivery_id]: e.target.value })} /><button className="action" onClick={receive}>Confirm receipt</button></>}
    </div>
  </article>;
}
