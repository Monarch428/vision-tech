const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const { jobStatus } = require('./utils/jobLock');
const { logger, redactUrl } = require("./utils/logger");
const { protect, authorize, STAFF_ROLES } = require("./middleware/auth.middleware");
const { notFound, errorHandler } = require("./middleware/error.middleware");
require("dotenv").config();
const { v2: cloudinary } = require("cloudinary");

const authRoutes = require('./routes/auth/auth.routes');
// const supportBookingRoutes  = require('./routes/support/supportBooking.routes');
const supportRequestRoutes  = require('./routes/support/supportRequest.routes');
const userRoutes = require('./routes/user-management/user.routes');
const userSubscriptionRoutes = require('./routes/subscription/userSubscription.routes');
const paymentRoutes = require('./routes/subscription/payment.routes');
const planRoutes = require('./routes/subscription/plan.routes');
const SystemLog = require("./models/system-log/SystemLogs");
const antivirusScheduleRoutes = require('./routes/antivirus/antivirusSchedule.route');
const systemConfig = require('./routes/system-config/systemConfig.route');
const startSubscriptionReminder = require("./cron/subscriptionReminder");
const selfHelpRoutes = require('./routes/selfHelp/selfHelp.route');
const dataManagementRoutes = require('./routes/data-management/dataManagement.route')
const startAntivirusScanScheduler = require("./cron/antivirusScanScheduler");
const { startRmmDeviceSync } = require("./cron/rmmDeviceSync");
const { startSubscriptionLifecycle } = require("./cron/subscriptionLifecycle");
const { handleWebhook: handleStripeWebhook } = require('./controllers/subscription/stripe.controller');
// const systemHealthRoutes = require("./routes/systemHealth/systemHealth.route");
// const deviceRoutes = require('./routes/rmm/device.route');
const tacticalRmmRoutes = require('./routes/rmm/tacticalRmm.route');
const companyRoutes = require('./routes/company/company.route');
const fileBackupRoutes = require('./routes/backup/fileBackup.route');
const { startFileBackupJobs } = require('./cron/fileBackups');
const deviceIdentityRoutes = require('./routes/deviceIdentity/deviceIdentity.route');


const app = express();
app.set('trust proxy', true);

const normalizeOrigin = (value) => (value || "").trim().replace(/\/$/, "");

const allowedOrigins = [
  process.env.FRONTEND_URL,
  ...(process.env.CORS_ALLOWED_ORIGINS || "").split(","),
  ...(process.env.NODE_ENV !== "production"
      ? [
          "http://localhost:5173",
          "http://127.0.0.1:5173",
          "https://depletion-cartoon-nephew.ngrok-free.dev",
          "http://192.168.1.10:5173",
        ]
      : []),
  ]
  .map(normalizeOrigin)
  .filter(Boolean);

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key:    process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

if (!process.env.BITDEFENDER_API_KEY) {
  logger.warn("BITDEFENDER_API_KEY is not set; antivirus features will fail.");
}

const corsOptions = {
  origin(origin, callback) {
    // Allow server-to-server requests and same-origin tools with no Origin header.
    if (!origin) {
      return callback(null, true);
    }

    const normalizedOrigin = normalizeOrigin(origin);

    if (allowedOrigins.includes(normalizedOrigin)) {
      return callback(null, true);
    }

    logger.warn(`CORS blocked for origin: ${normalizedOrigin}`);
    return callback(new Error(`CORS blocked for origin: ${normalizedOrigin}`));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  optionsSuccessStatus: 204,
};

app.use(
  cors(corsOptions)
);
app.options(/.*/, cors(corsOptions));

// Stripe signs the exact bytes it sends, so its webhook gets the raw body and
// must be registered before express.json().
app.post('/api/payments/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);

app.use(express.json());

// ✅ Request logger middleware
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    const duration = Date.now() - start;
    const user = req.user?.email || "guest";
    logger.info(
      `[${user}] ${req.method} ${redactUrl(req.originalUrl)} | Status: ${res.statusCode} | IP: ${req.ip} | Duration: ${duration}ms`
    );
  });
  next();
});

// Deployment health check (load balancer / process manager): 200 only when
// this instance can reach the database. No customer data, so no login.
app.get("/api/health", (req, res) => {
  const database = mongoose.connection.readyState === 1;
  res.set("Cache-Control", "no-store").status(database ? 200 : 503).json({
    status: database ? "ok" : "unavailable",
    database: database ? "connected" : "disconnected",
    uptimeSeconds: Math.round(process.uptime()),
  });
});

// Background job state for staff: last success/error, and runs that had to be recovered.
app.get("/api/health/jobs", protect, authorize(...STAFF_ROLES), async (req, res) => {
  try {
    res.set("Cache-Control", "private, no-store").json({ jobs: await jobStatus() });
  } catch (error) {
    res.status(500).json({ message: "Failed to read job status", error: error.message });
  }
});

// ✅ System logs routes
// Staff-only records: never stored by browsers, proxies or CDNs.
app.use("/api/system-logs", (req, res, next) => {
  res.set({ "Cache-Control": "private, no-store, max-age=0", Pragma: "no-cache" });
  next();
});

app.get("/api/system-logs", protect, authorize(...STAFF_ROLES), async (req, res) => {
  try {
    const { page = 1, limit = 10, type = "all", search = "" } = req.query;

    const query = {
      action: { $exists: true, $nin: [null, "UNKNOWN_ACTION"] }
    };

    if (type !== "all") query.type = type;

    if (search) {
      query.$or = [
        { action: { $regex: search, $options: "i" } },
        { userEmail: { $regex: search, $options: "i" } },
        { details: { $regex: search, $options: "i" } },
        { module: { $regex: search, $options: "i" } },
      ];
    }

    const [logs, total] = await Promise.all([
      SystemLog.find(query)
        .sort({ loggedAt: -1 })
        .skip((Number(page) - 1) * Number(limit))
        .limit(Number(limit)),
      SystemLog.countDocuments(query)
    ]);

    res.status(200).json({
      message: "System logs fetched successfully",
      total,
      page: Number(page),
      limit: Number(limit),
      totalPages: Math.ceil(total / Number(limit)),
      logs,
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch logs", error: error.message });
  }
});

app.get("/api/system-logs/stats", protect, authorize(...STAFF_ROLES), async (req, res) => {
  try {
    const [totalLogs, errors, warnings, success, info] = await Promise.all([
      SystemLog.countDocuments(),
      SystemLog.countDocuments({ type: "error" }),
      SystemLog.countDocuments({ type: "warning" }),
      SystemLog.countDocuments({ type: "success" }),
      SystemLog.countDocuments({ type: "info" }),
    ]);

    res.status(200).json({ totalLogs, errors, warnings, success, info });
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch log stats", error: error.message });
  }
});

// ✅ All other routes
app.use('/api/auth',               authRoutes);
app.use('/api/support-requests', supportRequestRoutes);
app.use('/api/v1/users',           userRoutes);
app.use('/api/user-subscriptions', userSubscriptionRoutes);
app.use('/api/payments',           paymentRoutes);
app.use('/api/plans',              planRoutes);
app.use('/api/antivirus-schedules', antivirusScheduleRoutes);
app.use('/api/self-help',          selfHelpRoutes);
app.use('/api/system-config',          systemConfig);
app.use('/api/data-management',          dataManagementRoutes);
// Tenant routes deliberately remain unavailable in production and unless the
// staging pilot explicitly opts in. Provider jobs are separately cron-gated.
if (process.env.NODE_ENV !== 'production'
  && process.env.DISABLE_CRON === 'true'
  && process.env.ENABLE_COMPANY_PILOT === 'true') {
  app.use('/api/companies', companyRoutes);
}
app.use('/api/devices', tacticalRmmRoutes);
app.use('/api/file-backups', fileBackupRoutes);
app.use('/api/device-identity', deviceIdentityRoutes);
app.use('/api/onboarding', require('./routes/onboarding/onboarding.route'));

app.use(notFound);
app.use(errorHandler);

// DISABLE_CRON=true (automated tests) loads the app without background jobs.
if (process.env.DISABLE_CRON !== 'true'
  && (process.env.NODE_ENV !== 'staging' || process.env.ENABLE_CRON === 'true')) {
  startSubscriptionReminder();
  startAntivirusScanScheduler();
  startRmmDeviceSync();
  startSubscriptionLifecycle();
  startFileBackupJobs();
}

module.exports = app;
