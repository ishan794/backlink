import { PLATFORMS, SocialAccounts, type Platform } from "./accounts.js";

export type ConnectionHealthState = "ok" | "degraded" | "failed";

export interface ConnectionHealth {
  ok: boolean;
  state: ConnectionHealthState;
  error?: string;
  paused_by_provider?: boolean;
}

export interface SocialHealthReport {
  checked_at: string;
  connections: Partial<Record<Platform, ConnectionHealth>>;
  failed: boolean;
  degraded: boolean;
}

/**
 * Connection health for the 15-minute cron (social-health-runner.js). It runs
 * inside the engine process, which is the only writer of the database file:
 * verification refreshes tokens and records errors through the same in-memory
 * store the publishing worker uses.
 */
export class SocialHealth {
  static async check(): Promise<SocialHealthReport> {
    const status = await SocialAccounts.status() as Record<Platform, {
      connected: boolean;
      status: string;
      oauth_status?: string;
    }>;
    const connections: SocialHealthReport["connections"] = {};
    for (const platform of PLATFORMS) {
      const account = status[platform];
      if (!account?.connected) {
        // An account that has already been connected but is now rejected must
        // remain visible to the incident system. Never alert for a provider that
        // has simply not been configured/connected yet.
        if (account?.status === "error" || account?.oauth_status === "error") {
          connections[platform] = { ok: false, state: "failed", error: "Connected credential requires renewal and no working continuity credential is available." };
        }
        continue;
      }
      const result = await SocialAccounts.verify(platform);
      if (!result.ok) {
        connections[platform] = { ok: false, state: "failed", error: result.error };
        continue;
      }
      // A valid credential does not mean posts go out: while the provider has
      // paused publishing (Meta's Instagram activity restriction) the queue is
      // held until staff resume it, so the connection is reported as degraded.
      const pause = await SocialAccounts.providerPause(platform);
      connections[platform] = pause
        ? { ok: false, state: "degraded", paused_by_provider: true, error: `Publishing paused by provider: ${pause.reason}` }
        : { ok: true, state: "ok" };
    }
    const states = Object.values(connections).map(c => c!.state);
    return {
      checked_at: new Date().toISOString(),
      connections,
      failed: states.includes("failed"),
      degraded: states.includes("degraded"),
    };
  }
}
