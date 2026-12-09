import { getInstallerFile, type GenerateInstallerPayload } from "../services/user/rmm.service";

// Picking and starting the right installer download for this computer.
// Shared by the first-device prompt and the new-customer setup page.

export type Platform = "windows" | "darwin" | "linux";

export const detectInstaller = (): GenerateInstallerPayload => {
  // navigator.platform remains useful for Safari and managed browsers whose
  // user-agent string may be reduced or overridden. Prefer an explicit Mac
  // signal before considering Linux.
  const browser = navigator as Navigator & { userAgentData?: { platform?: string; architecture?: string } };
  const fingerprint = `${browser.userAgentData?.platform || ""} ${navigator.platform || ""} ${navigator.userAgent || ""}`.toLowerCase();
  const mac = /mac|darwin/.test(fingerprint);
  const linux = !mac && /linux|x11/.test(fingerprint);
  const arm = /arm|aarch64/.test(fingerprint);
  return { plat: mac ? "darwin" : linux ? "linux" : "windows", arch: mac || linux ? (arm ? "arm64" : "amd64") : "amd64", agentType: "workstation", rdp: true, ping: false };
};

export const platformName: Record<Platform, string> = { windows: "Windows", darwin: "macOS", linux: "Linux" };
export const bitdefenderPlatform: Record<Platform, "windows" | "mac" | "linux"> = { windows: "windows", darwin: "mac", linux: "linux" };

// The agent for this computer as one downloaded file: a program to open on
// Windows, a script to run in Terminal on macOS and Linux.
export const prepareAgentDownload = (payload: GenerateInstallerPayload): Promise<{ url: string; fileName?: string }> => getInstallerFile(payload);

// What to paste into Terminal after the download on macOS and Linux.
export const UNIX_INSTALL_COMMAND = "sudo bash ~/Downloads/NVT-Essentials-Agent-Setup.sh";

export const download = (url: string, fileName?: string) => {
  const anchor = document.createElement("a");
  anchor.href = url;
  if (fileName) anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
};
