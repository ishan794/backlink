import { existsSync } from "node:fs";
import { CONFIG } from "../../config/env.js";
import { domainOf } from "./common.js";
import { publisherFor } from "./publishers.js";

export function exclusion(site: any): string | null {
  if (!site.enabled || site.requires_approval !== 0 || !site.automation_confirmed_at ||
      !site.automation_confirmed_by) return "permission";
  if (site.backlink_availability !== "yes" || !/^free\b/i.test(site.cost) ||
      !/^yes\b/i.test(site.accepts_lk) || !/^[AB]$/.test(site.priority) ||
      !/^(high|very high|medium)\b/i.test(site.relevance)) return "quality";
  if (site.challenge_status !== "none" || site.account_status !== "active") return "verification";
  try {
    if (!site.url.startsWith("https://") || domainOf(site.url) !== site.domain ||
        !publisherFor(site)) return "adapter";
    if (site.automation_policy === "browser_permitted") {
      const form = JSON.parse(site.publish_config_json);
      if (!form.url.startsWith("https://") || domainOf(form.url) !== site.domain) return "adapter";
    } else if (site.publishing_capability === "api:devto" && site.domain !== "dev.to") return "adapter";
    else if (site.publishing_capability === "api:hashnode" &&
      site.domain !== "hashnode.com" && !site.domain.endsWith(".hashnode.dev")) return "adapter";
  } catch { return "adapter"; }
  return null;
}

export const schedulerActor = "BACKLINK_SCHEDULER";
export const stopFile = () => CONFIG.DB_PATH + ".stop";
export const stopped = () => existsSync(stopFile());
export const enabled = () => process.env.BACKLINK_SCHEDULER === "1";
