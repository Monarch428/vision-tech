import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import LoginPage from "./pages/auth/LoginPage";
import ForgotPasswordPage from "./pages/auth/ForgotPasswordPage";
import ResetPasswordPage from "./pages/auth/ResetPasswordPage";
import AdminLayout from "./layouts/adminlayouts";
import Dashboard from "./pages/user/Dashboard";
import UserManagement from "./pages/admin/UserManagement";
import Subscriptions from "./pages/admin/Subscriptions";
import Systemlogs from "./pages/admin/SystemLogs";
import Support from "./pages/user/Support";
import SelfHelp from "./pages/user/Selfhelp";
import Profile from "./pages/user/Profile";
import AdminManagement from "./pages/admin/adminManagement";
import ServiceRequest from "./pages/admin/ServiceRequest";
import Antivirus from "./pages/user/Antivirus";
import BillingSub from "./pages/user/BillingSub";
import SystemConfig from "./pages/system/systemConfig";
import { useEffect, useRef } from "react";
import DataManagement from "./pages/admin/dataManagement";
import ExternalServiceAccess from "./pages/admin/externalServiceAcess";
import DevicesConsole from "./pages/admin/DevicesConsole";
import Payments from "./pages/admin/Payments";
// import SupportBookings from "./pages/admin/SupportBookings";
import OtpVerificationPage from "./pages/auth/OtpVerificationPage";
import NetworkRestartGuide from "./pages/user/NetworkRestartGuide";
import RMM from "./pages/user/rmm";
import CreateAccountPage from "./pages/auth/userAccountPage";
import HomePage from "./pages/home/homePage";
import PrivacyPolicy from "./pages/home/privacyPolicy";
import TermsConditions from "./pages/home/termsConditions";
import CompanyWorkspace from "./pages/user/CompanyWorkspace";
import CompanyPilot from "./pages/admin/CompanyPilot";
import Onboarding from "./pages/user/Onboarding";
import NotFound from "./pages/NotFound";
import { RouteErrorBoundary } from "./components/ErrorBoundary";

function App() {
  const initialized = useRef(false);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
  }, []);

  return (
    <BrowserRouter>
      <RouteErrorBoundary variant="app">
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
      </RouteErrorBoundary>
    </BrowserRouter>
  );
}

export default App;
