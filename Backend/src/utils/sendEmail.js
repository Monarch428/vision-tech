const nodemailer = require('nodemailer');
const SystemConfig = require('../models/system-config/SystemConfig');
const { decryptSecret } = require('./secretBox');

// smtpOverride lets System Config > "Test email" try unsaved form values;
// any field it leaves empty falls back to the saved configuration, and then
// to SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS from the environment (so a
// server with SMTP only in .env can send before System Config is filled in).
const sendEmail = async ({ to, subject, html, smtpOverride }) => {
  const config = await SystemConfig.findOne().lean();
  const saved = config?.email || {};
  const override = smtpOverride || {};
  const pick = (field) => (override[field] !== undefined && override[field] !== '' ? override[field] : saved[field]);

  // The saved host decides the source: host, port, user and password always
  // come from the same place, never half from the database and half from .env.
  const fromEnv = !override.smtpHost && !saved.smtpHost && Boolean(process.env.SMTP_HOST);
  const smtpHost = fromEnv ? process.env.SMTP_HOST : pick('smtpHost');
  const smtpPort = fromEnv ? process.env.SMTP_PORT : pick('smtpPort');
  const smtpUsername = fromEnv ? process.env.SMTP_USER : pick('smtpUsername');
  const smtpPassword = fromEnv
    ? process.env.SMTP_PASS
    : override.smtpPassword ? override.smtpPassword : decryptSecret(saved.smtpPassword);
  const fromEmail = pick('fromEmail') || (fromEnv ? process.env.SMTP_USER : '');
  const fromName = pick('fromName') || 'NVT Essentials';

  if (!smtpHost || !smtpUsername || !smtpPassword || !fromEmail) {
    throw new Error('SMTP configuration is incomplete — please fill in System Config > Email settings');
  }

  const port = Number(smtpPort) || 587;

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port,
    secure: port === 465,
    auth: {
      user: smtpUsername,
      pass: smtpPassword,
    },
    // Certificates are verified unless explicitly allowed for a self-signed dev server.
    tls: { rejectUnauthorized: process.env.SMTP_ALLOW_SELF_SIGNED !== 'true' },
  });

  await transporter.sendMail({
    from: `"${fromName}" <${fromEmail}>`,
    to,
    subject,
    html,
  });
};

module.exports = sendEmail;
