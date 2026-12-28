import { PieChart, Pie, Cell, ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid } from "recharts";

export function LeadMixChart({ data }: { data: { name: string; value: number; color: string }[] }) {
  return (
    <ResponsiveContainer width={140} height={140}>
      <PieChart>
        <Pie data={data} cx="50%" cy="50%" innerRadius={42} outerRadius={65} paddingAngle={3} dataKey="value" strokeWidth={0}>
          {data.map((entry, i) => <Cell key={i} fill={entry.color} />)}
        </Pie>
      </PieChart>
    </ResponsiveContainer>
  );
}

export function LeadsPerRepChart({ data }: { data: { name: string; leads: number }[] }) {
  return (
    <ResponsiveContainer width="100%" height={140} className="relative z-10">
      <BarChart data={data} barSize={28}>
        <CartesianGrid strokeDasharray="3 3" stroke="hsl(228, 12%, 17%)" />
        <XAxis dataKey="name" tick={{ fontSize: 11, fill: "hsl(215, 12%, 55%)" }} stroke="hsl(228, 12%, 17%)" />
        <YAxis tick={{ fontSize: 11, fill: "hsl(215, 12%, 55%)" }} stroke="hsl(228, 12%, 17%)" />
        <Tooltip contentStyle={{ backgroundColor: "hsl(228, 14%, 13%)", border: "1px solid hsl(228, 12%, 17%)", borderRadius: 8, fontSize: 12, color: "hsl(210, 20%, 92%)" }} />
        <Bar dataKey="leads" fill="hsl(168, 80%, 48%)" radius={[4, 4, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  );
}
