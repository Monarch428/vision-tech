import API from "./rmm.service";

export type OnboardingStep = "agent" | "antivirus" | "backup";
export type InstallMethod = "self" | "technician";

// required:false = an account outside the sign-up flow (older or staff-created);
// it still reports paid and steps so the dashboard can offer the flow.
export interface OnboardingState {
  required: boolean;
  paid?: boolean;
  plan?: string;
  selectedPlan?: string | null;
  selectedComputers?: number | null;
  method?: InstallMethod | null;
  steps?: Record<OnboardingStep, boolean>;
  technician?: { ticketNumber: string; status: string; preferredAt: string; phone: string } | null;
  completed?: boolean;
  // How the automatic antivirus / backup installs are going on the customer's computers.
  installs?: Record<"antivirus" | "backup", "installing" | "installed" | "failed" | null>;
  // When the install that is still running began (ISO time), or null.
  installStarted?: Record<"antivirus" | "backup", string | null>;
  // What NVT installs by itself after the agent connects, per operating system.
  autoInstall?: Record<string, ("antivirus" | "backup")[]>;
}

type Reply = { success: boolean; onboarding: OnboardingState };

// waiting: the customer is on the setup page installing the agent, so the
// server checks for their computer sooner than its regular schedule.
export const getOnboarding = async (waiting = false): Promise<OnboardingState> =>
  (await API.get<Reply>("/onboarding", waiting ? { params: { waiting: 1 } } : undefined)).data.onboarding;

// Brings an account that signed up before this flow existed into it.
export const startOnboarding = async (): Promise<OnboardingState> =>
  (await API.post<Reply>("/onboarding/start")).data.onboarding;

export const setInstallMethod = async (method: InstallMethod): Promise<OnboardingState> =>
  (await API.put<Reply>("/onboarding/method", { method })).data.onboarding;

export const setOnboardingStep = async (step: OnboardingStep, done: boolean): Promise<OnboardingState> =>
  (await API.put<Reply>(`/onboarding/steps/${step}`, { done })).data.onboarding;

// "Install it now" after the automatic antivirus or backup install failed.
export const retryInstall = async (kind: "antivirus" | "backup"): Promise<OnboardingState> =>
  (await API.post<Reply>(`/onboarding/installs/${kind}/retry`)).data.onboarding;

export const requestTechnician = async (payload: { preferredAt: string; phone: string; notes: string }): Promise<OnboardingState> =>
  (await API.post<Reply>("/onboarding/technician", payload)).data.onboarding;
