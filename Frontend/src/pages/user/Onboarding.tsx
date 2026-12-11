import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { isAxiosError } from "axios";
import { PayPalButtons, PayPalScriptProvider } from "@paypal/react-paypal-js";
import BrandLogo from "../../components/BrandLogo";
import { getErrorMessage } from "../../utils/errors";
import { BOOK_A_CALL_URL } from "../../utils/links";
import { capturePaypalOrder, confirmStripePayment, createPaypalOrder, createStripeCheckout, getPlans } from "../../services/user/billingSub.service";
import PlanPicker from "../../components/PlanPicker";
import PayPalLoadStatus from "../../components/PayPalLoadStatus";
import { usePaypalClientId } from "../../hooks/usePaypalClientId";
import { choiceFromQuery, money, planLabel, tierFor, totalFor, type Plan, type PlanChoice } from "../../utils/plans";
import { getBitdefenderDownloadLink } from "../../services/user/selfhelp.service";
import { getOnboarding, requestTechnician, setInstallMethod, setOnboardingStep, type InstallMethod, type OnboardingState, type OnboardingStep } from "../../services/user/onboarding.service";
import { bitdefenderPlatform, detectInstaller, download, platformName, prepareAgentDownload, UNIX_INSTALL_COMMAND, type Platform } from "../../utils/installer";

// New-customer flow after sign-up: payment → choose how to install → setup.
// Progress is stored on the account, so this page always resumes where the
// customer left off.


const STAGES = ["Account", "Payment", "Installation method", "Setup"];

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
  const [choice, setChoice] = useState<PlanChoice>({ category: "home", computers: 1 });
  const paypalClientId = usePaypalClientId();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [scheduling, setScheduling] = useState(false);
  const [copied, setCopied] = useState(false);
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
        setPlans(planList);
        // Start from what was chosen at sign-up; it can still be changed here.
        setChoice(choiceFromQuery(
          new URLSearchParams({ plan: current.selectedPlan || "", computers: String(current.selectedComputers || "") }),
          planList,
        ));
        setState(current);
      } catch (err) {
        setError(getErrorMessage(err, "We couldn't load your setup. Please refresh the page."));
      } finally {
        setBusy("");
      }
    })();
  }, [navigate]);

  // While the customer is installing the agent, keep asking the server: as soon
  // as the computer connects, the page moves on to "You're all set" by itself.
  const waitingForAgent = Boolean(state?.paid && state.method && !state.completed);
  useEffect(() => {
    if (!waitingForAgent) return;
    const timer = setInterval(() => {
      getOnboarding(true).then((next) => { if (next.completed) setState(next); }).catch(() => {});
    }, 10000);
    return () => clearInterval(timer);
  }, [waitingForAgent]);

  // What NVT installs by itself on this kind of computer once the agent is
  // connected; the customer is only told to wait for those.
  const auto = state?.autoInstall?.[platform] || [];
  const autoNames = [auto.includes("antivirus") && "antivirus", auto.includes("backup") && "backup"].filter(Boolean).join(" and ");
  const manualNames = [!auto.includes("antivirus") && "antivirus", !auto.includes("backup") && "backup"].filter(Boolean).join(" and ");
  const macApproval = platform === "darwin" && auto.includes("antivirus");

  const plan = tierFor(plans, choice);
  const total = plan ? totalFor(plan, choice.computers) : 0;
  const stage = !state?.paid ? 1 : !state.method ? 2 : 3;
  const steps = state?.steps || { agent: false, antivirus: false, backup: false };

  const payByCard = () => run("card", async () => {
    if (!plan) return;
    const { url } = await createStripeCheckout(plan.name, choice.computers, "onboarding");
    window.location.assign(url);
  });

  const chooseMethod = (method: InstallMethod) => {
    setScheduling(false);
    return run(method, () => setInstallMethod(method));
  };

  const downloadAgent = () => run("agent", async () => {
    const { url, fileName } = await prepareAgentDownload(detectInstaller());
    download(url, fileName);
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

  // Antivirus and backup are installed for the customer through the agent;
  // these two are only for people who would rather do it by hand.
  const manualSteps: { key: OnboardingStep; title: string; body: ReactNode; action: ReactNode }[] = [
    {
      key: "antivirus",
      title: "Install the antivirus",
      body: "Download Bitdefender and run the installer. It configures itself and takes a few minutes.",
      action: <button onClick={downloadAntivirus} disabled={!!busy} className={secondaryBtn}>{busy === "antivirus" ? "Preparing…" : "Download antivirus"}</button>,
    },
    {
      key: "backup",
      title: "Set up your backup",
      body: "In Self-Help → File Backup, pick the folders to protect (Documents, Desktop, Pictures) and switch on the weekly automatic backup. It works once the agent is online.",
      action: <button onClick={() => navigate("/user/selfhelp")} className={secondaryBtn}>Open File Backup</button>,
    },
  ];

  const manualInstalls = (
    <ul className="mt-3 space-y-3">
      {manualSteps.map(({ key, title, body, action }) => (
        <li key={key} className="rounded-lg border border-green-200 bg-white p-3">
          <h3 className="text-sm font-semibold text-black">{title}</h3>
          <p className="mt-1 text-sm text-gray-600">{body}</p>
          <div className="mt-3">{action}</div>
        </li>
      ))}
    </ul>
  );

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

            <div className="mt-4">
              <PlanPicker plans={plans} value={choice} onChange={setChoice} />
            </div>

            {plan && (
              <div className="mt-5 space-y-3">
                <button onClick={payByCard} disabled={!!busy} className={`${primaryBtn} w-full`}>
                  {busy === "card" ? "Opening secure card payment…" : `Pay ${money(total)} by card`}
                </button>
                {paypalClientId && (
                  <PayPalScriptProvider options={{ clientId: paypalClientId, currency: "USD" }}>
                    <PayPalLoadStatus />
                    <PayPalButtons
                      forceReRender={[plan.name, choice.computers]}
                      style={{ layout: "horizontal", shape: "rect", tagline: false, height: 42 }}
                      createOrder={async () => (await createPaypalOrder(plan.name, choice.computers)).id}
                      onApprove={async (data, actions) => {
                        try {
                          const result = await capturePaypalOrder(data.orderID);
                          if (result.pending) return setNotice(result.message);
                          setNotice(`Payment received — ${money(total)}. A receipt is on its way to your email.`);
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
                <p className="text-xs text-gray-500">One month is charged now. Next, you choose whether to set things up yourself or have an NVT technician do it for you.</p>
              </div>
            )}
          </section>
        ) : state.completed ? (
          /* ── Done ────────────────────────────────────────────────────── */
          <section className="text-center">
            <h1 className="text-xl font-semibold text-black">You're all set</h1>
            <p className="mt-1 text-sm text-gray-500">Your management agent is installed.{autoNames && <> Please keep your computer online — we will be installing your {autoNames} for you.</>}{macApproval && <> When your Mac asks, allow Bitdefender in System Settings.</>}{manualNames && <> You can set up your {manualNames} from Self-Help.</>}</p>
            <button onClick={() => navigate("/user/dashboard")} className={`${primaryBtn} mt-5`}>Go to my dashboard</button>
            {/* The installers stay available after setup: to install by hand, or again. */}
            <div className="mt-6 rounded-xl border border-green-200 bg-green-50 p-4 text-left">
              <p className="text-sm font-semibold text-green-950">Installers</p>
              <ul className="mt-3">
                <li className="rounded-lg border border-green-200 bg-white p-3">
                  <h3 className="text-sm font-semibold text-black">NVT management agent</h3>
                  <p className="mt-1 text-sm text-gray-600">{platform === "windows" ? "Download and open the file." : <>Download it, then run <code className="font-mono text-xs">{UNIX_INSTALL_COMMAND}</code> in Terminal.</>}</p>
                  <div className="mt-3"><button onClick={downloadAgent} disabled={!!busy} className={secondaryBtn}>{busy === "agent" ? "Preparing…" : "Download agent"}</button></div>
                </li>
              </ul>
              {manualInstalls}
            </div>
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
            <p className="mt-1 text-sm text-gray-500">Your {planLabel(state.plan, plans)} subscription is active. Now let's get your computer protected. You don't need to be technical — pick whichever feels more comfortable, and you can switch at any time.</p>
            <div className="mt-5 grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col rounded-xl border border-gray-200 p-4">
                <h2 className="text-base font-semibold text-black">Set it up myself</h2>
                <p className="mt-1 flex-1 text-sm text-gray-600">Install the management agent — one download, about 5 minutes.{autoNames && <> We then install your {autoNames} for you.</>}</p>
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
            <p className="mt-1 text-sm text-gray-500">{manualNames ? "Start with the management agent." : "One thing to install. We take care of the rest."}</p>
            <div className="mt-4 rounded-xl border border-gray-200 p-4">
              <h2 className="text-sm font-semibold text-black">Install the NVT management agent</h2>
              {platform === "windows" ? (
                <p className="mt-1 text-sm text-gray-600">Download it for this Windows computer and open the file. If Windows SmartScreen appears, choose <strong>More info</strong>, then <strong>Run anyway</strong>, and answer <strong>Yes</strong> when asked for permission. This page moves on by itself a few minutes after the agent connects.</p>
              ) : (
                <>
                  <ol className="mt-1 list-decimal space-y-1 pl-5 text-sm text-gray-600">
                    <li>Download the installer for this {platformName[platform]} computer with the button below.</li>
                    <li>Open <strong>Terminal</strong>{platform === "darwin" && <> (press Cmd+Space, type "Terminal", press Enter)</>}.</li>
                    <li>Paste this command, press Enter, and type your computer password when asked:</li>
                  </ol>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <code className="rounded-lg bg-gray-900 px-3 py-2 font-mono text-xs text-gray-100">{UNIX_INSTALL_COMMAND}</code>
                    <button onClick={() => navigator.clipboard.writeText(UNIX_INSTALL_COMMAND).then(() => setCopied(true))} className={linkBtn}>{copied ? "Copied" : "Copy"}</button>
                  </div>
                  <p className="mt-2 text-sm text-gray-600">This page moves on by itself a few minutes after the agent connects.</p>
                </>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <button onClick={downloadAgent} disabled={!!busy} className={primaryBtn}>{busy === "agent" ? "Preparing…" : "Download agent"}</button>
                <button onClick={() => run("agent", () => setOnboardingStep("agent", true))} disabled={!!busy} className={linkBtn}>I've done this</button>
              </div>
            </div>
            <div className="mt-3 rounded-xl border border-green-200 bg-green-50 p-4">
              {autoNames
                ? <p className="text-sm text-green-950"><strong>Please keep your computer online after installing the agent.</strong> We will be installing your {autoNames} for you.{macApproval && <> When your Mac asks, allow Bitdefender in System Settings.</>}{manualNames && <> Your {manualNames} is set up with the steps below.</>}</p>
                : <p className="text-sm text-green-950"><strong>After installing the agent,</strong> install your antivirus and set up your backup with the steps below.</p>}
              {!manualNames && <p className="mt-3 text-sm font-semibold text-green-950">If you want to install them manually:</p>}
              {manualInstalls}
            </div>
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
