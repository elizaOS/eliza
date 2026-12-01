// spec/os/launcherUpdate/index.md, "Story: Check for updates"; spec/os/launcherUpdate/index.md, "Story: Install an update"; spec/os/launcherUpdate/page.md, "Story: Open the launcher while an update is pending"

export type LauncherAutomaticUpdates = "starting" | "permission-required" | "supported" | "unsupported";

export type LauncherInstallStatus =
  | "offer-unavailable"
  | "offer-withdrawn"
  | "offer-response-changed"
  | "starting"
  | "permission-required"
  | "unsupported";

export interface LauncherUpdateListening {
  remove(): Promise<void>;
}

export interface LauncherUpdatePlugin {
  snapshot(): Promise<{ appVersionCode?: number; appSigner?: string; appAutomaticUpdates?: LauncherAutomaticUpdates }>;
  checkForUpdate(): Promise<{ manifest?: string; manifestSha256?: string }>;
  installUpdate(options: {
    apkUrl: string;
    sha256: string;
    sizeBytes: number;
    versionCode: number;
    automatic?: boolean;
    manifestSha256?: string;
  }): Promise<{ status?: LauncherInstallStatus }>;
  updateState(): Promise<{
    pending?: boolean;
    phase?: "preparing" | "paused";
    activationId?: string;
    bridgeId?: string;
    canContinue?: boolean;
    automatic?: boolean;
    outcome?: string;
    resume?: boolean;
    idle?: boolean;
  }>;
  activateUpdate(options: { activationId: string; bridgeId: string; ready: boolean; resumeEligible?: boolean }): Promise<void>;
  continueUpdate(options: { activationId: string; bridgeId: string }): Promise<void>;
  openUpdatePermissionSettings(): Promise<{ status: "opened" | "unsupported" }>;
  addListener(event: string, heard: () => void): Promise<LauncherUpdateListening>;
}
