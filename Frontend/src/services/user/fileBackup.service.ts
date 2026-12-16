import { isAxiosError } from "axios";
import API from "./rmm.service";

// Customer file backups: the RMM agent zips folders on the customer's own
// computer and uploads them to cloud storage (Backend: /api/file-backups).
// A folder or files picked in the browser are zipped and uploaded by the page.

export type FileBackupStatus = "pending" | "running" | "completed" | "failed";

export interface FileBackup {
  id: string;
  agentId: string;
  hostname: string | null;
  folders: string[];
  trigger: "manual" | "schedule" | "browser";
  status: FileBackupStatus;
  error: string | null;
  size: number;
  fileCount: number | null;
  skippedCount: number | null;
  createdAt: string;
  completedAt: string | null;
}

export interface FileBackupSchedule {
  agentId: string;
  folders: string[];
  enabled: boolean;
  lastRunAt: string | null;
}

export interface FileBackupOverview {
  backups: FileBackup[];
  usage: { plan: string; used: number; limit: number };
  folders: string[];
  keepPerDevice: number;
  partBytes: number; // size of one uploaded piece
  schedules: FileBackupSchedule[];
}

export const getFileBackups = async (): Promise<FileBackupOverview> => {
  const { data } = await API.get<FileBackupOverview & { success: boolean }>("/file-backups");
  return data;
};

export const startFileBackup = async (agentId: string, folders: string[]): Promise<FileBackup> => {
  const { data } = await API.post<{ success: boolean; backup: FileBackup }>("/file-backups", { agentId, folders });
  return data.backup;
};

export const setFileBackupSchedule = async (agentId: string, folders: string[], enabled: boolean): Promise<FileBackupSchedule> => {
  const { data } = await API.put<{ success: boolean; schedule: FileBackupSchedule }>("/file-backups/schedule", { agentId, folders, enabled });
  return data.schedule;
};

// A backup the page uploads itself: start it, send the zip in pieces, then
// say how it ended.
export const startBrowserBackup = async (name: string): Promise<FileBackup> => {
  const { data } = await API.post<{ success: boolean; backup: FileBackup }>("/file-backups/browser", { name });
  return data.backup;
};

export const uploadBrowserBackupPart = async (id: string, index: number, bytes: Uint8Array<ArrayBuffer>): Promise<void> => {
  const send = () => API.put(`/file-backups/${id}/parts/${index}`, new Blob([bytes]), { headers: { "Content-Type": "application/octet-stream" }, timeout: 300000 });
  // A dropped connection is tried again; a refusal from the server (storage full, signed out) is not.
  for (let attempt = 1; ; attempt++) {
    try {
      await send();
      return;
    } catch (err) {
      const status = isAxiosError(err) ? err.response?.status ?? 0 : 0;
      if (attempt === 3 || (status >= 400 && status < 500)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 5000 * attempt));
    }
  }
};

export const reportBrowserBackup = async (id: string, body: { status: "completed"; parts: number; fileCount: number; skippedCount: number } | { status: "failed"; error: string }): Promise<void> => {
  await API.post(`/file-backups/${id}/status`, body);
};

export const deleteFileBackup = async (id: string): Promise<void> => {
  await API.delete(`/file-backups/${id}`);
};

export const downloadFileBackup = async (backup: FileBackup): Promise<void> => {
  const response = await API.get(`/file-backups/${backup.id}/download`, { responseType: "blob" });
  const day = (backup.completedAt || backup.createdAt).slice(0, 10);
  const url = window.URL.createObjectURL(new Blob([response.data], { type: "application/zip" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `backup-${backup.trigger === "browser" ? backup.folders[0] : backup.hostname || "device"}-${day}.zip`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.URL.revokeObjectURL(url);
};
