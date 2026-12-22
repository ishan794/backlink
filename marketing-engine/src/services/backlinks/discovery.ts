import { readFile } from "node:fs/promises";
import { queryOne } from "../../db/database.js";
import { BacklinkRegistry, parseCsv } from "./registry.js";
import { domainOf } from "./common.js";

// A feed can nominate a domain, never change an existing site's permissions.
export async function discover(file: string, actor: string) {
  const [header, ...rows] = parseCsv(await readFile(file, "utf8"));
  const columns = ["Website", "Submission / contact link", "Priority", "Free or Paid",
    "Backlink allowed?", "Accepts LK businesses", "Relevance to TenderHub", "How checked"];
  const indices = columns.map(name => header?.indexOf(name) ?? -1);
  if (indices.includes(-1)) throw new Error("Invalid opportunity feed");
  let created = 0;
  for (const row of rows) {
    const [name, raw, priority, cost, links, accepts_lk, relevance, checked] =
      indices.map(i => row[i]?.trim() || "");
    const url = raw.match(/^https:\/\/[^\s)]+/)?.[0];
    if (!name || !url || !URL.canParse(url) || /dead/i.test(checked)) continue;
    if (await queryOne("SELECT id FROM backlink_sites WHERE domain=?", [domainOf(url)])) continue;
    await BacklinkRegistry.create({ name, url, priority, cost, accepts_lk, relevance,
      backlink_availability: /^yes\b/i.test(links) ? "yes" : "unknown",
      enabled: false, requires_approval: true }, actor);
    created++;
  }
  return { created };
}
