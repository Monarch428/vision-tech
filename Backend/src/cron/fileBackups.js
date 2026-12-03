const cron = require('node-cron');
const { expireStaleBackups, runScheduledBackups } = require('../utils/fileBackups');
const systemLogger = require('../utils/systemLogger');
const { runExclusive } = require('../utils/jobLock');

// Hourly: fail backups whose device never finished, then start weekly
// automatic backups that are due (offline devices are retried next hour).
const runFileBackupJobs = async () => {
  await expireStaleBackups();
  await runScheduledBackups();
};

const startFileBackupJobs = () => {
  cron.schedule('20 * * * *', () => {
    runExclusive('file-backups', 30 * 60 * 1000, runFileBackupJobs).catch((error) =>
      systemLogger({ type: 'error', action: 'FILE_BACKUP_JOB_ERROR', details: error.message, module: 'backup' })
    );
  });
};

module.exports = { startFileBackupJobs, runFileBackupJobs };
