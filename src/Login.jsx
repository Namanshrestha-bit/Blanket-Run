import { useState } from 'react';
import { ShieldCheck, Building2, Package, Truck, ArrowRight, AlertCircle, Cloud, RadioTower } from 'lucide-react';
import { isCloudAuthEnabled, signInWithCognito } from './auth.js';

const ROLES = [
  { id: 'NGO', label: 'NGO', subtitle: 'Manage shelter requests', icon: Building2, accent: 'border-red-500 bg-red-50/70 text-red-700', badge: 'bg-red-100 text-red-700', organization: 'Jais Relief Foundation' },
  { id: 'DISTRIBUTOR', label: 'Distributor', subtitle: 'Manage collection inventory', icon: Package, accent: 'border-blue-500 bg-blue-50/70 text-blue-700', badge: 'bg-blue-100 text-blue-700', organization: 'RGIPT Supply Hub' },
  { id: 'VOLUNTEER', label: 'Volunteer', subtitle: 'Claim and deliver bundles', icon: Truck, accent: 'border-emerald-500 bg-emerald-50/70 text-emerald-700', badge: 'bg-emerald-100 text-emerald-700', organization: 'Field Dispatch Team' },
  { id: 'COORDINATOR', label: 'Coordinator', subtitle: 'Control the relief operation', icon: RadioTower, accent: 'border-violet-500 bg-violet-50/70 text-violet-700', badge: 'bg-violet-100 text-violet-700', organization: 'Relief Operations Control' },
];

const DEMO_USERS = {
  NGO: { name: 'Aarti Verma', email: 'ngo@jaisrelief.org', role: 'NGO', organization: 'Jais Relief Foundation' },
  DISTRIBUTOR: { name: 'Rohan Singh', email: 'hub@rgipt-supplies.org', role: 'DISTRIBUTOR', organization: 'RGIPT Main Gate Hub' },
  VOLUNTEER: { name: 'Navneet Yadav', email: 'navneet@blanketrun.org', role: 'VOLUNTEER', organization: 'Field Dispatch Team' },
  COORDINATOR: { name: 'Relief Coordinator', email: 'coordinator@blanketrun.org', role: 'COORDINATOR', organization: 'Relief Operations Control', region: 'AMETHI' },
};

export default function Login({ onLogin }) {
  const [selectedRole, setSelectedRole] = useState('VOLUNTEER');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const activeRole = ROLES.find((role) => role.id === selectedRole) ?? ROLES[2];

  const startDemo = (roleId) => {
    const user = { ...DEMO_USERS[roleId], loggedInAt: new Date().toISOString() };
    localStorage.setItem('blanket_run_user', JSON.stringify(user));
    onLogin(user);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');
    if (isCloudAuthEnabled) {
      if (!email.trim() || !password) {
        setError('Enter your Cognito email and password.');
        return;
      }
      setSubmitting(true);
      try {
        const user = await signInWithCognito(email, password);
        onLogin(user);
      } catch (err) {
        setError(err.message || 'Sign-in failed.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!name.trim() || !email.trim()) {
      setError('Enter a display name and email, or use a one-click demo role below.');
      return;
    }
    const user = {
      name: name.trim(),
      email: email.trim(),
      role: selectedRole,
      organization: activeRole.organization,
      loggedInAt: new Date().toISOString(),
    };
    localStorage.setItem('blanket_run_user', JSON.stringify(user));
    onLogin(user);
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-center items-center px-4 py-10">
      <div className="w-full max-w-md">
        <div className="text-center mb-6">
          <div className="inline-flex items-center justify-center w-12 h-12 rounded-xl bg-slate-900 text-white mb-3 shadow-sm">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Blanket Run</h1>
          <p className="text-sm text-slate-500 mt-1">Winter relief coordination portal</p>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
          {isCloudAuthEnabled ? (
            <>
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-800 mb-4">
                <Cloud className="w-4 h-4 text-blue-600" /> Secure AWS Cognito sign-in
              </div>
              <form onSubmit={handleSubmit} className="space-y-3.5">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Email address</label>
                  <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900/10" required />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Password</label>
                  <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900/10" required />
                </div>
                {error && <ErrorMessage message={error} />}
                <button disabled={submitting} type="submit" className="w-full flex items-center justify-center gap-2 bg-slate-900 text-white text-sm font-semibold py-2.5 rounded-lg hover:bg-slate-800 disabled:opacity-50">
                  {submitting ? 'Signing in…' : 'Sign in'} <ArrowRight className="w-4 h-4" />
                </button>
              </form>
              <p className="text-xs text-slate-500 mt-4">Your permissions come from your Cognito user-pool group. Contact the administrator if your account has no assigned role.</p>
            </>
          ) : (
            <>
              <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                <strong>Local demo mode.</strong> This uses sample users and local API data. It is not secure authentication and must not be used for real NGO operations.
              </div>
              <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2.5">Choose a demo role</label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-4">
                {ROLES.map((role) => {
                  const Icon = role.icon;
                  const active = selectedRole === role.id;
                  return (
                    <button key={role.id} type="button" onClick={() => setSelectedRole(role.id)} className={`flex flex-col items-center gap-1.5 px-2 py-3 rounded-xl border text-xs font-semibold transition ${active ? role.accent : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}>
                      <Icon className="w-4 h-4" /> {role.label}
                    </button>
                  );
                })}
              </div>
              <p className="text-xs text-slate-500 mb-4 bg-slate-50 border border-slate-100 rounded-lg px-3 py-2">
                <span className={`inline-block font-semibold px-1.5 py-0.5 rounded mr-1.5 ${activeRole.badge}`}>{activeRole.label}</span>
                {activeRole.subtitle}
              </p>
              <form onSubmit={handleSubmit} className="space-y-3.5">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Display name</label>
                  <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Email (demo only)</label>
                  <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                </div>
                {error && <ErrorMessage message={error} />}
                <button type="submit" className="w-full flex items-center justify-center gap-2 bg-slate-900 text-white text-sm font-semibold py-2.5 rounded-lg hover:bg-slate-800">
                  Enter demo workspace <ArrowRight className="w-4 h-4" />
                </button>
              </form>
              <div className="mt-5 pt-4 border-t border-slate-100">
                <p className="text-[11px] font-medium text-slate-400 text-center uppercase tracking-wider mb-2.5">Quick demo access</p>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {ROLES.map((role) => (
                    <button key={role.id} type="button" onClick={() => startDemo(role.id)} className="text-xs font-medium text-slate-600 border border-slate-200 rounded-lg py-1.5 hover:bg-slate-50">Demo {role.label}</button>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function ErrorMessage({ message }) {
  return <div className="flex items-start gap-2 text-xs font-medium text-red-700 bg-red-50 border border-red-200 px-3 py-2 rounded-lg"><AlertCircle className="w-4 h-4 shrink-0" />{message}</div>;
}
