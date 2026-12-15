import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import LoginPage from "./pages/auth/LoginPage";
import AdminLayout from "./layouts/adminlayouts";
import { lazy, Suspense, useEffect, useRef } from "react";
// import SupportBookings from "./pages/admin/SupportBookings";
import HomePage from "./pages/home/homePage";
import NotFound from "./pages/NotFound";
import { RouteErrorBoundary } from "./components/ErrorBoundary";

// Every screen except the landing and login pages is its own chunk, downloaded
// the first time it is opened, so the first load no longer carries the admin
// tables, charts, PDF export and payment code.
const ForgotPasswordPage = lazy(() => import("./pages/auth/ForgotPasswordPage"));
const ResetPasswordPage = lazy(() => import("./pages/auth/ResetPasswordPage"));
const Dashboard = lazy(() => import("./pages/user/Dashboard"));
const UserManagement = lazy(() => import("./pages/admin/UserManagement"));
const Subscriptions = lazy(() => import("./pages/admin/Subscriptions"));
const Systemlogs = lazy(() => import("./pages/admin/SystemLogs"));
const Support = lazy(() => import("./pages/user/Support"));
const SelfHelp = lazy(() => import("./pages/user/Selfhelp"));
const Profile = lazy(() => import("./pages/user/Profile"));
const AdminManagement = lazy(() => import("./pages/admin/adminManagement"));
const ServiceRequest = lazy(() => import("./pages/admin/ServiceRequest"));
const Antivirus = lazy(() => import("./pages/user/Antivirus"));
const Backup = lazy(() => import("./pages/user/Backup"));
const BillingSub = lazy(() => import("./pages/user/BillingSub"));
const SystemConfig = lazy(() => import("./pages/system/systemConfig"));
const DataManagement = lazy(() => import("./pages/admin/dataManagement"));
const ExternalServiceAccess = lazy(() => import("./pages/admin/externalServiceAcess"));
const DevicesConsole = lazy(() => import("./pages/admin/DevicesConsole"));
const Payments = lazy(() => import("./pages/admin/Payments"));
const OtpVerificationPage = lazy(() => import("./pages/auth/OtpVerificationPage"));
const NetworkRestartGuide = lazy(() => import("./pages/user/NetworkRestartGuide"));
const RMM = lazy(() => import("./pages/user/rmm"));
const CreateAccountPage = lazy(() => import("./pages/auth/userAccountPage"));
const PrivacyPolicy = lazy(() => import("./pages/home/privacyPolicy"));
const TermsConditions = lazy(() => import("./pages/home/termsConditions"));
const CompanyWorkspace = lazy(() => import("./pages/user/CompanyWorkspace"));
const CompanyPilot = lazy(() => import("./pages/admin/CompanyPilot"));
const Onboarding = lazy(() => import("./pages/user/Onboarding"));

function PageLoading() {
  return <div role="status" className="flex min-h-screen items-center justify-center text-sm text-slate-500">Loading…</div>;
}

function App() {
  const initialized = useRef(false);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
  }, []);

  return (
    <BrowserRouter>
      <RouteErrorBoundary variant="app">
      <Suspense fallback={<PageLoading />}>
      <Routes>
        {/* Public */}
        <Route path="/" element={<Navigate to="/home" replace />} />
        <Route path="/home" element={<HomePage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/otpVerify" element={<OtpVerificationPage />} />
        <Route path="/new-user" element={<CreateAccountPage />} />
        <Route path="/privacy-policy" element={<PrivacyPolicy />} />
        <Route path="/terms-conditions" element={<TermsConditions />} />

        {/* Protected — all get sidebar + topbar from AdminLayout */}
        <Route element={<AdminLayout />}>
          <Route path="/user/dashboard" element={<Dashboard />} />
          <Route path="/onboarding" element={<Onboarding />} />
          <Route path="/admin/users" element={<UserManagement />} />
          <Route path="/user/Profile" element={<Profile />} />
          <Route path="/admin/subscriptions" element={<Subscriptions />} />
          <Route path="/admin/Systemlogs" element={<Systemlogs />} />
          <Route path="/admin/devices" element={<DevicesConsole />} />
          <Route path="/admin/payments" element={<Payments />} />
          <Route path="/user/support" element={<Support />} />
          <Route path="/user/rmm" element={<RMM />} />
          <Route path="/user/company" element={<CompanyWorkspace />} />
          <Route path="/admin/serviceRequest" element={<ServiceRequest />} />
          <Route path="/user/selfhelp" element={<SelfHelp />} />
          <Route path="/user/network-restart-guide" element={<NetworkRestartGuide />} />
          <Route path="/user/antivirus" element={<Antivirus />} />
          <Route path="/user/backup" element={<Backup />} />
          <Route path="/user/billingsubscriptions" element={<BillingSub />} />
          <Route path="/system" element={<SystemConfig />} />
          <Route path="/admin/adminManagement" element={<AdminManagement />} />
          <Route path="/admin/dataManagement" element={<DataManagement />} />
          <Route path="/admin/external" element={<ExternalServiceAccess />} />
          <Route path="/admin/company-pilot" element={<CompanyPilot />} />
          {/* <Route path="/admin/supportBookings" element={<SupportBookings />} /> */}
        </Route>

        {/* Redirects */}
        <Route
          path="/user-management"
          element={<Navigate to="/admin/users" replace />}
        />

        <Route path="*" element={<NotFound />} />
      </Routes>
      </Suspense>
      </RouteErrorBoundary>
    </BrowserRouter>
  );
}

export default App;
