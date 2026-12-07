import zlib from "node:zlib";
import { queryAll } from "../../db/database.js";

/**
 * Real published listing links (live mode only) as rows and as an Excel file.
 * Only links that exist in the engine are exported: a publication without a
 * public listing URL is exported only with scope "all", and its link column stays empty.
 */
export type PublishedRow = {
  publication_id: number; site_name: string; domain: string; listing_url: string | null; verified: string;
  status: string; last_checked: string | null; submitted: string | null; post_title: string | null;
};

export async function publishedRows(scope: "live" | "all" = "live"): Promise<PublishedRow[]> {
  const rows = await queryAll<any>(`SELECT p.id AS publication_id, s.name AS site_name, s.domain, p.status,
      COALESCE(NULLIF(p.live_url, ''), l.page_url) AS listing_url, l.status AS link_status, l.last_checked_at,
      COALESCE(p.published_at, p.created_at) AS submitted, c.title AS post_title
    FROM backlink_publications p JOIN backlink_sites s ON s.id = p.site_id
    LEFT JOIN backlink_content c ON c.id = p.content_id
    LEFT JOIN backlink_links l ON l.id = (SELECT id FROM backlink_links WHERE publication_id = p.id ORDER BY id DESC LIMIT 1)
    WHERE p.mode = 'live' ORDER BY p.id DESC`);
  return rows
    .map((r) => ({
      publication_id: r.publication_id, site_name: r.site_name, domain: r.domain, listing_url: r.listing_url || null,
      verified: r.link_status === "LIVE" ? "Yes - TenderHub link found on the public page" : r.link_status ? `No (${r.link_status})` : "Not checked",
      status: r.status, last_checked: r.last_checked_at || null, submitted: r.submitted || null, post_title: r.post_title || null,
    }))
    .filter((r) => scope === "all" || r.listing_url);
}

// ---- minimal .xlsx writer (one sheet, inline strings, HYPERLINK formulas) ----
const esc = (v: string) => v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const col = (i: number) => { let s = ""; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };

function cell(ref: string, value: unknown, style = 0) {
  if (value === null || value === undefined || value === "") return `<c r="${ref}"${style ? ` s="${style}"` : ""}/>`;
  if (typeof value === "number") return `<c r="${ref}"${style ? ` s="${style}"` : ""}><v>${value}</v></c>`;
  const text = String(value);
  if (/^https?:\/\/\S+$/.test(text) && text.length < 250) {
    const f = `HYPERLINK("${text.replace(/"/g, '""')}","${text.replace(/"/g, '""')}")`;
    return `<c r="${ref}" s="2" t="str"><f>${esc(f)}</f><v>${esc(text)}</v></c>`;
  }
  return `<c r="${ref}"${style ? ` s="${style}"` : ""} t="inlineStr"><is><t xml:space="preserve">${esc(text.slice(0, 32000))}</t></is></c>`;
}

export function toXlsx(sheetName: string, header: string[], rows: unknown[][], widths: number[]): Buffer {
  const xmlRows = [header, ...rows].map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => cell(`${col(ci)}${ri + 1}`, v, ri === 0 ? 1 : 0)).join("")}</row>`).join("");
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols><sheetData>${xmlRows}</sheetData><autoFilter ref="A1:${col(header.length - 1)}${rows.length + 1}"/></worksheet>`;
  const files: Array<[string, string]> = [
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(sheetName.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${esc(sheetName.slice(0, 31))}'!$A$1:$${col(header.length - 1)}$${rows.length + 1}</definedName></definedNames></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ["xl/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><u/><sz val="11"/><color rgb="FF0563C1"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF2F6BFF"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`],
    ["xl/worksheets/sheet1.xml", sheet],
  ];
  return zip(files.map(([name, text]) => [name, Buffer.from(text, "utf8")]));
}

function zip(entries: Array<[string, Buffer]>): Buffer {
  const locals: Buffer[] = []; const centrals: Buffer[] = []; let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const packed = zlib.deflateRawSync(data);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 12); central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, packed); centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

export async function publishedXlsx(scope: "live" | "all") {
  const rows = await publishedRows(scope);
  const header = ["No", "Site name", "Website", "Published poster / listing link", "TenderHub link verified", "Publication status", "Last checked (UTC)", "Submitted (UTC)", "Post title", "Publication #"];
  const body = rows.map((r, i) => [i + 1, r.site_name, `https://${r.domain}`, r.listing_url, r.verified, r.status, r.last_checked, r.submitted, r.post_title, r.publication_id]);
  return { rows: rows.length, file: toXlsx(scope === "live" ? "Published links" : "All submissions", header, body, [5, 26, 26, 52, 34, 26, 20, 20, 48, 13]) };
}
