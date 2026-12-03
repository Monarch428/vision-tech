import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { isAxiosError } from "axios";
import { PayPalButtons, PayPalScriptProvider } from "@paypal/react-paypal-js";
import BrandLogo from "../../components/BrandLogo";
import { getErrorMessage } from "../../utils/errors";
import { BOOK_A_CALL_URL } from "../../utils/links";
import { capturePaypalOrder, confirmStripePayment, createPaypalOrder, createStripeCheckout, getPlans } from "../../services/user/billingSub.service";
import { generateInstaller } from "../../services/user/rmm.service";
import { getBitdefenderDownloadLink } from "../../services/user/selfhelp.service";
import { getOnboarding, requestTechnician, setInstallMethod, setOnboardingStep, type InstallMethod, type OnboardingState, type OnboardingStep } from "../../services/user/onboarding.service";
import { bitdefenderPlatform, detectInstaller, download, platformName, type Platform } from "../../utils/installer";

// New-customer flow after sign-up: payment → choose how to install → setup.
// Progress is stored on the account, so this page always resumes where the
// customer left off.

type Plan = { name: string; price: number; billingCycle: string };
// Same display names as Billing & Subscription.
const PLAN_LABELS: Record<string, string> = { pro: "Plus", enterprise: "Complete" };
const planLabel = (name?: string | null) => (name ? PLAN_LABELS[name] || name : "");

const STAGES = ["Account", "Payment", "Installation method", "Setup"];
const PAYPAL_CLIENT_ID = import.meta.env.VITE_PAYPAL_CLIENT_ID;

const primaryBtn = "rounded-xl bg-green-500 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-green-600 disabled:cursor-not-allowed disabled:opacity-60";
const secondaryBtn = "rounded-xl border border-gray-300 bg-white px-4 py-2.5 text-sm font-semibold text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-60";
const linkBtn = "text-sm font-medium text-blue-600 underline underline-offset-2 hover:text-blue-800";
const inputCls = "w-full rounded-xl border border-gray-200 bg-gray-100 px-3 py-2 text-sm outline-none focus:border-green-500 focus:bg-white focus:ring-2 focus:ring-green-100";

const formatWhen = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" });
// Value for <input type="datetime-local"> in the customer's own time zone.
const localInputValue = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

const TECHNICIAN_TASKS: Record<OnboardingStep, string> = {
  agent: "Install and configure the NVT management agent",
  antivirus: "Install and configure the antivirus",
  backup: "Set up your backup and agree a backup plan that fits your needs",
};

function Stepper({ current }: { current: number }) {
  return (
    <ol className="mb-6 flex items-center gap-1 sm:gap-2">
      {STAGES.map((label, index) => (
        <li key={label} className="flex flex-1 flex-col items-center gap-1 text-center" aria-current={index === current ? "step" : undefined}>
          <span className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold ${index < current ? "bg-green-500 text-white" : index === current ? "border-2 border-green-500 text-green-700" : "border border-gray-300 text-gray-400"}`}>
            {index < current ? "✓" : index + 1}
          </span>
          <span className={`text-[11px] leading-tight sm:text-xs ${index <= current ? "font-semibold text-gray-900" : "text-gray-400"}`}>{label}</span>
        </li>
      ))}
    </ol>
  );
}

export default function Onboarding() {
  const navigate = useNavigate();
  const [state, setState] = useState<OnboardingState | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [planName, setPlanName] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [scheduling, setScheduling] = useState(false);
  const [appointment, setAppointment] = useState({ preferredAt: "", phone: "", notes: "" });
  const platform = detectInstaller().plat as Platform;

  // Runs one server action, showing its error in place.
  const run = useCallback(async (key: string, action: () => Promise<OnboardingState | void>) => {
    setBusy(key);
    setError("");
    try {
      const next = await action();
      if (next) setState(next);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy("");
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get("stripe_session");
    if (sessionId || params.get("stripe_cancelled")) window.history.replaceState(null, "", window.location.pathname);

    (async () => {
      setBusy("load");
      try {
        // Back from Stripe: the server checks the payment with Stripe itself.
        if (sessionId) {
          const result = await confirmStripePayment(sessionId);
          if (result.payment) setNotice(`Payment received — $${result.payment.amount.toFixed(2)}${result.payment.invoiceNumber ? `, invoice ${result.payment.invoiceNumber}` : ""}. A receipt is on its way to your email.`);
        } else if (params.get("stripe_cancelled")) {
          setError("The card payment was cancelled. You have not been charged.");
        }
      } catch (err) {
        setError(getErrorMessage(err, "We couldn't confirm the card payment yet. Refresh this page in a minute."));
      }
      try {
        const [current, planList] = await Promise.all([getOnboarding(), getPlans()]);
        if (!current.required) return navigate("/user/dashboard", { replace: true });
        const paidPlans = planList.filter((plan) => plan.price > 0);
        setPlans(paidPlans);
        setPlanName(paidPlans.some((plan) => plan.name === current.selectedPlan) ? (current.selectedPlan as string) : paidPlans[0]?.name || "");
        setState(current);
      } catch (err) {
        setError(getErrorMessage(err, "We couldn't load your setup. Please refresh the page."));
      } finally {
        setBusy("");
      }
    })();
  }, [navigate]);

  const plan = plans.find((item) => item.name === planName);
  const stage = !state?.paid ? 1 : !state.method ? 2 : 3;
  const steps = state?.steps || { agent: false, antivirus: false, backup: false };
  const doneCount = Object.values(steps).filter(Boolean).length;

  const payByCard = () => run("card", async () => {
    const { url } = await createStripeCheckout(planName, "onboarding");
    window.location.assign(url);
  });

  const chooseMethod = (method: InstallMethod) => {
    setScheduling(false);
    return run(method, () => setInstallMethod(method));
  };

  const downloadAgent = () => run("agent", async () => {
    const result = await generateInstaller(detectInstaller());
    const url = result.url || result.downloadUrl;
    if (!url) throw new Error("The installer could not be prepared. Please try again shortly.");
    download(url);
  });

  const downloadAntivirus = () => run("antivirus", async () => {
    const url = (await getBitdefenderDownloadLink())[bitdefenderPlatform[platform]];
    if (!url) throw new Error("The antivirus installer is not available right now. Please try again shortly.");
    download(url);
  });

  const openSchedule = () => {
    setAppointment({
      preferredAt: state?.technician ? localInputValue(new Date(state.technician.preferredAt)) : "",
      phone: state?.technician?.phone || "",
      notes: "",
    });
    setScheduling(true);
  };

  const submitAppointment = (event: React.FormEvent) => {
    event.preventDefault();
    run("technician", async () => {
      const next = await requestTechnician({ ...appointment, preferredAt: new Date(appointment.preferredAt).toISOString() });
      setScheduling(false);
      return next;
    });
  };

  const selfSteps: { key: OnboardingStep; title: string; body: ReactNode; action: ReactNode }[] = [
    {
      key: "agent",
      title: "Install the NVT management agent",
      body: <>Download it for this {platformName[platform]} computer and open the file. {platform === "windows" && <>If Windows SmartScreen appears, choose <strong>More info</strong>, then <strong>Run anyway</strong>, and answer <strong>Yes</strong> when asked for permission. </>}This step ticks itself a few minutes after the agent connects.</>,
      action: <button onClick={downloadAgent} disabled={!!busy} className={secondaryBtn}>{busy === "agent" ? "Preparing…" : "Download agent"}</button>,
    },
    {
      key: "antivirus",
      title: "Install the antivirus",
      body: "Download Bitdefender and run the installer. It configures itself and takes a few minutes.",
      action: <button onClick={downloadAntivirus} disabled={!!busy} className={secondaryBtn}>{busy === "antivirus" ? "Preparing…" : "Download antivirus"}</button>,
    },
    {
      key: "backup",
      title: "Set up your backup",
      body: "In Self-Help → File Backup, pick the folders to protect (Documents, Desktop, Pictures) and switch on the weekly automatic backup. It works once the agent from step 1 is online.",
      action: <button onClick={() => navigate("/user/selfhelp")} className={secondaryBtn}>Open File Backup</button>,
    },
  ];

  const technicianOffer = (
    <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-green-200 bg-green-50 p-4">
      <p className="text-sm text-green-950"><strong>Stuck, or would rather not do this yourself?</strong> An NVT technician can finish any of these steps with you.</p>
      <button onClick={openSchedule} className={primaryBtn}>Book a technician</button>
    </div>
  );

  return (
    <div className="mx-auto w-full max-w-2xl">
      <button onClick={() => navigate("/user/dashboard")} className="mb-3 inline-flex items-center gap-1.5 text-sm font-semibold text-gray-700 hover:text-green-700">
        <span aria-hidden="true">←</span> Back to dashboard
      </button>
      <div className="rounded-2xl border border-gray-300 bg-white px-5 py-6 sm:px-8">
        <div className="mb-6 flex justify-center"><BrandLogo /></div>
        <Stepper current={state?.completed ? STAGES.length : stage} />

        {notice && <p role="status" className="mb-4 rounded-lg bg-green-50 px-3 py-2 text-sm font-medium text-green-800">{notice}</p>}
        {error && <p role="alert" className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-600">{error}</p>}

        {!state ? (
          <p className="py-10 text-center text-sm text-gray-500">{busy === "load" ? "Loading your setup…" : ""}</p>
        ) : !state.paid ? (
          /* ── Step 2: payment ─────────────────────────────────────────── */
          <section>
            <h1 className="text-xl font-semibold text-black">Complete your subscription</h1>
            <p className="mt-1 text-sm text-gray-500">Your account is ready. Pay securely to activate NVT Essentials — there is nothing to download or install at this point.</p>

            <div className="mt-4 space-y-2">
              {plans.map((item) => (
                <label key={item.name} className={`flex cursor-pointer items-center gap-3 rounded-xl border p-3 ${planName === item.name ? "border-green-500 bg-green-50" : "border-gray-200 hover:border-gray-300"}`}>
                  <input type="radio" name="plan" checked={planName === item.name} onChange={() => setPlanName(item.name)} className="accent-green-600" />
                  <span className="flex-1 text-sm font-semibold text-black">NVT Essentials {planLabel(item.name)}</span>
                  <span className="text-sm font-semibold text-black">${item.price.toFixed(2)}<span className="font-normal text-gray-500">/month</span></span>
                </label>
              ))}
            </div>

            {plan && (
              <div className="mt-5 space-y-3">
                <button onClick={payByCard} disabled={!!busy} className={`${primaryBtn} w-full`}>
                  {busy === "card" ? "Opening secure card payment…" : `Pay $${plan.price.toFixed(2)} by card`}
                </button>
                {PAYPAL_CLIENT_ID && (
                  <PayPalScriptProvider options={{ clientId: PAYPAL_CLIENT_ID, currency: "USD" }}>
                    <PayPalButtons
                      key={plan.name}
                      style={{ layout: "horizontal", shape: "rect", tagline: false, height: 42 }}
                      createOrder={async () => (await createPaypalOrder(plan.name)).id}
                      onApprove={async (data, actions) => {
                        try {
                          const result = await capturePaypalOrder(data.orderID);
                          if (result.pending) return setNotice(result.message);
                          setNotice(`Payment received — $${plan.price.toFixed(2)}. A receipt is on its way to your email.`);
                          setState(await getOnboarding());
                        } catch (err) {
                          // Declined funding source: let the buyer pick another one in PayPal.
                          if (isAxiosError(err) && err.response?.data?.code === "INSTRUMENT_DECLINED") return actions.restart();
                          setError(getErrorMessage(err, "PayPal payment failed. Please try again."));
                        }
                      }}
                      onError={() => setError("PayPal payment failed. Please try again.")}
                    />
                  </PayPalScriptProvider>
                )}
                <p className="text-xs text-gray-500">One {plan.billingCycle} period is charged now. Next, you choose whether to set things up yourself or have an NVT technician do it for you.</p>
              </div>
            )}
          </section>
        ) : state.completed ? (
          /* ── Done ────────────────────────────────────────────────────── */
          <section className="text-center">
            <h1 className="text-xl font-semibold text-black">You're all set</h1>
            <p className="mt-1 text-sm text-gray-500">Your management agent, antivirus and backup are in place. Your computer is protected.</p>
            <button onClick={() => navigate("/user/dashboard")} className={`${primaryBtn} mt-5`}>Go to my dashboard</button>
          </section>
        ) : scheduling ? (
          /* ── Book or re-time a technician ────────────────────────────── */
          <form onSubmit={submitAppointment}>
            <h1 className="text-xl font-semibold text-black">Book an NVT technician</h1>
            <p className="mt-1 text-sm text-gray-500">Tell us when suits you. A technician will call to confirm, then set everything up with you — you don't need to prepare anything.</p>
            <div className="mt-4 space-y-3">
              <label className="block text-sm font-semibold text-black">Preferred date and time
                <input type="datetime-local" required min={localInputValue(new Date())} value={appointment.preferredAt} onChange={(e) => setAppointment({ ...appointment, preferredAt: e.target.value })} className={`${inputCls} mt-1 font-normal`} />
              </label>
              <label className="block text-sm font-semibold text-black">Phone number
                <input type="tel" required autoComplete="tel" maxLength={40} value={appointment.phone} onChange={(e) => setAppointment({ ...appointment, phone: e.target.value })} className={`${inputCls} mt-1 font-normal`} />
              </label>
              <label className="block text-sm font-semibold text-black">Anything we should know? <span className="font-normal text-gray-500">(optional)</span>
                <textarea rows={3} maxLength={1000} value={appointment.notes} onChange={(e) => setAppointment({ ...appointment, notes: e.target.value })} placeholder="For example: which computers, or what you most want backed up." className={`${inputCls} mt-1 font-normal`} />
              </label>
            </div>
            <div className="mt-5 flex flex-wrap gap-3">
              <button type="submit" disabled={!!busy} className={primaryBtn}>{busy === "technician" ? "Sending…" : state.technician ? "Update appointment" : "Request appointment"}</button>
              <button type="button" onClick={() => setScheduling(false)} className={secondaryBtn}>Back</button>
            </div>
          </form>
        ) : !state.method ? (
          /* ── Step 3: welcome + installation method ───────────────────── */
          <section>
            <h1 className="text-xl font-semibold text-black">Welcome to NVT Essentials</h1>
            <p className="mt-1 text-sm text-gray-500">Your {planLabel(state.plan)} subscription is active. Now let's get your computer protected. You don't need to be technical — pick whichever feels more comfortable, and you can switch at any time.</p>
            <div className="mt-5 grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col rounded-xl border border-gray-200 p-4">
                <h2 className="text-base font-semibold text-black">Set it up myself</h2>
                <p className="mt-1 flex-1 text-sm text-gray-600">Three guided steps: the management agent, the antivirus and your backup. About 15 minutes.</p>
                <button onClick={() => chooseMethod("self")} disabled={!!busy} className={`${secondaryBtn} mt-4`}>Start self-service setup</button>
              </div>
              <div className="flex flex-col rounded-xl border border-green-300 bg-green-50 p-4">
                <h2 className="text-base font-semibold text-black">Have a technician do it</h2>
                <p className="mt-1 flex-1 text-sm text-gray-600">Book a time and an NVT technician installs and configures everything with you, including a backup plan that fits your needs.</p>
                <button onClick={openSchedule} disabled={!!busy} className={`${primaryBtn} mt-4`}>Book a technician</button>
              </div>
            </div>
          </section>
        ) : state.method === "technician" ? (
          /* ── Step 4: technician-assisted ─────────────────────────────── */
          <section>
            <h1 className="text-xl font-semibold text-black">Technician-assisted installation</h1>
            {state.technician ? (
              <div className="mt-3 rounded-xl border border-green-200 bg-green-50 p-4 text-sm text-green-950">
                <p><strong>Requested for {formatWhen(state.technician.preferredAt)}</strong></p>
                <p className="mt-1">A technician will call {state.technician.phone} to confirm. Reference {state.technician.ticketNumber}.</p>
              </div>
            ) : (
              <p className="mt-1 text-sm text-gray-500">You haven't picked a time yet.</p>
            )}
            <p className="mt-4 text-sm font-semibold text-black">Your technician will:</p>
            <ul className="mt-2 space-y-2">
              {(Object.keys(TECHNICIAN_TASKS) as OnboardingStep[]).map((key) => (
                <li key={key} className="flex items-start gap-2 text-sm text-gray-700">
                  <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${steps[key] ? "bg-green-500 text-white" : "border border-gray-300 text-transparent"}`}>✓</span>
                  {TECHNICIAN_TASKS[key]}{steps[key] && <span className="font-semibold text-green-700">Done</span>}
                </li>
              ))}
            </ul>
            <div className="mt-5 flex flex-wrap gap-3">
              <button onClick={openSchedule} className={state.technician ? secondaryBtn : primaryBtn}>{state.technician ? "Change the time" : "Pick a time"}</button>
              <button onClick={() => chooseMethod("self")} disabled={!!busy} className={secondaryBtn}>Set it up myself instead</button>
            </div>
          </section>
        ) : (
          /* ── Step 4: self-service ────────────────────────────────────── */
          <section>
            <h1 className="text-xl font-semibold text-black">Set up your protection</h1>
            <p className="mt-1 text-sm text-gray-500">{doneCount} of 3 steps done. Take them in order, at your own pace — your progress is saved.</p>
            <ol className="mt-4 space-y-3">
              {selfSteps.map(({ key, title, body, action }, index) => (
                <li key={key} className={`rounded-xl border p-4 ${steps[key] ? "border-green-200 bg-green-50" : "border-gray-200"}`}>
                  <div className="flex items-start gap-3">
                    <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${steps[key] ? "bg-green-500 text-white" : "border border-gray-300 text-gray-500"}`}>{steps[key] ? "✓" : index + 1}</span>
                    <div className="min-w-0 flex-1">
                      <h2 className="text-sm font-semibold text-black">{title}</h2>
                      {steps[key] ? (
                        <p className="mt-1 text-sm text-green-800">Done. <button onClick={() => run(key, () => setOnboardingStep(key, false))} className={linkBtn}>Not done yet?</button></p>
                      ) : (
                        <>
                          <p className="mt-1 text-sm text-gray-600">{body}</p>
                          <div className="mt-3 flex flex-wrap items-center gap-3">
                            {action}
                            <button onClick={() => run(key, () => setOnboardingStep(key, true))} disabled={!!busy} className={linkBtn}>I've done this</button>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
            {state.technician && <p className="mt-4 text-sm text-gray-600">Technician appointment requested for {formatWhen(state.technician.preferredAt)} ({state.technician.ticketNumber}).</p>}
            {technicianOffer}
          </section>
        )}

        {state && !state.paid && (
          <p className="mt-6 border-t border-gray-100 pt-4 text-center text-sm text-gray-500">
            Questions before you pay? <a href={BOOK_A_CALL_URL} target="_blank" rel="noopener" className={linkBtn}>Book a call with an IT Specialist</a>
          </p>
        )}
      </div>
    </div>
  );
}
