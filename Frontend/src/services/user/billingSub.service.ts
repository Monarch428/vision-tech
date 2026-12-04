import axios from 'axios';
import type { Plan } from "../../utils/plans";
import Cookies from "js-cookie";
import { clearCache } from "../../hooks/useCacheStorage";

const API = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

API.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

API.interceptors.response.use(
  (response) => response,
  async(error) => {
    if (error.response?.status === 401) {
      localStorage.removeItem('token');
      Cookies.remove('token');
      localStorage.removeItem('user');
      await clearCache();
      window.location.replace('/login');
    }
    return Promise.reject(error);
  }
);

// ─── Interfaces ───────────────────────────────────────────────────────────────

export interface Subscription {
  _id: string;
  sub_id: string;
  user: string;
  planName: 'free' | 'pro' | 'enterprise';
  status: 'active' | 'paused' | 'expired' | 'cancelled';
  startDate: string;
  endDate: string | null;
  nextRenewalDate: string | null;
  // Set while a paid plan that ended is in its 7-day grace period.
  graceUntil?: string | null;
}

export interface Invoice {
  _id: string;
  invoiceNumber?: string;
  amount: number;
  status: 'success' | 'failed' | 'pending' | 'refunded';
  paymentMethod: string;
  paidAt: string;
  user?: {
    _id: string;
    name: string;
    email: string;
  };
  subscription?: {
    _id: string;
    status?: string;
    plan?: {
      _id?: string;
      name?: string;
      price?: number;
      billingCycle?: string;
    };
  };
}

export interface CreateSubscriptionPayload {
  user: string;
  planName: string;
  startDate: string;
}

export interface UpdateSubscriptionPayload {
  planName?: string;
  status?: string;
  cancelledAt?: string;
  pendingPlanName?: string;
}

// ─── Subscription ─────────────────────────────────────────────────────────────

// GET /user-subscriptions/my
export const getMySubscription = async (): Promise<Subscription> => {
  const response = await API.get<{ success: boolean; data: Subscription }>(
    '/user-subscriptions/my'
  );
  return response.data.data;
};

// POST /user-subscriptions
export const createSubscription = async (
  payload: CreateSubscriptionPayload
): Promise<Subscription> => {
  const response = await API.post<{ success: boolean; data: Subscription }>(
    '/user-subscriptions',
    payload
  );
  return response.data.data;
};

// PUT /user-subscriptions/:id
export const updateSubscription = async (
  id: string,
  payload: UpdateSubscriptionPayload
): Promise<Subscription> => {
  const response = await API.put<{ success: boolean; data: Subscription }>(
    `/user-subscriptions/${id}`,
    payload
  );
  return response.data.data;
};

// ─── Payments / Invoices ──────────────────────────────────────────────────────

// GET /payments/my
export const getMyInvoices = async (): Promise<Invoice[]> => {
  const response = await API.get<{ success: boolean; data: Invoice[] }>(
    '/payments/my'
  );
  return response.data.data;
};

// GET /payments/:id/invoice  → returns a PDF blob
export const downloadInvoice = async (
  invoiceId: string,
  invoiceNumber?: string
): Promise<void> => {
  const response = await API.get(`/payments/${invoiceId}/invoice`, {
    responseType: 'blob',
  });

  const url = window.URL.createObjectURL(new Blob([response.data]));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${invoiceNumber || 'invoice'}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
};

// PayPal

// The server works out the price; the client only names the plan and the number of computers.
export const createPaypalOrder = async (planName: string, computers: number) => {
  const response = await API.post("/payments/paypal/create-order", {
    planName,
    computers,
  });

  return response.data;
};

export const capturePaypalOrder = async (orderId: string) => {
  const response = await API.post("/payments/paypal/capture-order", {
    orderId,
  });

  return response.data;
};
// Stripe Checkout: the server prices the plan and returns Stripe's hosted page URL.
// returnTo "onboarding" brings a new customer back to the setup page instead of Billing.
export const createStripeCheckout = async (planName: string, computers: number, returnTo?: "onboarding"): Promise<{ url: string }> => {
  const response = await API.post("/payments/stripe/checkout", { planName, computers, returnTo });
  return response.data;
};

// After Stripe redirects back, the server checks the session with Stripe and activates the plan.
export const confirmStripePayment = async (sessionId: string) => {
  const response = await API.post("/payments/stripe/confirm", { sessionId });
  return response.data as { success: boolean; alreadyProcessed: boolean; subscription: unknown; payment?: { invoiceNumber?: string; amount: number } };
};

// Which payment methods the server can take, and the PayPal client id its
// buttons must be loaded with (always the same PayPal app as the server's).
export const getPaymentConfig = async (): Promise<{ paypalClientId: string | null; cardEnabled: boolean }> => {
  const response = await API.get("/payments/config");
  return response.data;
};

// Public price list from the server (the only source of truth for prices).
export const getPlans = async (): Promise<Plan[]> => {
  const response = await API.get("/plans");
  return response.data.plans;
};
