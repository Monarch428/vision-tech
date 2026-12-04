# Vision Tech — Backend

Express 5 + MongoDB (Mongoose) API for the Vision Tech customer portal. It integrates
Tactical RMM (device monitoring), Bitdefender GravityZone (antivirus), PayPal (payments),
Cloudinary (admin file uploads) and SMTP (login codes, alerts, reminders).

## Setup

```bash
cp .env.example .env    # fill in the values
npm install
npm run seed:dev        # plans, system configuration, staff accounts (SEED_* variables)
npm run dev             # nodemon on PORT (default 5000)
```

On macOS, port 5000 is often taken by AirPlay Receiver; set `PORT=5001` (and point the
frontend's `VITE_API_BASE_URL` at it) or turn AirPlay Receiver off.

| Script | Purpose |
|---|---|
| `npm run dev` | Development server with auto-reload |
| `npm start` | Production server |
| `npm run seed:dev` / `seed:prod` | Create or update plans, system config and configured staff accounts |
| `npm test` | Automated tests (own `*_test` database, fake Tactical/GravityZone; never touches real data) |
| `npm run preflight` | Read-only pre-launch check of settings, data and Tactical access (see `docs/ROLLOUT.md`) |

## Roles and access

Roles: `user` (customer), `admin` (operations), `superadmin` — shown as **Super Admin** (system owner;
only one allowed; formerly `support`, migrated automatically at startup).
Routes use `protect` (valid JWT) and `authorize(...roles)` from `src/middleware/auth.middleware.js`.

Set `SEED_SUPERADMIN_NAME`, `SEED_SUPERADMIN_EMAIL`, and
`SEED_SUPERADMIN_PASSWORD` before the first production seed. The seed creates the
single Super Admin account and its Enterprise access. It refuses to replace a
different existing Super Admin.

| Area | user | admin | superadmin |
|---|---|---|---|
| Own profile, subscription (cancel / reactivate), payments, invoices, tickets, devices | ✓ own only | ✓ | ✓ |
| All users, subscriptions, payments, tickets, antivirus schedules; ticket assignment | | ✓ | ✓ |
| System logs, data management, full-database backups | | ✓ | ✓ |
| Read system configuration | | ✓ | ✓ |
| Change system configuration, send test email | | | ✓ |

## RMM (Tactical RMM)

Each customer's devices live in their own Tactical RMM Site under one Client
(System Configuration → RMM). A customer account gets its own Site, named "Name <email>",
as soon as it is active (sign-up, OTP verification, or created by staff), and again on its first
Add New Device if that failed; this needs Site IDs `*`. Staff can still change the link in
User Management → Edit User (stored as `rmm.siteId`). Customers only see agents in their linked Site, and Bitdefender
endpoints whose name matches one of those agents' hostnames (`src/utils/deviceOwnership.js`).
Typed serial numbers no longer decide ownership.

| Setting | Meaning |
|---|---|
| System Configuration → RMM → **RMM Client ID** | Client holding one Site per customer |
| System Configuration → RMM → **Site IDs the portal may change** | Safety lock: Sites the app may change (installer links, uninstall, scripts, backups). `*` = all; a test Site id while developing; empty = none |

The two RMM settings are stored in the database (`src/utils/rmmSettings.js`) and take effect
when saved. On the first start after this was added, `RMM_CLIENT_ID` / `RMM_WRITE_ALLOWED_SITE_IDS`
from `.env` are copied in once; after that `.env` is not read for them.

Installer links are generated server-side for the caller's Site and expire after 1 hour.

**Device registry and limits.** `src/cron/rmmDeviceSync.js` mirrors our Client's agents into
`RmmDevice` every 5 minutes (read-only towards Tactical RMM). An account's device limit is the
number of computers its plan was bought for (`src/utils/planLimits.js`; Free is 1). Customers at their limit
can't create installers; devices beyond the limit (newest first) are flagged `overLimit` and
staff are emailed once. Nothing is uninstalled automatically.

**Monitoring and alerts.** The sync job runs every 2 minutes; device metrics (fullest disk,
and CPU/memory on Windows) and Tactical check results are refreshed per device every 10
minutes, at most 5 Tactical calls at a time. `GET /api/devices` reads this cache. Alerts
(`RmmAlert`, `src/utils/rmmAlerts.js`) open when a device has been offline for over 30 minutes
or one of its Tactical checks fails (thresholds come from the RMM's check policy), and resolve
on their own when the problem clears. Problems found the first time a device is evaluated are a
silent baseline; each new alert emails the customer and staff once (System Configuration →
Notifications → Device Alerts). `GET /api/devices/alerts`, staff can acknowledge.

**Device details and remote actions.** `GET /api/devices/:id/details` returns hardware, all
disks, Tactical checks, installed software, pending Windows updates, and recent alerts and
actions. `POST /api/devices/:id/actions/:action` (`{ "confirm": true }`) runs one of a fixed set
of actions (`src/utils/rmmActions.js`): `restart` and `disk-cleanup` (Windows; Tactical library
scripts `RMM_SCRIPT_RESTART_ID` / `RMM_SCRIPT_CLEANUP_ID`, restart with a 60-second warning) and
`antivirus-scan` (Bitdefender GravityZone, Windows/macOS). The device must be online; each action
has a per-device cooldown, customers are limited to 10 actions an hour, every request is logged
in `RmmAction`, and the write safety lock applies. There is no free-form command execution.
Staff get a remote-desktop link to `RMM_WEB_URL/takecontrol/<agent>` (Tactical login required).

**Staff console** (frontend `/admin/devices`): every device with its customer, status, disk
and alerts, with filters and totals (`GET /api/devices/console`), the alerts list, and the RMM
activity log (`GET /api/devices/audit`: installer links, Site links, actions, removals, limit
alerts). Moving a device to another customer is done in Tactical RMM (Edit agent → Site), because
this API key can't edit agents; ownership follows on the next sync.

**Customer file backup** (Self-Help → File Backup, `src/utils/fileBackups.js`). Customers on
any plan back up Documents, Desktop and/or Pictures from their own online Windows computer. The
portal runs the Tactical script `scripts/rmm/file-backup.ps1` (`RMM_SCRIPT_FILE_BACKUP_ID`) as
SYSTEM; it zips the signed-in user's folders (skipping locked and OneDrive cloud-only files) and
uploads the zip in parts (`BACKUP_PART_MB`) to `BACKEND_PUBLIC_URL/api/file-backups/agent/*`,
authenticated by a one-time token valid for 6 hours. Parts are private raw files in Cloudinary;
the download joins them back into one zip. Storage per plan is in `src/utils/planLimits.js`
(Free 500 MB); the newest 2 backups of each device are kept. An optional weekly automatic backup
runs from the hourly job (`src/cron/fileBackups.js`), which also fails backups a device never
finished. The write safety lock applies. This is separate from the staff-only database backup.

**Removing a device** (`DELETE /api/devices/:agentId`) uninstalls the agent through Tactical
RMM, for the owner or staff, only on Sites allowed in System Configuration → RMM.

**Plan end** (`src/cron/subscriptionLifecycle.js`, daily 00:30): a paid plan whose period ended
without renewal becomes `expired` with a 7-day `graceUntil`; the customer is emailed and keeps
their plan until then, after which the account moves to Free and device limits are re-checked.
Renewing the same plan early extends it from its current end date.

## Access control and operational safety

- **Sessions end on the server.** Every request re-reads the account's role, active state and session version (`src/middleware/auth.middleware.js`, `src/utils/sessions.js`). Logout (`POST /api/auth/logout`), deactivation, a role change and a password change or reset sign the account out everywhere at once. Only the Super Admin can create, change, deactivate or delete a Super Admin.
- **Antivirus actions are tied to the customer's own devices.** A GravityZone endpoint counts as a customer's only when its name matches an RMM agent in their Site and no other customer's agent or second endpoint shares that name (`src/utils/deviceOwnership.js`). This is checked when a scan is booked and again when the scheduled job runs it; typed hostnames, IP matches and saved endpoint ids are not trusted on their own. Customers therefore need the RMM agent installed before Bitdefender can be linked.
- **Log files are private.** Listings are sent `Cache-Control: private, no-store`, never include the storage URL, and files are downloaded through `GET /api/data-management/files/:publicId/download` (staff only). New uploads are stored as Cloudinary `authenticated` assets; files uploaded earlier keep their public URL until they are re-uploaded. One-time device setup tokens are removed from request logs.
- **Payments recover after a failure.** Activating a plan is repeatable per gateway transaction (one extension, one invoice), and a fulfilment interrupted by a crash is resumed by the next webhook retry or customer return after 5 minutes (`src/utils/paymentClaims.js`). PayPal is called through its REST API directly (`src/utils/paypal.js`; the deprecated Checkout Server SDK is no longer used). Renewal is manual: customers are reminded by email and renew from Billing; nothing is charged automatically.
- **Background jobs run once.** Scheduled scans, subscription jobs and backups take a database lock with a timeout (`src/utils/jobLock.js`); a run that died is picked up again and counted. `GET /api/health` is the deployment health check and `GET /api/health/jobs` (staff) shows each job's last success, error and recoveries. The RMM device sync uses the same lock; instances that did not run it read the last sync time from the shared job record.

## Sign-up and onboarding

New customers pay before anything technical happens (`src/utils/onboarding.js`, frontend `/onboarding`):

1. **Register** (`POST /api/auth/register`, `source: "usercreated"`): name, email, password, a paid
   `planName` and the number of `computers`. No device details. The emailed code signs them in.
2. **Payment**: Stripe or PayPal as below. The first verified payment sets `onboarding.paidAt` and sends
   a welcome email (in addition to the receipt). Until then `POST /api/devices/generate-installer` and
   `GET /api/self-help/bitdefender/download-link` answer `402 PAYMENT_REQUIRED`. The customer can still
   look around the portal, where a banner points back to `/onboarding` (a page inside the portal layout).
3. **Installation method** (`PUT /api/onboarding/method`): `self` or `technician`.
   `POST /api/onboarding/technician { preferredAt, phone, notes }` books a technician at any point; it
   creates (or re-times) a support ticket, so staff handle it in Support Requests, and emails staff and
   the customer. The technician confirms the time with the customer; there is no calendar integration.
4. **Setup steps** (agent, antivirus, backup): `GET /api/onboarding` reports each as done when the
   customer ticks it (`PUT /api/onboarding/steps/:step`) or when it is detected (an enrolled device, an
   installed Bitdefender record, a completed or scheduled file backup). The portal shows a
   "Continue setup" banner until all three are done.

Only self-sign-ups have `onboarding.required`. Older and staff-created customer accounts join the flow
when they choose **Subscribe** or **Set up my computer** on the dashboard (`POST /api/onboarding/start`).

## Payments

Customers choose **PayPal** or **Card (Stripe)**; both charge one plan period at a time. The
server sets the price from the `Plan` collection and activates a plan only after the payment
is verified: PayPal by capturing the order (`POST /api/payments/paypal/capture-order`), Stripe
by asking Stripe for the Checkout Session when the customer returns
(`POST /api/payments/stripe/confirm`) and through the signed webhook
(`POST /api/payments/stripe/webhook`). A `PaymentClaim` with a unique key per gateway payment
makes fulfilment idempotent when both arrive.

**Plans and prices.** The price list is `PLAN_CATALOGUE` in `src/utils/plans.js`. It is written to
the `Plan` collection every time the server starts, and every page reads it from `GET /api/plans`,
so changing a price there and restarting updates it everywhere. Prices are per computer per month:

| | Computers | Each |
|---|---|---|
| Home: Starter / Duo / Family | 1 / 2 / 3–5 | $45 / $40 / $30 |
| Business: Solo / Team / Office | 1 / 2–5 / 6–10 | $85 / $75 / $65 |
| Business Custom | 11+ | quoted individually; not sold online |

A purchase names Home or Business and a number of computers; the server picks the tier and charges
price × computers. Support time is 1 hour a month for Home and 2 hours per computer per month,
pooled, for Business, counted per monthly period (no roll-over). The older `pro` and `enterprise`
plans can no longer be bought; accounts still on them keep their old limits.

**Test accounts.** Emails listed in `TEST_ACCOUNT_EMAILS` pay by card through Stripe's test mode
(`STRIPE_TEST_SECRET_KEY`), in production too. Stripe's test cards work there (4242 4242 4242 4242,
any future expiry, any CVC) and no money moves. Their payments are marked `isTest`, shown as "Test"
to staff and left out of revenue totals. Everyone else always pays through the live key, and a
test-mode payment cannot activate an account that is not on the list. PayPal is not affected: a
test account paying with PayPal pays for real.
Each payment emails the customer a receipt (best effort; needs SMTP).

**Staff (Admin → Payments, `GET /api/payments/admin`)** see every payment from both gateways
with filters and totals, download invoices, and issue **full refunds**
(`POST /api/payments/:id/refund { confirm: true, reason }`, `src/utils/refunds.js`): the refund
is made at Stripe or PayPal, the payment is marked `refunded`, the customer is emailed, and if it
was their latest payment the account moves to Free. Refunds made in the Stripe Dashboard arrive
via the `charge.refunded` webhook; disputes are logged and emailed to staff, and a **lost**
dispute (`charge.dispute.closed`) is treated like a refund.

**PayPal outcomes** (`src/utils/paypalPayments.js`): a completed capture activates the plan; a
**pending** capture is recorded and activated when the PayPal webhook
(`POST /api/payments/paypal/webhook`, verified with PayPal using `PAYPAL_WEBHOOK_ID`) reports
`PAYMENT.CAPTURE.COMPLETED`, or marked failed on `DENIED`; a declined funding source returns
`INSTRUMENT_DECLINED` so the PayPal button lets the buyer choose another. Refunds and reversals
made in PayPal are recorded like Stripe's.
`src/utils/planActivation.js` keeps the subscription and the user's `plan` field (which
drives device limits) in sync. `PAYPAL_MODE=live` switches from Sandbox to live payments.

## Secrets in the database

The SMTP password is never returned by the API (`smtpPasswordSet` tells the UI whether one
is saved) and is encrypted with AES-256-GCM when `CONFIG_ENCRYPTION_KEY` is set.

## Scheduled jobs

Run inside the web process (`src/cron`): subscription renewal reminders (daily 09:00),
plan-end grace handling (daily 00:30), RMM device sync and alerts (every 2 minutes),
antivirus scan scheduler (every minute) and the database backup (daily 10:55, written to
`vision-tech-backup/` on local disk). On hosts with ephemeral disks or sleeping free
instances (e.g. Render free tier), backups are lost and jobs pause.
