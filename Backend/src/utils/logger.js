const winston = require("winston");

const logger = winston.createLogger({
  level: "info",
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [new winston.transports.Console()],
  // Automated tests set NODE_ENV=test; request logs would drown out the results.
  silent: process.env.NODE_ENV === 'test',
});

// Device setup links carry one-time secrets (?token=… and the Windows callback
// code in the path); they must not end up in log files or the log database.
const redactUrl = (url) => String(url)
  .replace(/([?&](?:token|code|key|secret)=)[^&#]*/gi, '$1[redacted]')
  .replace(/(\/requests\/callback\/)[^/?#]+/i, '$1[redacted]');

module.exports = { logger, redactUrl };