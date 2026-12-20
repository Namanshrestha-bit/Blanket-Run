const ITEMS = ['blankets', 'jackets', 'caps', 'socks', 'gloves'];
const sumItems = (value) => ITEMS.reduce((sum, item) => sum + (Number(value?.[item]) || 0), 0);

export default function CoordinatorReports({ data, requests, auditLogs }) {
  const donations = auditLogs.filter((entry) => ['DONATION_VERIFIED', 'INVENTORY_INTAKE'].includes(entry.action));
  const completed = data.deliveries.filter((delivery) => ['COMPLETED', 'DELIVERED'].includes(delivery.status));
  const openApproved = requests.filter(request => ['APPROVED', 'PARTIALLY_APPROVED', 'ALLOCATED'].includes(request.status));
  const supplyGaps = ITEMS.map(item => {
    const needed = openApproved.reduce((total, request) => total + Math.max(0,
      (request.approved_needs?.[item] ?? 0) - (request.allocated_needs?.[item] ?? 0) - (request.delivered_quantity?.[item] ?? 0)), 0);
    const available = data.collection_points.reduce((total, point) => {
      const stock = point.inventory ?? {};
      return total + (stock[item] ?? 0) - (stock.reserved?.[item] ?? 0) - (stock.damaged?.[item] ?? 0);
    }, 0);
    return { item, needed, available, gap: Math.max(0, needed - available) };
  }).filter(row => row.needed > 0).sort((a, b) => b.gap - a.gap);
  const responseTimes = requests.filter((request) => request.priority === 'P0' && request.reviewed_at)
    .map((request) => (Date.parse(request.reviewed_at) - Date.parse(request.created_at)) / 60000)
    .filter((minutes) => Number.isFinite(minutes) && minutes >= 0);
  const metrics = [
    ['Verified donated units', donations.reduce((total, entry) => total + sumItems(entry.new_value) - (entry.action === 'INVENTORY_INTAKE' ? sumItems(entry.old_value) : 0), 0)],
    ['Verified distributed units', completed.reduce((total, delivery) => total + sumItems(delivery.received_items ?? delivery.items), 0)],
    ['Physical stock units', data.metrics.total_stock],
    ['Mean P0 review time', responseTimes.length ? Math.round(responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length) + ' min' : 'No reviews'],
  ];
  return <div className="space-y-4">
    <section className="rounded-xl border bg-white p-4"><h2 className="font-semibold">Donation priorities</h2>
      {supplyGaps.length ? <div className="mt-2 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr>{['Item', 'Awaiting allocation', 'Available across centres', 'Additional units needed'].map(title => <th className="p-2" key={title}>{title}</th>)}</tr></thead>
        <tbody>{supplyGaps.map(row => <tr className="border-t" key={row.item}><th className="p-2 capitalize">{row.item}</th><td>{row.needed}</td><td>{row.available}</td><td className="font-semibold">{row.gap}</td></tr>)}</tbody>
      </table></div> : <p className="mt-2 text-sm text-slate-600">No approved demand is waiting for allocation.</p>}
    </section>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{metrics.map(([label, value]) => <div key={label} className="rounded-xl border bg-white p-4"><p className="text-xs text-slate-500">{label}</p><p className="mt-2 text-2xl font-bold">{value}</p></div>)}</div>
    <section className="rounded-xl border bg-white p-4"><h2 className="mb-3 font-semibold">Shelter fulfilment</h2>{data.shelters.map((shelter) => {
      const rows = requests.filter((request) => request.shelter_id === shelter.shelter_id && !['REJECTED', 'INFO_REQUIRED'].includes(request.status));
      const approved = rows.reduce((total, request) => total + sumItems(request.approved_needs), 0);
      const delivered = rows.reduce((total, request) => total + sumItems(request.delivered_quantity), 0);
      return <p className="border-t py-3 text-sm" key={shelter.shelter_id}><b>{shelter.name}</b> · {delivered} of {approved} approved units received</p>;
    })}</section>
    <section className="rounded-xl border bg-white p-4"><h2 className="mb-3 font-semibold">Volunteer performance</h2>{data.volunteers.map((volunteer) => {
      const deliveries = data.deliveries.filter((delivery) => delivery.volunteer_id === volunteer.volunteer_id);
      return <p className="border-t py-3 text-sm" key={volunteer.volunteer_id}><b>{volunteer.name}</b> · {deliveries.filter((d) => d.status === 'COMPLETED').length} verified · {deliveries.filter((d) => d.status === 'ASSIGNMENT_DECLINED').length} declined</p>;
    })}</section>
  </div>;
}
