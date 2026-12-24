const SelfHelpTool = require('../../models/tools/SelfHelpTool');
const DeviceAntivirus = require('../../models/tools/deviceAntivirus');
const fs = require('fs');
const path = require('path');
const { runBackup, backupDir } = require('../../cron/autoBackup');
const systemLogger = require("../../utils/systemLogger");
const rmm = require('../../utils/tacticalRmmClient');
const gz = require('../../utils/gravityZoneClient');
const { getAntivirusRunLimit, canRunAntivirusScan } = require('../../utils/antivirusRunLimit');

const { agentsForUser, userOwnsAgent, filterEndpointsForUser, ownedEndpointsForUser, userOwnsEndpoint } = require('../../utils/deviceOwnership');
const { isStaff } = require('../../middleware/auth.middleware');
const categoryMap = {
  'browser-cleanup': 'browser',
  'network-restart': 'network',
  'antivirus-scan': 'security',
  'start-backup': 'backup',
};

// GravityZone installation package to push to devices. Create this once in
// Control Center (Network > Packages) or via gz.createPackage(), then set
// the resulting packageId here.
//
// NOTE: .trim() this — a stray trailing space/newline copied into .env is
// a common, silent cause of GravityZone rejecting the request with
// "Invalid params" (the packageId still reads as truthy, so the "not
// configured" guard below won't catch it).
const DEFAULT_PACKAGE_ID = process.env.BITDEFENDER_PACKAGE_ID?.trim();

const normalizeBitdefenderValue = (value) => {
  if (value == null) return '';
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/\.(local|lan)$/i, '')
    .replace(/['"`]/g, '');
};

const findMatchingBitdefenderEndpoint = async (req, hostname, ipAddress = null) => {
  const targetHost = normalizeBitdefenderValue(hostname);
  const targetIp = normalizeBitdefenderValue(ipAddress);

  if (!process.env.CYBERSHIELD_SOLO_ID || (!targetHost && !targetIp)) return null;

  try {
    const { items = [] } = await gz.getEndpointsList({
      parentId: process.env.CYBERSHIELD_SOLO_ID,
      isManaged: true,
    });

    const owned = await filterEndpointsForUser(req, items || []);
    const match = owned.find((endpoint) => {
      const candidates = [
        endpoint?.name,
        endpoint?.hostname,
        endpoint?.computerName,
        endpoint?.displayName,
        endpoint?.deviceName,
        endpoint?.localName,
        endpoint?.hostName,
        endpoint?.friendlyName,
      ];

      const ips = [
        endpoint?.ip,
        endpoint?.ipAddress,
        endpoint?.localIp,
        endpoint?.localIP,
        endpoint?.lanIp,
        endpoint?.internalIp,
        endpoint?.privateIp,
        endpoint?.networkIp,
      ];

      const normalizedCandidates = candidates.map(normalizeBitdefenderValue);
      const normalizedIps = ips.map(normalizeBitdefenderValue);

      const hostMatches = normalizedCandidates.some((value) => {
        return Boolean(targetHost) && value === targetHost;
      });

      const ipMatches = normalizedIps.some((value) => {
        if (!value || !targetIp) return false;
        return value === targetIp;
      });

      return hostMatches || ipMatches;
    });

    return match || null;
  } catch (err) {
    console.warn('[findMatchingBitdefenderEndpoint] lookup failed:', err.message);
    return null;
  }
};

// ─── Backup storage location ──────────────────────────────────────────────
const BACKUP_DIR = path.resolve(backupDir);

const resolveSafeBackupPath = (storedPath) => {
  if (!storedPath) return null;
  const resolved = path.resolve(storedPath);
  if (!resolved.startsWith(BACKUP_DIR + path.sep) && resolved !== BACKUP_DIR) {
    return null;
  }
  return resolved;
};

async function matchEndpointForUser(user) {
  const device = await DeviceAntivirus.findOne({ user: user.id });
  if (!device?.hostname) {
    console.log("[matchEndpointForUser] no hostname, returning null");
    return null;
  }

  const { items } = await gz.getEndpointsList({
    parentId: process.env.CYBERSHIELD_SOLO_ID,
    isManaged: true,
    page: 1,
    perPage: 100,
    filters: { details: { name: device.hostname } },
    options: { includeScanLogs: true },
  });
  console.log("[matchEndpointForUser] gz returned items count:", items?.length);
  const match = (items || []).find((e) => e.name?.toLowerCase() === device.hostname.toLowerCase());
  // The hostname was typed by the customer, so it proves nothing on its own.
  return match && (await userOwnsEndpoint(user, match.id)) ? match : null;
}

// ─── matchEndpointById ────────────────────────────────────────────────────
// Resolves a GravityZone endpoint directly by id, for screens that let a
// user pick any company device (rather than the one tied to their own
// account via DeviceAntivirus.hostname). includeScanLogs is requested so
// the returned item carries lastSuccessfulScan, same as matchEndpointForUser.
async function matchEndpointById(endpointId) {
  const { items } = await gz.getEndpointsList({
    parentId: process.env.CYBERSHIELD_SOLO_ID,
    isManaged: true,
    page: 1,
    perPage: 100,
    options: { includeScanLogs: true },
  });
  return (items || []).find((e) => e.id === endpointId) || null;
}

// ─── taskTargetsEndpoint ───────────────────────────────────────────────────
// Determines whether a GravityZone scan-task object (from getScanTasksList)
// was targeted at a given endpointId. createScanTask() sends targetIds, so
// that's checked first; a few other plausible field names are checked as
// fallbacks since GravityZone's list response shape isn't fully documented.
//
// IMPORTANT: verify this against a real task object from your GravityZone
// instance (console.log one raw item from getScanTasksList()) — if the
// actual field name differs, update the `ids` line below accordingly.
function taskTargetsEndpoint(task, endpointId) {
  if (!task || !endpointId) return false;

  const ids =
    task.targetIds ||
    task.targets ||
    task.endpointIds ||
    (task.machineId ? [task.machineId] : null) ||
    (task.endpointId ? [task.endpointId] : null) ||
    [];

  if (Array.isArray(ids)) {
    return ids.map(String).includes(String(endpointId));
  }

  return String(ids) === String(endpointId);
}

// ─── startTool ────────────────────────────────────────────────────────────────
const startTool = async (req, res) => {
  try {
    const { toolId } = req.body;
    const category = categoryMap[toolId];
    if (!category) {
      return res.status(400).json({ success: false, message: 'Invalid tool' });
    }

    const record = await SelfHelpTool.create({
      user: req.user.id,
      category,
      scanStartedAt: new Date(),
      progress: 0,
      status: 'pending',
    });

    if (toolId === 'browser-cleanup' || toolId === 'network-restart') {
      await SelfHelpTool.findByIdAndUpdate(record._id, {
        progress: 100,
        status: 'completed',
        scanFinishedAt: new Date(),
      });

      return res.status(200).json({
        success: true,
        tool: { ...record.toObject(), progress: 100, status: 'completed' },
      });
    }

    if (toolId === 'antivirus-scan') {
      try {
        const scanLimit = getAntivirusRunLimit();
        const completedRuns = await SelfHelpTool.countDocuments({
          user: req.user.id,
          category: 'security',
          status: 'completed',
        });

        if (!canRunAntivirusScan(completedRuns, scanLimit)) {
          return res.status(403).json({
            success: false,
            message: `Your antivirus scan run limit has been reached (${scanLimit} completed scans). Please contact your admin to reset the quota or reinstall the package.`,
            limit: scanLimit,
            completedRuns,
          });
        }

        const antivirusRecord = await DeviceAntivirus.findOne({ user: req.user.id });
        let endpointId = antivirusRecord?.bitdefenderEndpointId;
        // A saved id is re-checked on every use: it may predate ownership checks.
        if (endpointId && !(await userOwnsEndpoint(req.user, endpointId))) endpointId = null;

        if (!endpointId) {
          const match = await findMatchingBitdefenderEndpoint(
            req,
            antivirusRecord?.hostname || req.user?.hostname || null,
            antivirusRecord?.ipAddress || null
          );

          if (match) {
            endpointId = match.id;
            if (antivirusRecord) {
              antivirusRecord.installStatus = 'installed';
              antivirusRecord.installCompletedAt = new Date();
              antivirusRecord.bitdefenderEndpointId = endpointId;
              await antivirusRecord.save();
            }
          }
        }

        if (!endpointId) {
          throw new Error('Bitdefender is not installed on your device yet.');
        }

        const task = await gz.createScanTask({ endpointId });
        const taskId = task?.taskId || task?.id || task;

        const updated = await SelfHelpTool.findByIdAndUpdate(
          record._id,
          { status: 'running', progress: 10, bitdefenderTaskId: taskId, endpointId },
          { new: true }
        );

        return res.status(200).json({
          success: true,
          tool: updated,
        });
      } catch (err) {
        console.error('[antivirus-scan] failed:', err.message);
        if (err.response) {
          console.error('[antivirus-scan] response status:', err.response.status);
          console.error('[antivirus-scan] response data:', JSON.stringify(err.response.data));
        }
        await SelfHelpTool.findByIdAndUpdate(record._id, { status: "failed" });
        return res.status(500).json({
          success: false,
          message: err.message || "Antivirus scan failed to start",
          debug: err.response?.data || err.message,
        });
      }
    }
    return res.status(200).json({ success: true, tool: record });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── getToolStatus ────────────────────────────────────────────────────────────
const getToolStatus = async (req, res) => {
  try {
    const tool = await SelfHelpTool.findById(req.params.id);
    if (!tool || (!isStaff(req) && String(tool.user) !== String(req.user.id))) {
      return res.status(404).json({ success: false, message: 'Tool not found' });
    }

    if (tool.category === 'security') {
      // ─── Poll GravityZone for scan task completion ─────────────────────
      if (tool.status !== 'completed' && tool.status !== 'failed' && tool.bitdefenderTaskId) {
        try {
          const taskStatus = await gz.getTaskStatus(tool.bitdefenderTaskId);
          // Adjust these field reads once you've confirmed the actual
          // getTasksList response shape against your GravityZone instance.
          const isFinished = taskStatus?.status === 'finished' || taskStatus?.status === 3;
          const threatsDetected = taskStatus?.infectedItems ?? taskStatus?.threatsDetected ?? 0;
          const filesScanned = taskStatus?.scannedItems ?? null;

          if (isFinished) {
            const update = {
              status: 'completed',
              progress: 100,
              scanFinishedAt: new Date(),
              threatsDetected,
              filesScanned,
            };
            await SelfHelpTool.findByIdAndUpdate(tool._id, update);
            Object.assign(tool, update);
          } else {
            const update = { status: 'running', progress: Math.max(tool.progress, 50) };
            await SelfHelpTool.findByIdAndUpdate(tool._id, update);
            Object.assign(tool, update);
          }
        } catch (err) {
          console.warn('[getToolStatus] GravityZone task status check failed:', err.message);
        }
      }
      return res.status(200).json({
        success: true,
        data: {
          id: tool._id,
          category: tool.category,
          progress: tool.progress,
          status: tool.status,
          scanStartedAt: tool.scanStartedAt,
          scanFinishedAt: tool.scanFinishedAt,
        },
      });
    }

    const taskStatus = await gz.getTaskStatus(tool.bitdefenderTaskId);
const isFinished = taskStatus?.status === 3;

if (isFinished) {
  const update = {
    status: 'completed',
    progress: 100,
    scanFinishedAt: new Date(),
    // filesScanned/threatsDetected intentionally left alone — this API
    // never provides them, so don't overwrite whatever's already there.
  };
  await SelfHelpTool.findByIdAndUpdate(tool._id, update);
  Object.assign(tool, update);
} else {
  const update = { status: 'running', progress: Math.max(tool.progress, 50) };
  await SelfHelpTool.findByIdAndUpdate(tool._id, update);
  Object.assign(tool, update);
}

    if (tool.progress < 100) {
      tool.progress = Math.min(tool.progress + 20, 100);
      if (tool.progress === 100) {
        tool.scanFinishedAt = new Date();
        tool.status = 'completed';
      }
      await tool.save();
    }

    return res.status(200).json({
      success: true,
      data: {
        id: tool._id,
        category: tool.category,
        progress: tool.progress,
        status: tool.progress === 100 ? 'completed' : 'running',
        scanStartedAt: tool.scanStartedAt,
        scanFinishedAt: tool.scanFinishedAt,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── getEndpoints ─────────────────────────────────────────────────────────────
// Kept for admin-facing screens (e.g. an admin RMM device list). No longer
// used by the user-facing Self-Help antivirus card.
const getEndpoints = async (req, res) => {
  try {
    const agents = await agentsForUser(req);
    return res.json({ success: true, agents });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── getScanResults ───────────────────────────────────────────────────────────
const getScanResults = async (req, res) => {
  try {
    const records = await SelfHelpTool.find({ category: 'security', ...(isStaff(req) ? {} : { user: req.user.id }) })
      .sort({ scanStartedAt: -1 })
      .limit(10)
      .populate('user', 'name email')
      .lean();

    return res.json({ success: true, result: { items: records, total: records.length } });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// ─── getScanReport ────────────────────────────────────────────────────────────
// Accepts an optional ?endpointId= query param so callers can request the
// scan report for any company device, not just the one tied to the
// logged-in user's own DeviceAntivirus.hostname. Falls back to the
// existing per-user lookup when no endpointId is given, so all previous
// callers of this route keep working unchanged.
const getScanReport = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;

    const requestedEndpointId =
      typeof req.query.endpointId === 'string' && req.query.endpointId.trim()
        ? req.query.endpointId.trim()
        : null;

    if (requestedEndpointId && !(await userOwnsEndpoint(req.user, requestedEndpointId))) {
      return res.status(404).json({ success: false, message: 'Endpoint not found' });
    }

    const match = requestedEndpointId
      ? await matchEndpointById(requestedEndpointId)
      : await matchEndpointForUser(req.user);

    if (!match) {
      return res.status(200).json({
        success: true,
        machine: null,
        recentScan: null,
        scans: [],
        stats: { filesScanned: 0, threatsBlocked: 0, totalScans: 0, completedScans: 0 },
        userLastScan: null,
      });
    }

    let details = null;
    try {
      details = await gz.getManagedEndpointDetails(match.id);
    } catch (e) {
      console.warn("[getScanReport] getManagedEndpointDetails failed:", e.message);
    }

    const machine = details
      ? {
          name: details.name,
          ip: details.ip,
          os: details.operatingSystem,
          agentVersion: details.agent?.productVersion ?? "",
          engineVersion: details.agent?.engineVersion ?? "",
          detection: details.malwareStatus?.detection ?? false,
          infected: details.malwareStatus?.infected ?? false,
          lastSeen: details.lastSeen,
          lastUpdate: details.agent?.lastUpdate,
          securityStatus: details.malwareStatus?.infected ? 0 : 1,
          signatureOutdated: details.agent?.signatureOutdated ?? false,
          productOutdated: details.agent?.productOutdated ?? false,
          updateDisabled:
            details.agent?.productUpdateDisabled || details.agent?.signatureUpdateDisabled || false,
        }
      : null;

    let gzTasks = [];
    try {
      const taskList = await gz.getScanTasksList();
      gzTasks = (taskList?.items || []).filter((t) => taskTargetsEndpoint(t, match.id));
    } catch (e) {
      console.warn("[getScanReport] getScanTasksList failed:", e.message);
    }
    const gzTaskById = new Map(gzTasks.map((t) => [t.id, t]));

    const selfHelpRecords = await SelfHelpTool.find({
      category: "security",
      endpointId: match.id,
      bitdefenderTaskId: { $exists: true, $ne: null },
    })
      .sort({ scanStartedAt: -1 })
      .limit(50)
      .populate("user", "name email")
      .lean();

    const toScanUser = (u) => (u ? { id: u._id.toString(), name: u.name ?? null, email: u.email ?? null } : null);

    // NOTE: records are now scoped to this endpoint via the endpointId
    // filter above, so we no longer drop them just because the matching
    // GravityZone task fell out of getScanTasksList()'s page/window —
    // that used to zero out `scans` entirely for endpoints whose tasks
    // weren't in the (possibly paginated/stale) global list.
    const scans = selfHelpRecords.map((r) => {
      const gzTask = gzTaskById.get(r.bitdefenderTaskId);
      const isFinished = gzTask?.status === 3 || r.status === "completed";
      const filesScannedAvailable = r.filesScanned != null && r.filesScanned > 0;
      return {
        id: r._id.toString(),
        taskId: r.bitdefenderTaskId || null,
        name: gzTask?.name || `Scan ${r._id}`,
        startDate: gzTask?.startDate || r.scanStartedAt,
        filesScanned: filesScannedAvailable ? r.filesScanned : null,
        filesScannedAvailable,
        threatsDetected: r.threatsDetected ?? undefined,
        status: isFinished ? "completed" : r.status === "running" ? "in progress" : "scheduled",
        requestedBy: toScanUser(r.user),
      };
    });

    // ─── Fill in missing scanned-file counts from the Reports API ────────────
    // getTaskStatus never returns file counts — only the Reports API does.
    // Only generates a report when something completed is still missing a
    // count, so this stays a no-op once a scan's count is saved to Mongo.
    try {
      const finishedWithoutCount = scans.filter((s) => s.status === "completed" && !s.filesScannedAvailable);
      if (finishedWithoutCount.length > 0) {
        const csvRows = await gz.getOnDemandScanCsvRows([match.id]);
        const sortedRows = [...csvRows].filter((r) => r.scanTime).sort((a, b) => a.scanTime - b.scanTime);
        const sortedTasks = [...finishedWithoutCount].sort(
          (a, b) => new Date(a.startDate) - new Date(b.startDate)
        );

        const usedIdx = new Set();
        for (const task of sortedTasks) {
          const taskStart = task.startDate ? new Date(task.startDate) : null;
          if (!taskStart) continue;
          const rowIdx = sortedRows.findIndex((r, idx) => !usedIdx.has(idx) && r.scanTime >= taskStart);
          if (rowIdx === -1) continue;
          usedIdx.add(rowIdx);

          task.filesScanned = sortedRows[rowIdx].filesScanned;
          task.filesScannedAvailable = true;
          await SelfHelpTool.findByIdAndUpdate(task.id, { filesScanned: sortedRows[rowIdx].filesScanned }).catch(() => {});
        }
      }
    } catch (e) {
      console.warn("[getScanReport] file-count report fallback failed:", e.message);
    }

    const mostRecent = scans[0] ?? null;

    const recentScan = match.lastSuccessfulScan
      ? {
          taskId: mostRecent?.taskId ?? null,
          taskName: match.lastSuccessfulScan.name,
          filesScanned: mostRecent?.filesScanned ?? null,
          filesScannedAvailable: mostRecent?.filesScannedAvailable ?? false,
          isClean: (mostRecent?.threatsDetected ?? 0) === 0,
          scanDate: match.lastSuccessfulScan.date,
          threatsDetected: mostRecent?.threatsDetected ?? 0,
          scannedBy: mostRecent?.requestedBy ?? null,
        }
      : mostRecent
      ? {
          taskId: mostRecent.taskId,
          taskName: mostRecent.name,
          filesScanned: mostRecent.filesScanned,
          filesScannedAvailable: mostRecent.filesScannedAvailable,
          isClean: (mostRecent.threatsDetected ?? 0) === 0,
          scanDate: mostRecent.startDate,
          threatsDetected: mostRecent.threatsDetected ?? 0,
          scannedBy: mostRecent.requestedBy,
        }
      : null;

    // Direct per-endpoint fallback for scanned-file count, sourced straight
    // from GravityZone's report data rather than the local Mongo join —
    // covers scans that were never recorded locally (e.g. run from
    // Control Center directly) but that GravityZone still confirms happened.
    if (recentScan && !recentScan.filesScannedAvailable && match.lastSuccessfulScan?.date) {
      try {
        const csvRows = await gz.getOnDemandScanCsvRows([match.id]);
        const scanDate = new Date(match.lastSuccessfulScan.date);
        const candidate = [...csvRows]
          .filter((r) => r.scanTime)
          .sort(
            (a, b) =>
              Math.abs(new Date(a.scanTime) - scanDate) -
              Math.abs(new Date(b.scanTime) - scanDate)
          )[0];

        if (candidate && Math.abs(new Date(candidate.scanTime) - scanDate) < 24 * 60 * 60 * 1000) {
          recentScan.filesScanned = candidate.filesScanned;
          recentScan.filesScannedAvailable = true;
        }
      } catch (e) {
        console.warn("[getScanReport] direct CSV fallback failed:", e.message);
      }
    }

    const userRecord = await SelfHelpTool.findOne({ user: userId, category: "security" }).sort({ scanStartedAt: -1 });
    const userLastScan = userRecord
      ? {
          id: userRecord._id.toString(),
          status: userRecord.status,
          progress: userRecord.progress ?? 0,
          filesScanned: userRecord.filesScanned ?? 0,
          threatsDetected: userRecord.threatsDetected ?? 0,
          scanStartedAt: userRecord.scanStartedAt,
          scanFinishedAt: userRecord.scanFinishedAt ?? null,
          filesScannedAvailable: userRecord.filesScanned != null && userRecord.filesScanned > 0,
        }
      : null;

    const stats = {
      filesScanned: scans.reduce((sum, s) => sum + (s.filesScannedAvailable ? s.filesScanned : 0), 0),
      threatsBlocked: scans.reduce((sum, s) => sum + (s.threatsDetected || 0), 0),
      totalScans: scans.length,
      completedScans: scans.filter((s) => s.status === "completed").length,
    };

    res.status(200).json({ success: true, machine, recentScan, scans, stats, userLastScan });
  } catch (error) {
    console.error("[getScanReport]", error.message);
    res.status(500).json({ success: false, message: "Error retrieving scan report", error: error.message });
  }
};

// ─── startBackup ──────────────────────────────────────────────────────────────
const startBackup = async (req, res) => {
  try {
    const record = await SelfHelpTool.create({
      user: req.user.id,
      category: 'backup',
      scanStartedAt: new Date(),
      progress: 0,
      status: 'pending',
    });

    const backupResult = await runBackup();

    const backupPath =
      typeof backupResult === 'string' ? backupResult : backupResult?.backupPath ?? null;
    const collections = Array.isArray(backupResult?.collections) ? backupResult.collections : undefined;

    let fileSize = null;
    if (backupPath) {
      try {
        fileSize = fs.statSync(backupPath).size;
      } catch (statErr) {
        console.warn('[startBackup] Could not stat backup file:', statErr.message);
      }
    } else {
      console.warn('[startBackup] runBackup() did not return a usable backupPath:', backupResult);
    }

    await SelfHelpTool.findByIdAndUpdate(record._id, {
      progress: 100,
      status: 'completed',
      scanFinishedAt: new Date(),
      backupPath,
      backupFileName: backupPath ? path.basename(backupPath) : null,
      backupFileSize: fileSize,
    });

    return res.status(200).json({
      success: true,
      message: 'Backup completed',
      backupPath,
      collections,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── listBackups ──────────────────────────────────────────────────────────────
const listBackups = async (req, res) => {
  try {
    const backups = await SelfHelpTool.find({
      user: req.user.id,
      category: 'backup',
      status: 'completed',
      backupPath: { $exists: true, $ne: null },
    })
      .sort({ scanFinishedAt: -1 })
      .select('_id backupFileName backupFileSize scanFinishedAt')
      .lean();

    return res.status(200).json({
      success: true,
      backups: backups.map((b) => ({
        id: b._id,
        fileName: b.backupFileName,
        size: b.backupFileSize,
        createdAt: b.scanFinishedAt,
      })),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── downloadBackup ───────────────────────────────────────────────────────────
const downloadBackup = async (req, res) => {
  try {
    const record = await SelfHelpTool.findById(req.params.id);
    if (!record || record.category !== 'backup') {
      return res.status(404).json({ success: false, message: 'Backup not found' });
    }

    if (record.user.toString() !== req.user.id.toString()) {
      return res.status(403).json({ success: false, message: 'Forbidden' });
    }

    const safePath = resolveSafeBackupPath(record.backupPath);
    if (!safePath || !fs.existsSync(safePath)) {
      return res.status(404).json({ success: false, message: 'Backup file not found on disk' });
    }

    return res.download(safePath, record.backupFileName || path.basename(safePath));
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── getReportData (debug endpoint) ──────────────────────────────────────────
const getReportData = async (req, res) => {
  try {
    const agentId = typeof req.query.agentId === 'string' && req.query.agentId.trim()
      ? req.query.agentId.trim()
      : null;
    if (!agentId) {
      return res.status(400).json({ message: 'agentId query param is required' });
    }
    const agentRes = await rmm.get(`/agents/${agentId}/`);
    if (!(await userOwnsAgent(req, agentRes.data))) {
      return res.status(404).json({ message: 'Device not found' });
    }
    return res.json(agentRes.data);
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// ─── getBitdefenderDownloadLink ─────────────────────────────────────────────
// Returns direct GravityZone installer download links for the configured
// package. No RMM device linking required — just asks GravityZone's
// Packages API for the install URLs so the frontend can offer a simple
// "Download Bitdefender" button.
const getBitdefenderDownloadLink = async (req, res) => {
  try {
    if (!DEFAULT_PACKAGE_ID) {
      return res.status(500).json({
        success: false,
        message: 'BITDEFENDER_PACKAGE_ID is not configured',
      });
    }

    // TEMPORARY DEBUG LOG — remove once confirmed stable.
    console.log('[getBitdefenderDownloadLink] packageId:', JSON.stringify(DEFAULT_PACKAGE_ID));

    // NOTE: GravityZone's getInstallationLinks method takes a packageName,
    // not a packageId (see gravityZoneClient.js for details) — so we use
    // theByPackageId wrapper, which resolves the name via getPackageDetails
    // first, then calls getInstallationLinks with it.
    const result = await gz.getInstallationLinksByPackageId(DEFAULT_PACKAGE_ID);

    if (!result) {
      return res.status(502).json({
        success: false,
        message: 'GravityZone did not return installation links.',
      });
    }

    // getInstallationLinks returns an Array per the GravityZone API docs —
    // guard against both array and object shapes just in case.
    const linkData = Array.isArray(result) ? result[0] : result;

    if (!linkData) {
      return res.status(502).json({
        success: false,
        message: 'GravityZone returned an empty installation links list — check the package exists and is published in Control Center > Configuration > Update > Components.',
      });
    }

    return res.status(200).json({
      success: true,
      links: {
        windows: linkData.installLinkWindows || null,
        linux: linkData.installLinkLinux || null,
        mac: linkData.installLinkMac || null,
      },
    });
  } catch (error) {
    console.error('[getBitdefenderDownloadLink] failed:', error.message);
    if (error.rpcError) {
      console.error('[getBitdefenderDownloadLink] rpcError:', JSON.stringify(error.rpcError));
    }
    // The customer is told what it means for them; the technical reason
    // (logged above) is for staff. 403 = the API key is not allowed to use
    // GravityZone's Packages API.
    return res.status(502).json({
      success: false,
      code: 'ANTIVIRUS_DOWNLOAD_UNAVAILABLE',
      message: 'The antivirus installer cannot be downloaded right now because our antivirus service did not allow it. This is a problem on our side, not with your computer, and it does not stop an automatic install that is already running. Please try again later or contact support.',
    });
  }
};

async function matchEndpointByIp(req) {
  const clientIp = getClientIp(req);
  console.log('[matchEndpointByIp] clientIp:', clientIp);
  if (!clientIp) return null;

  const items = await gz.getAllEndpoints({ parentId: process.env.CYBERSHIELD_SOLO_ID, isManaged: true });

  const endpoints = items || [];
  console.log('[matchEndpointByIp] endpoint ips:', endpoints.map(e => `${e.name}:${e.ip}`));
  return endpoints.find((e) => e.ip === clientIp) || null;
}

// User confirms their machine's hostname after downloading + installing manually.
// Creates/updates a DeviceAntivirus record keyed by hostname instead of rmmAgentId,
// then the existing install-status polling (by hostname) takes it from here.
const registerDeviceHostname = async (req, res) => {
  try {
    const { hostname, ipAddress } = req.body;
    if (!hostname || typeof hostname !== 'string' || !hostname.trim()) {
      return res.status(400).json({ success: false, message: 'hostname is required' });
    }

    const record = await DeviceAntivirus.findOneAndUpdate(
      { user: req.user.id },
      {
        user: req.user.id,
        hostname: hostname.trim(),
        ipAddress: ipAddress ? String(ipAddress).trim() : null,
        installStatus: 'installing',
        installStartedAt: new Date(),
        installError: null,
        bitdefenderEndpointId: null,
      },
      { upsert: true, new: true }
    );

    return res.status(200).json({ success: true, device: record });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  let ip = xff ? xff.split(',')[0].trim() : req.socket.remoteAddress;
  if (ip && ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}

const getBitdefenderEndpoint = async (req, res) => {
  try {
    const clientIp = getClientIp(req);
    console.log('[getBitdefenderEndpoint] clientIp:', clientIp);

    // Customers behind the same public IP must not be handed each other's
    // endpoint, so only endpoints this account owns are candidates.
    const endpoints = await ownedEndpointsForUser(req.user);

    if (!clientIp || !endpoints.length) {
      return res.status(200).json({ success: true, endpoint: null });
    }

    const matches = endpoints.filter((item) => item.ip === clientIp);

    if (matches.length !== 1) {
      console.log('[getBitdefenderEndpoint] match count:', matches.length, '- not resolving');
      return res.status(200).json({ success: true, endpoint: null });
    }

    const endpoint = matches[0];

    await DeviceAntivirus.findOneAndUpdate(
      { user: req.user.id },
      { user: req.user.id, bitdefenderEndpointId: endpoint.id },
      { upsert: true }
    ).catch((e) => console.warn('[getBitdefenderEndpoint] failed to persist device:', e.message));

    return res.status(200).json({
      success: true,
      endpoint: {
        id: endpoint.id,
        name: endpoint.name,
        ip: endpoint.ip || null,
        macs: endpoint.macs || [],
      },
    });
  } catch (error) {
    console.error('[getBitdefenderEndpoint]', error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── runBitdefenderScan ─────────────────────────────────────────────────────
// Runs a scan on the LOGGED-IN USER's own registered device, resolved via
// DeviceAntivirus.bitdefenderEndpointId. If that field isn't set yet (device
// never IP-matched or hostname-registered successfully), this correctly
// fails with "Bitdefender endpoint not found" — that's not a bug, it means
// this user's own device hasn't completed setup. Use runScanOnEndpoint
// instead for the "pick any company device" flow.
const runBitdefenderScan = async (req, res) => {
  try {
    const device = await DeviceAntivirus.findOne({
      user: req.user.id,
    });

    if (!device?.bitdefenderEndpointId || !(await userOwnsEndpoint(req.user, device.bitdefenderEndpointId))) {
      return res.status(400).json({
        success: false,
        message: "Bitdefender endpoint not found",
      });
    }

    const scanRecord = await SelfHelpTool.create({
      user: req.user.id,
      category: "security",
      scanStartedAt: new Date(),
      progress: 10,
      status: "running",
      endpointId: device.bitdefenderEndpointId,
    });

    const result = await gz.createScanTask({
      endpointId: device.bitdefenderEndpointId,
      type: 1,
      name: `Quick Scan ${scanRecord._id}`,
    });

    const taskId =
      result?.taskId ||
      result?.id ||
      result;

    scanRecord.bitdefenderTaskId = taskId;

    await scanRecord.save();

    return res.status(200).json({
      success: true,

      scan: {
        id: scanRecord._id,
        taskId,
        status: "running",
        progress: 10,
      },
    });

  } catch (error) {
    console.error(
      "[runBitdefenderScan]",
      error.message
    );

    return res.status(500).json({
      success: false,
      message:
        error.message ||
        "Failed to start Bitdefender scan",
    });
  }
};

// ─── getBitdefenderInstallStatus ────────────────────────────────────────────
// Polls GravityZone for the endpoint matching this device's hostname.
// Now retries the match any time status isn't already 'installed' — not just
// while 'installing' — so re-entering the page (e.g. after a manual install
// done outside this flow, or a stale 'failed'/'pending' state) still picks
// up the target id as soon as GravityZone shows it.
const getBitdefenderInstallStatus = async (req, res) => {
  try {
    const record = await DeviceAntivirus.findOne({ user: req.user.id });
    if (!record) {
      // No install record yet == not installed. Not an error state.
      return res.status(200).json({ success: true, device: null });
    }

    if (record.installStatus !== 'installed' && record.hostname) {
      try {
        const { items } = await gz.getEndpointsList({
          parentId: process.env.CYBERSHIELD_SOLO_ID,
          isManaged: true,
          page: 1,
          perPage: 100,
          filters: {
            details: {
              name: record.hostname,
            },
          },
        });
        const match = (items || []).find(
          (e) => e.name?.toLowerCase() === record.hostname.toLowerCase()
        );

        // The hostname was typed by the customer; link it only when it is their device.
        if (match && (await userOwnsEndpoint(req.user, match.id))) {
          record.installStatus = 'installed';
          record.installCompletedAt = new Date();
          record.bitdefenderEndpointId = match.id;
          await record.save();
        }
      } catch (err) {
        console.warn('[getBitdefenderInstallStatus] GravityZone lookup failed:', err.message);
      }
    }

    return res.status(200).json({
      success: true,
      device: {
        hostname: record.hostname,
        installStatus: record.installStatus,
        bitdefenderEndpointId: record.bitdefenderEndpointId,
        installError: record.installError,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

const CYBERSHIELD_SOLO_ID = "66475704f09a97869c028180"; // Cybershield Solo companyId

// ─── listCompanyEndpoints ───────────────────────────────────────────────
// Lists every device under Cybershield Solo directly, bypassing the
// per-user hostname-matching flow. For an admin/manual "pick a device
// and scan it" UI.
const listCompanyEndpoints = async (req, res) => {
  try {
    const result = { items: await gz.getAllEndpoints({ parentId: process.env.CYBERSHIELD_SOLO_ID, isManaged: true }) };

    const endpoints = await filterEndpointsForUser(req, (result?.items || []).map((e) => ({
      id: e.id,
      name: e.name,
      ip: e.ip || null,
      os: e.operatingSystemVersion || null,
    })));

    return res.status(200).json({ success: true, endpoints });
  } catch (error) {
    console.error("[listCompanyEndpoints]", error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── runScanOnEndpoint ───────────────────────────────────────────────────
// Runs a scan on an endpointId given directly in the request body (from the
// "pick any company device" dropdown), rather than resolving it through
// DeviceAntivirus.hostname/bitdefenderEndpointId for the logged-in user.
// FIX: this had been overwritten to look up DeviceAntivirus by req.user.id
// instead of reading endpointId from req.body — restored to its intended
// behavior below. Still logs to SelfHelpTool (with endpointId set) so it
// shows up in scan history / getScanReport for that specific device.
const runScanOnEndpoint = async (req, res) => {
  try {
    const { endpointId } = req.body;
    if (!endpointId) {
      return res.status(400).json({ success: false, message: "endpointId is required" });
    }

    // Only allow scans on endpoints that belong to the requesting user.
    const listed = { items: await gz.getAllEndpoints({ parentId: process.env.CYBERSHIELD_SOLO_ID, isManaged: true }) };
    const owned = await filterEndpointsForUser(req, listed?.items || []);
    if (!owned.some((e) => e.id === endpointId)) {
      return res.status(404).json({ success: false, message: "Endpoint not found" });
    }

    const scanRecord = await SelfHelpTool.create({
      user: req.user.id,
      category: "security",
      scanStartedAt: new Date(),
      progress: 10,
      status: "running",
      endpointId,
    });

    const result = await gz.createScanTask({
      endpointId,
      type: 1,
      name: `Quick Scan ${scanRecord._id}`,
    });

    const taskId = result?.taskId || result?.id || result;
    scanRecord.bitdefenderTaskId = taskId;
    await scanRecord.save();

    return res.status(200).json({
      success: true,
      scan: { id: scanRecord._id, taskId, status: "running", progress: 10 },
    });
  } catch (error) {
    console.error("[runScanOnEndpoint]", error.message);
    return res.status(500).json({ success: false, message: error.message || "Failed to start scan" });
  }
};

module.exports = {
  startTool,
  getToolStatus,
  getEndpoints,
  getScanResults,
  getScanReport,
  startBackup,
  listBackups,
  downloadBackup,
  getReportData,
  getBitdefenderInstallStatus,
  registerDeviceHostname,
  runBitdefenderScan,
  getBitdefenderDownloadLink,
  getBitdefenderEndpoint,
  listCompanyEndpoints,
  runScanOnEndpoint,
};