// Staff records (log lists and log files) used to be kept in the browser's
// shared Cache Storage. Nothing is stored there any more; this only removes
// what earlier versions left behind, and runs on logout and on a 401.
const LEGACY_CACHES = ["admin-log-files-v1", "admin-data-management-v1"];

export async function clearCache(): Promise<void> {
  if (!("caches" in window)) return;
  await Promise.all(LEGACY_CACHES.map((name) => caches.delete(name)));
}
