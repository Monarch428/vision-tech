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
import { getBitdefenderDownloadLink, getBitdefenderInstallStatus } from "../../services/user/selfhelp.service";
import { getOnboarding, requestTechnician, retryInstall, setInstallMethod, setOnboardingStep, type InstallMethod, type OnboardingState, type OnboardingStep } from "../../services/user/onboarding.service";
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

const SETUP_STEPS: { key: OnboardingStep; label: string }[] = [
  { key: "agent", label: "Management agent" },
  { key: "antivirus", label: "Antivirus" },
  { key: "backup", label: "Backup agent" },
];

// A small drawing of the Windows prompt the customer is about to see, with the
// button to press picked out.
function Prompt({ tone, title, text, buttons, press }: { tone: "blue" | "gray"; title: string; text: ReactNode; buttons: string[]; press: string }) {
  const blue = tone === "blue";
  return (
    <div aria-hidden="true" className={`mt-2 max-w-sm rounded-lg p-3 text-xs ${blue ? "bg-[#0063b1] text-white" : "border border-gray-300 bg-gray-100 text-gray-800"}`}>
      <p className="text-sm font-semibold">{title}</p>
      <p className="mt-1 opacity-90">{text}</p>
      <div className="mt-3 flex justify-end gap-2">
        {buttons.map((label) => (
          <span key={label} className={`rounded px-3 py-1 font-semibold ${label === press ? "bg-white text-gray-900 ring-2 ring-green-400" : blue ? "border border-white/50" : "border border-gray-400"}`}>{label}</span>
        ))}
      </div>
    </div>
  );
}

// How long each automatic install usually takes.
const WAIT = { antivirus: { text: "10–15 minutes", minutes: 15 }, backup: { text: "2–5 minutes", minutes: 5 } };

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
  const [downloaded, setDownloaded] = useState(false);
  const [failureSeen, setFailureSeen] = useState("");
  const [now, setNow] = useState(() => Date.now());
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

  // While the customer is in setup, keep asking the server: as soon as the
  // agent connects (and then the antivirus reports in) the page moves to the
  // next step by itself.
  const inSetup = Boolean(state?.paid && state.method && !state.completed);
  const antivirusPending = Boolean(state?.steps?.agent && !state.steps.antivirus);
  const progress = JSON.stringify([state?.completed, state?.steps, state?.installs]);
  useEffect(() => {
    if (!inSetup) return;
    const timer = setInterval(async () => {
      try {
        // Asks Bitdefender whether this computer has reported in yet.
        if (antivirusPending) await getBitdefenderInstallStatus().catch(() => null);
        const next = await getOnboarding(true);
        setNow(Date.now());
        if (JSON.stringify([next.completed, next.steps, next.installs]) === progress) return;
        setError(""); // a message about the step just left no longer applies
        setState(next);
      } catch { /* try again on the next tick */ }
    }, 10000);
    return () => clearInterval(timer);
  }, [inSetup, antivirusPending, progress]);

  // What NVT installs by itself on this kind of computer once the agent is
  // connected; the customer is only told to wait for those.
  const auto = state?.autoInstall?.[platform] || [];
  const autoNames = [auto.includes("antivirus") && "antivirus", auto.includes("backup") && "backup"].filter(Boolean).join(" and ");
  const macApproval = platform === "darwin" && auto.includes("antivirus");

  const plan = tierFor(plans, choice);
  const total = plan ? totalFor(plan, choice.computers) : 0;
  const stage = !state?.paid ? 1 : !state.method ? 2 : 3;
  const steps = state?.steps || { agent: false, antivirus: false, backup: false };
  const setupStep = SETUP_STEPS.findIndex(({ key }) => !steps[key]);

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
    setDownloaded(true);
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

  // Installs that did not finish by themselves: shown in a pop-up with the
  // ways to finish them, once per failure.
  const failed = (["antivirus", "backup"] as const).filter((kind) => state?.installs?.[kind] === "failed");
  const failedNames = failed.map((kind) => (kind === "antivirus" ? "antivirus (Bitdefender)" : "backup agent (Axcient)")).join(" and ");
  const retryFailed = () => run("retry", async () => {
    let next: OnboardingState | undefined;
    for (const kind of failed) next = await retryInstall(kind);
    return next;
  });
  const failurePopup = inSetup && failed.length > 0 && failureSeen !== failed.join() && (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="alertdialog" aria-modal="true" aria-labelledby="install-failed-title">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
        <h2 id="install-failed-title" className="text-lg font-semibold text-black">Automatic install did not finish</h2>
        <p className="mt-2 text-sm text-gray-600">Your {failedNames} {failed.length > 1 ? "were" : "was"} not installed automatically on your computer. The installer started but did not finish — usually because the computer went offline or to sleep, or another antivirus blocked it. Our team has been told.</p>
        {error && <p role="alert" className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-600">{error}</p>}

        <p className="mt-4 text-sm font-semibold text-black">Option 1 — Let us try again</p>
        <p className="mt-1 text-xs text-gray-500">Installs it through the management agent that is already on your computer. Keep the computer switched on and online.</p>
        <button onClick={retryFailed} disabled={!!busy} className={`${primaryBtn} mt-2 w-full`}>{busy === "retry" ? "Starting…" : "Install it now"}</button>

        {failed.includes("antivirus") && (
          <>
            <p className="mt-4 text-sm font-semibold text-black">Option 2 — Install the antivirus yourself</p>
            <ol className="mt-1 list-decimal space-y-1 pl-5 text-xs text-gray-600">
              <li>Download the installer with the button below.</li>
              <li>Open the downloaded file{platform === "windows" ? <> and click <strong>Yes</strong> when Windows asks for permission</> : <> and follow the steps on screen</>}.</li>
              <li>Wait until it says it has finished — about 10–15 minutes. Keep the computer online.</li>
              <li>Come back to this page; it moves on by itself once the antivirus reports in.</li>
            </ol>
            <button onClick={downloadAntivirus} disabled={!!busy} className={`${secondaryBtn} mt-2 w-full`}>{busy === "antivirus" ? "Preparing…" : "Download the antivirus installer"}</button>
          </>
        )}

        <p className="mt-4 text-sm font-semibold text-black">{failed.includes("antivirus") ? "Option 3" : "Option 2"} — Have a technician do it</p>
        {failed.includes("backup") && <p className="mt-1 text-xs text-gray-500">The backup agent has no installer to download: use "Install it now" or a technician.</p>}
        <button onClick={() => { setFailureSeen(failed.join()); openSchedule(); }} className={`${secondaryBtn} mt-2 w-full`}>Book a technician</button>
        <button onClick={() => setFailureSeen(failed.join())} className={`${linkBtn} mt-4`}>Close</button>
      </div>
    </div>
  );

  // Whole minutes since the running install began, or null when not known.
  const waited = (kind: "antivirus" | "backup") => {
    const started = state?.installStarted?.[kind];
    return started ? Math.max(0, Math.floor((now - new Date(started).getTime()) / 60000)) : null;
  };

  // Where the automatic install of this step stands, as reported by the computer.
  const installStatus = (kind: "antivirus" | "backup") => state?.installs?.[kind] === "failed" ? (
    <div role="alert" className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900">
      The automatic install did not finish on your computer.
      <button onClick={() => run("retry", () => retryInstall(kind))} disabled={!!busy} className={secondaryBtn}>{busy === "retry" ? "Starting…" : "Install it now"}</button>
    </div>
  ) : (
    <div role="status" className="mt-3 rounded-xl border-2 border-green-400 bg-green-50 p-4">
      <div className="flex items-center gap-3">
        <span className="h-7 w-7 shrink-0 animate-spin rounded-full border-4 border-green-200 border-t-green-600" />
        <p className="text-base font-semibold text-green-950">Installing on your computer — please wait</p>
      </div>
      <p className="mt-3 text-sm font-medium text-green-950">This will take a few minutes, please be patient. It usually takes {WAIT[kind].text}.</p>
      {waited(kind) !== null && (
        <>
          <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-green-200">
            <div className="h-full rounded-full bg-green-600 transition-all" style={{ width: `${Math.min(95, Math.round((waited(kind)! / WAIT[kind].minutes) * 100))}%` }} />
          </div>
          <p className="mt-1 text-xs font-medium text-green-900">
            {waited(kind)! < 1 ? "Just started" : `Started ${waited(kind)} minute${waited(kind) === 1 ? "" : "s"} ago`}
            {waited(kind)! > WAIT[kind].minutes * 2 && " — this is taking longer than usual. You can keep waiting, or book a technician below."}
          </p>
        </>
      )}
      <p className="mt-3 text-sm text-green-900">You don't need to do anything: keep your computer switched on and connected to the internet, and leave this page open. It moves on by itself when the install is done. Thank you for your patience.</p>
    </div>
  );

  const markDone = (step: OnboardingStep) => run(`${step}-done`, () => setOnboardingStep(step, true));

  const technicianOffer = (
    <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-green-200 bg-green-50 p-4">
      <p className="text-sm text-green-950"><strong>Stuck, or would rather not do this yourself?</strong> An NVT technician can finish any of these steps with you.</p>
      <button onClick={openSchedule} className={primaryBtn}>Book a technician</button>
    </div>
  );

  return (
    <div className="mx-auto w-full max-w-2xl">
      {failurePopup}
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
            <p className="mt-1 text-sm text-gray-500">Your computer is set up and protected. You can check your antivirus and backup at any time from the menu on the left.</p>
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
            <ol className="mt-3 flex flex-wrap gap-2">
              {SETUP_STEPS.map(({ key, label }, index) => (
                <li key={key} aria-current={index === setupStep ? "step" : undefined} className={`rounded-full px-3 py-1 text-xs font-semibold ${steps[key] ? "bg-green-100 text-green-800" : index === setupStep ? "bg-green-500 text-white" : "bg-gray-100 text-gray-500"}`}>
                  {steps[key] ? "✓" : index + 1} {label}
                </li>
              ))}
            </ol>

            {setupStep === 0 && !downloaded && (
              <div className="mt-4 rounded-xl border border-gray-200 p-4">
                <h2 className="text-sm font-semibold text-black">Step 1 — Install the NVT management agent</h2>
                <p className="mt-1 text-sm text-gray-600">One small download for this {platformName[platform]} computer. It lets NVT look after your computer{autoNames && <> and install your {autoNames} for you</>}.</p>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <button onClick={downloadAgent} disabled={!!busy} className={primaryBtn}>{busy === "agent" ? "Preparing…" : "Download agent"}</button>
                  <button onClick={() => markDone("agent")} disabled={!!busy} className={linkBtn}>I've already installed it</button>
                </div>
              </div>
            )}

            {setupStep === 0 && downloaded && (
              <div className="mt-4 rounded-xl border border-green-200 bg-green-50 p-4">
                <h2 className="text-sm font-semibold text-green-950">Your download has started — now install it</h2>
                <ol className="mt-3 space-y-4 text-sm text-gray-700">
                  {platform === "windows" ? (
                    <>
                      <li><strong>1. Open the file.</strong> Click <strong>NVT-Essentials-Agent-Setup</strong> in your browser's downloads, or in your Downloads folder.</li>
                      <li><strong>2. Click "More info".</strong> Windows may show a blue box because the installer is new to it.
                        <Prompt tone="blue" title="Windows protected your PC" text={<>Microsoft Defender SmartScreen prevented an unrecognized app from starting. <u className="font-semibold">More info</u></>} buttons={["Don't run"]} press="" />
                      </li>
                      <li><strong>3. Click "Run anyway".</strong>
                        <Prompt tone="blue" title="Windows protected your PC" text="App: NVT-Essentials-Agent-Setup.exe" buttons={["Run anyway", "Don't run"]} press="Run anyway" />
                      </li>
                      <li><strong>4. Click "Yes".</strong> Windows asks for permission to install.
                        <Prompt tone="gray" title="User Account Control" text="Do you want to allow this app to make changes to your device?" buttons={["Yes", "No"]} press="Yes" />
                      </li>
                      <li><strong>5. That's it.</strong> The agent installs by itself in the background — there is nothing more to click.</li>
                    </>
                  ) : (
                    <>
                      <li><strong>1. Open Terminal.</strong>{platform === "darwin" && <> Press Cmd+Space, type "Terminal" and press Enter.</>}</li>
                      <li><strong>2. Paste this command and press Enter.</strong>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <code className="rounded-lg bg-gray-900 px-3 py-2 font-mono text-xs text-gray-100">{UNIX_INSTALL_COMMAND}</code>
                          <button onClick={() => navigator.clipboard.writeText(UNIX_INSTALL_COMMAND).then(() => setCopied(true))} className={linkBtn}>{copied ? "Copied" : "Copy"}</button>
                        </div>
                      </li>
                      <li><strong>3. Type your computer password</strong> when asked and press Enter. Nothing shows while you type — that is normal.</li>
                    </>
                  )}
                </ol>
                <p role="status" className="mt-4 flex items-center gap-2 rounded-lg bg-white px-3 py-2 text-sm font-medium text-green-900">
                  <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-green-500" />
                  Waiting for your computer to connect… this page moves to the antivirus step by itself, usually within a few minutes.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-4">
                  <button onClick={downloadAgent} disabled={!!busy} className={linkBtn}>{busy === "agent" ? "Preparing…" : "Download again"}</button>
                  <button onClick={() => markDone("agent")} disabled={!!busy} className={linkBtn}>I've done this</button>
                </div>
              </div>
            )}

            {setupStep === 1 && (
              <div className="mt-4 rounded-xl border border-gray-200 p-4">
                <p className="text-sm font-medium text-green-700">✓ Your management agent is connected.</p>
                <h2 className="mt-2 text-sm font-semibold text-black">Step 2 — Antivirus</h2>
                {auto.includes("antivirus") ? (
                  <>
                    <p className="mt-1 text-sm text-gray-600"><strong>We are installing Bitdefender on your computer for you.</strong>{macApproval && <> When your Mac asks, allow Bitdefender in System Settings.</>}</p>
                    {installStatus("antivirus")}
                    <p className="mt-3 text-sm text-gray-600">Would rather install it yourself? Download it and run the installer.</p>
                  </>
                ) : (
                  <p className="mt-1 text-sm text-gray-600">Download Bitdefender and run the installer. It configures itself and takes a few minutes.</p>
                )}
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <button onClick={downloadAntivirus} disabled={!!busy} className={auto.includes("antivirus") ? secondaryBtn : primaryBtn}>{busy === "antivirus" ? "Preparing…" : "Download antivirus"}</button>
                  <button onClick={() => markDone("antivirus")} disabled={!!busy} className={auto.includes("antivirus") ? primaryBtn : secondaryBtn}>Continue to backup</button>
                </div>
              </div>
            )}

            {setupStep === 2 && (
              <div className="mt-4 rounded-xl border border-gray-200 p-4">
                <p className="text-sm font-medium text-green-700">✓ Agent and antivirus are taken care of.</p>
                <h2 className="mt-2 text-sm font-semibold text-black">Step 3 — Backup agent</h2>
                {auto.includes("backup")
                  ? <><p className="mt-1 text-sm text-gray-600"><strong>We are installing your backup agent for you.</strong> There is nothing to download.</p>{installStatus("backup")}</>
                  : <p className="mt-1 text-sm text-gray-600">Your backup runs through the agent you have just installed — there is nothing more to download.</p>}
                <p className="mt-2 text-sm text-gray-600">You can choose which folders to back up on the <strong>Backup</strong> page, in the menu on the left.</p>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <button onClick={() => markDone("backup")} disabled={!!busy} className={primaryBtn}>Finish setup</button>
                  <button onClick={() => navigate("/user/backup")} className={secondaryBtn}>Open Backup</button>
                </div>
              </div>
            )}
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
