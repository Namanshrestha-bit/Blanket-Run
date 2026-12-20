import { useState } from 'react';

export function AllocationForm({ request, points, busy, reserve }) {
  const [centre, setCentre] = useState('');
  const [quantities, setQuantities] = useState({});
  const needs = Object.entries(request.approved_needs ?? {}).map(([item, approved]) => ({
    item, remaining: approved - (request.allocated_needs?.[item] ?? 0) - (request.delivered_quantity?.[item] ?? 0),
  })).filter(row => row.remaining > 0);
  if (!needs.length) return <small>All approved units accounted for</small>;
  const point = points.find(p => p.point_id === centre);
  const rows = needs.map(({ item, remaining }) => {
    const stock = point?.inventory ?? {};
    const available = (stock[item] ?? 0) - (stock.reserved?.[item] ?? 0) - (stock.damaged?.[item] ?? 0);
    const max = Math.max(0, Math.min(available, remaining));
    return { item, remaining, available, max, value: quantities[item] ?? max };
  });
  return <form className="space-y-2" onSubmit={event => {
    event.preventDefault();
    reserve({ point_id: centre, items: Object.fromEntries(rows.map(r => [r.item, Number(r.value)])) });
  }}>
    <label className="block text-sm">Reserve from centre<select className="control" required value={centre} onChange={e => { setCentre(e.target.value); setQuantities({}); }}>
      <option value="">Select centre</option>{points.map(p => <option key={p.point_id} value={p.point_id}>{p.name}</option>)}
    </select></label>
    {point && rows.map(r => <label className="block text-sm" key={r.item}>{r.item} · {r.remaining} needed · {r.available} available
      <input className="control" type="number" required min="0" max={r.max} value={r.value} onChange={e => setQuantities({ ...quantities, [r.item]: e.target.value })} />
    </label>)}
    {point && <button className="action" disabled={busy || !rows.some(r => Number(r.value) > 0)}>Reserve stock</button>}
  </form>;
}

export function AssignmentForm({ delivery, deliveries, volunteers, busy, assign }) {
  const [selected, setSelected] = useState('');
  const [reason, setReason] = useState('');
  const eligible = volunteers.map(v => ({
    ...v, load: deliveries.filter(d => d.volunteer_id === v.volunteer_id && ['ASSIGNED', 'ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT'].includes(d.status)).length,
  })).filter(v => !v.suspended && v.availability === 'AVAILABLE' && v.load < (v.max_active_deliveries ?? 3) && (v.volunteer_id !== delivery.volunteer_id || delivery.status === 'ASSIGNMENT_DECLINED'));
  if (!eligible.length) return <small>No available volunteer with spare capacity</small>;
  return <form className="space-y-2" onSubmit={e => { e.preventDefault(); assign({ volunteer_id: selected, reason }); }}>
    <label className="block text-sm">Volunteer<select className="control" value={selected} required onChange={e => setSelected(e.target.value)}>
      <option value="">Select volunteer</option>{eligible.map(v => <option key={v.volunteer_id} value={v.volunteer_id}>{v.name} · {v.load}/{v.max_active_deliveries ?? 3} active</option>)}
    </select></label>
    {delivery.volunteer_id && <label className="block text-sm">Reassignment reason<input className="control" required minLength={4} value={reason} onChange={e => setReason(e.target.value)} /></label>}
    <button className="action" disabled={busy || !eligible.some(v => v.volunteer_id === selected)}>Assign delivery</button>
  </form>;
}
