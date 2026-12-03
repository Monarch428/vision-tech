import { Suspense, useState, useEffect } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { jwtDecode } from 'jwt-decode';
import Sidebar from '../components/Sidebar';
import { RouteErrorBoundary } from '../components/ErrorBoundary';
import { checkTokenValidity, refreshTokenIfExpiring } from '../utils/auth';
import { getUserById } from '../services/admin/userManagement.service';
import RmmOnboarding from '../components/RmmOnboarding';
import { getOnboarding, type OnboardingState } from '../services/user/onboarding.service';

export default function AdminLayout() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [authUser, setAuthUser] = useState<{ name?: string; email?: string } | null>(null);

  // undefined = not loaded yet; null = could not be loaded (the pages still open).
  const [onboarding, setOnboarding] = useState<OnboardingState | null | undefined>(undefined);

  const navigate = useNavigate();
  const location = useLocation();

  // New customers can look around the portal, but the banner below keeps
  // pointing them back to payment and any unfinished setup steps. (Installers
  // stay locked on the server until they have paid.)
  useEffect(() => {
    if (!localStorage.getItem('token')) return;
    getOnboarding().then(setOnboarding).catch(() => setOnboarding(null));
  }, [location.pathname]);

  const inSetup = onboarding?.required && !onboarding.completed && location.pathname !== '/onboarding';
  const setupLeft = Object.values(onboarding?.steps || {}).filter((done) => !done).length;

  useEffect(() => {
    if (checkTokenValidity()) refreshTokenIfExpiring();
  }, [location.pathname]);

  useEffect(() => {
    const loadUser = async () => {
      const token = localStorage.getItem('token');
      if (!token) return;
      try {
        const decoded: any = jwtDecode(token);
        const userId = decoded.id ?? decoded._id ?? decoded.userId ?? decoded.sub;
        if (!userId) return;
        const res = await getUserById(userId);
        const data = res.data.data ?? res.data;
        setAuthUser({ name: data.name, email: data.email });
      } catch (err) {
        console.error('Failed to load current user:', err);
      }
    };
    loadUser();
  }, []);

  return (
    <div className="flex h-screen bg-gray-50 overflow-hidden">
      {onboarding?.required === false && <RmmOnboarding />}
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />

      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <header className="bg-white border-b border-gray-300 h-14 flex items-center justify-between px-4 sm:px-6 flex-shrink-0">
          <div className="flex items-center gap-3">
            <button
              onClick={() => setSidebarOpen(true)}
              className="lg:hidden p-2 rounded-lg hover:bg-gray-100 transition-colors"
            >
              <svg width="18" height="18" fill="none" stroke="#374151" strokeWidth="2" viewBox="0 0 24 24">
                <path d="M3 12h18M3 6h18M3 18h18" />
              </svg>
            </button>
            <span className="text-sm font-semibold text-gray-800 hidden sm:block">
              Welcome back, <span className="text-green-600">{authUser?.name || 'Administrator'}!</span>
            </span>
            <span className="text-sm font-semibold text-gray-800 sm:hidden">Welcome back!</span>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            <div className="relative p-2 bg-gray-50 border border-gray-200 rounded-full cursor-pointer hover:bg-gray-100 transition-colors">
              <svg width="15" height="15" fill="none" stroke="#374151" strokeWidth="1.8" viewBox="0 0 24 24">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
              <span className="absolute top-1.5 right-1.5 w-1.5 h-1.5 bg-green-500 rounded-full border border-white" />
            </div>

            <div
              onClick={() => navigate("/user/profile", { replace: true })}
              className="flex items-center gap-2 px-2 sm:px-3 py-1.5 border border-gray-200 rounded-full bg-white cursor-pointer hover:bg-gray-100 transition-colors"
            >
              <div className="w-6 h-6 rounded-full bg-green-500 flex items-center justify-center text-white text-[10px] font-bold">
                {authUser?.name?.slice(0, 2).toUpperCase() || "SA"}
              </div>

              <div className="hidden sm:flex flex-col">
                <span className="text-[11px] font-semibold text-gray-900 leading-none">
                  {authUser?.name || "System Administrator"}
                </span>
                <span className="text-[10px] text-gray-700">
                  {authUser?.email || "sysadmin@example.com"}
                </span>
              </div>
            </div>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto p-4 sm:p-6">
          {/* A crash inside a page only replaces the page; sidebar and header stay usable. */}
          {inSetup && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-green-200 bg-green-50 px-4 py-3">
              <p className="text-sm text-green-950">
                {onboarding.paid
                  ? <><strong>Finish setting up NVT Essentials.</strong> {setupLeft} of 3 steps left — or book a technician to do it for you.</>
                  : <><strong>Your subscription isn't active yet.</strong> Complete your payment to start protecting your computer.</>}
              </p>
              <button onClick={() => navigate('/onboarding')} className="rounded-lg bg-green-600 px-4 py-2 text-sm font-semibold text-white hover:bg-green-700 transition-colors">
                {onboarding.paid ? 'Continue setup' : 'Complete payment'}
              </button>
            </div>
          )}
          <RouteErrorBoundary>
            {/* Pages load on demand; the sidebar and header stay while one downloads. */}
            <Suspense fallback={<p role="status" className="p-6 text-sm text-slate-500">Loading…</p>}>
              {onboarding !== undefined && <Outlet />}
            </Suspense>
          </RouteErrorBoundary>
        </main>
      </div>
    </div>
  );
}
