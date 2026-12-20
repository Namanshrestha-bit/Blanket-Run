import { useState } from 'react';
import { LogOut, ShieldCheck } from 'lucide-react';
import Login from './Login.jsx';
import CoordinatorCenter from './CoordinatorCenter.jsx';
import RoleDashboard from './RoleDashboard.jsx';
import { isCloudAuthEnabled, loadSavedUser, signOut } from './auth.js';

export default function App() {
  const [user, setUser] = useState(loadSavedUser);
  if (!user) return <Login onLogin={setUser} />;
  const exit = () => { signOut(); setUser(null); };
  if (user.role === 'COORDINATOR') return <CoordinatorCenter user={user} onExit={exit} />;
  return <div className="min-h-screen bg-slate-50 text-slate-900">
    <header className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-3 md:px-8">
      <div className="flex items-center gap-3"><div className="grid h-10 w-10 place-items-center rounded-xl bg-slate-900 text-white"><ShieldCheck className="h-5 w-5" /></div><div><h1 className="font-bold">Blanket Run</h1><p className="text-xs text-slate-500">Need based winter relief operations</p></div></div>
      <div className="flex items-center gap-3 text-sm"><div className="text-right"><div className="font-semibold">{user.name}</div><div className="text-xs text-slate-500">{user.role} · {user.organization}</div></div><button onClick={exit} className="flex items-center gap-2 rounded-lg border px-3 py-2"><LogOut className="h-4 w-4" /> Sign out</button></div>
    </header>
    {!isCloudAuthEnabled && <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-center text-xs text-amber-900">Local demo mode · sample records and changes stay on this computer.</div>}
    <RoleDashboard user={user} />
  </div>;
}
