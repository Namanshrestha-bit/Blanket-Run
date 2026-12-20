const ITEMS = ['blankets', 'jackets', 'caps', 'socks', 'gloves'];

export default function StockBreakdown({ points }) {
  return <div className="space-y-5">{points.map((point) => <section key={point.point_id}>
    <h3 className="mb-2 text-sm font-semibold">{point.name} · {point.point_id}</h3>
    <div className="overflow-x-auto"><table className="w-full text-left text-xs">
      <thead className="text-slate-500"><tr>{['Item', 'Physical', 'Reserved', 'Damaged', 'Available', 'In transit'].map((label) => <th className="px-2 py-2" key={label}>{label}</th>)}</tr></thead>
      <tbody>{ITEMS.map((item) => {
        const stock = point.inventory ?? {};
        const physical = stock[item] ?? 0; const reserved = stock.reserved?.[item] ?? 0; const damaged = stock.damaged?.[item] ?? 0;
        return <tr className="border-t" key={item}><th className="px-2 py-2 capitalize">{item}</th>{[physical, reserved, damaged, physical - reserved - damaged, stock.in_transit?.[item] ?? 0].map((value, index) => <td className="px-2 py-2" key={index}>{value}</td>)}</tr>;
      })}</tbody>
    </table></div>
  </section>)}</div>;
}
