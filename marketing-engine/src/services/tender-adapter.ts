import fs from "fs";
import path from "path";
import axios from "axios";
import crypto from "crypto";
import sharp from "sharp";
import { CONFIG } from "../config/env.js";
import { queryOne, queryAll, execute } from "../db/database.js";

export interface TenderIngestInput {
  source_id: string | number;
  reference: string;
  slug: string;
  title: string;
  buyer?: string | null;
  category?: string | null;
  sector?: string | null;
  district?: string | null;
  province?: string | null;
  closing_at?: string | null;
  estimated_value?: number | null;
  document_fee?: number | null;
  bid_security?: number | null;
  raw_image_url?: string | null;
  has_notice_image?: boolean;
  tender_url?: string | null;
}

export class TenderAdapter {
  /** Authoritative collection date, never the marketing cache import date. */
  static async fetchCollectedTenders(date: string): Promise<any[]> {
    const notices: any[] = [];
    for (let page = 1; ; page++) {
      const res = await axios.get(`${CONFIG.TENDERHUB_API_URL}/internal/social/today-tenders`, {
        params: { date, page }, headers: { 'x-marketing-key': CONFIG.MARKETING_API_KEY }, timeout: 15000,
      });
      if (!Array.isArray(res.data?.data) || !Number.isInteger(res.data?.meta?.pages)) {
        throw new Error('Invalid daily tender discovery response.');
      }
      notices.push(...res.data.data);
      if (page >= res.data.meta.pages) break;
      if (page >= 1000) throw new Error('Daily tender discovery exceeded its pagination safety limit.');
    }
    return notices;
  }

  /** Download and save raw image asset to pristine storage */
  static async downloadAndStoreRawImage(imageUrl: string, sourceId: string): Promise<string | null> {
    try {
      if (!fs.existsSync(CONFIG.RAW_IMAGES_DIR)) {
        fs.mkdirSync(CONFIG.RAW_IMAGES_DIR, { recursive: true });
      }

      // Resolve relative URLs to TenderHub base
      let fullUrl = imageUrl;
      if (imageUrl.startsWith("/")) {
        fullUrl = `${CONFIG.TENDERHUB_BASE_URL}${imageUrl}`;
      }

      console.log(`[TenderAdapter] Downloading original image from: ${fullUrl}`);
      const response = await axios.get(fullUrl, {
        responseType: "arraybuffer",
        timeout: 15000,
        headers: {
          "User-Agent": "TenderHubMarketingEngine/1.0",
        },
      });

      const buf = Buffer.from(response.data);
      if (buf.length < 100 || buf[0] === 0x7B || buf[0] === 0x3C) {
        console.warn(`[TenderAdapter] Downloaded file for #${sourceId} is not an image. Skipping save.`);
        return null;
      }

      const contentType = String(response.headers["content-type"] || "image/jpeg");
      // Decode before saving: corrupt images must never become marketing posters.
      const metadata = await sharp(buf).metadata();
      if (!metadata.width || !metadata.height) return null;
      const ext = contentType.includes("png") ? ".png" : contentType.includes("webp") ? ".webp" : ".jpg";
      const fileName = `raw_${sourceId}_${Date.now()}${ext}`;
      const filePath = path.join(CONFIG.RAW_IMAGES_DIR, fileName);

      fs.writeFileSync(filePath, buf);
      console.log(`[TenderAdapter] Saved pristine image to: ${filePath}`);
      return filePath;
    } catch (err: any) {
      console.error(`[TenderAdapter] Failed to download image for tender ${sourceId}:`, err.message);
      return null;
    }
  }

  /** Ingest single tender and return DB record */
  static async ingestTender(input: TenderIngestInput): Promise<{ id: number; isNew: boolean }> {
    const sourceIdStr = String(input.source_id);
    
    // Check if already ingested
    const existing = await queryOne<{ id: number; local_image_path: string }>(
      "SELECT id, local_image_path FROM tenders WHERE source_id = ?",
      [sourceIdStr]
    );

    let localImagePath: string | null = existing?.local_image_path || null;
    let hasImage = !!localImagePath;

    // Resolve Image URL
    let imageUrl = input.raw_image_url;
    if (!imageUrl && input.has_notice_image !== false) {
      imageUrl = `${CONFIG.TENDERHUB_BASE_URL}/api/files/notice-image/${sourceIdStr}`;
    }

    // Image will be downloaded on-demand when poster is generated
    const canonicalUrl = input.tender_url || `${CONFIG.TENDERHUB_BASE_URL}/tenders/${input.slug || input.reference}`;

    if (existing) {
      // Update existing record
      await execute(
        `UPDATE tenders SET 
          title = ?, buyer = ?, category = ?, sector = ?, district = ?, province = ?,
          closing_at = ?, estimated_value = ?, raw_image_url = ?, local_image_path = COALESCE(?, local_image_path),
          has_image = ?, tender_url = ?
         WHERE id = ?`,
        [
          input.title,
          input.buyer || null,
          input.category || null,
          input.sector || "government",
          input.district || null,
          input.province || null,
          input.closing_at || null,
          input.estimated_value || null,
          imageUrl || null,
          localImagePath,
          hasImage ? 1 : 0,
          canonicalUrl,
          existing.id,
        ]
      );

      return { id: existing.id, isNew: false };
    }

    // Insert new record
    const result = await execute(
      `INSERT INTO tenders (
        source_id, reference, slug, title, buyer, category, sector, district, province,
        closing_at, estimated_value, document_fee, bid_security, raw_image_url,
        local_image_path, has_image, tender_url
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sourceIdStr,
        input.reference || `REF-${sourceIdStr}`,
        input.slug || `notice-${sourceIdStr}`,
        input.title,
        input.buyer || null,
        input.category || null,
        input.sector || "government",
        input.district || null,
        input.province || null,
        input.closing_at || null,
        input.estimated_value || null,
        input.document_fee || null,
        input.bid_security || null,
        imageUrl || null,
        localImagePath,
        hasImage ? 1 : 0,
        canonicalUrl,
      ]
    );

    return { id: result.lastInsertRowid, isNew: true };
  }

  /** Map one public notice-API record to the local tender cache shape. */
  static fromNotice(n: any): TenderIngestInput {
    const imageUrl = n.notice_image_url || n.preview_image_url || n.image_url || (n.has_notice_image
      ? `${CONFIG.TENDERHUB_BASE_URL}/api/files/notice-image/${n.id}`
      : null);
    return {
      source_id: String(n.id),
      reference: n.reference || `REF-${n.id}`,
      slug: n.slug || `tender-${n.id}`,
      title: n.title,
      buyer: n.buyer || n.raw_organization || n.authority_name || n.org_name || null,
      category: n.category || n.raw_category || null,
      sector: n.sector || "government",
      district: n.district || n.raw_location || null,
      province: n.province || null,
      closing_at: n.closing_at || null,
      estimated_value: n.estimated_value || null,
      document_fee: n.document_fee || null,
      bid_security: n.bid_security || null,
      raw_image_url: imageUrl ? new URL(imageUrl, CONFIG.TENDERHUB_BASE_URL).toString() : null,
      has_notice_image: n.has_notice_image,
      tender_url: `${CONFIG.TENDERHUB_BASE_URL}/tenders/${n.slug || n.id}`,
    };
  }

  /**
   * Read one notice from the public TenderHub API. Returns null when TenderHub
   * says it is not public (404/301/410): such a tender must never be promoted.
   * Network and server errors throw, so callers can retry instead of guessing.
   */
  static async fetchPublicNotice(sourceId: string | number): Promise<any | null> {
    const id = String(sourceId);
    if (!/^\d{1,12}$/.test(id)) throw new Error("Invalid TenderHub notice id.");
    try {
      const res = await axios.get(`${CONFIG.TENDERHUB_API_URL}/notices/${id}`, { timeout: 15000, maxRedirects: 0 });
      const notice = res.data?.data;
      if (!notice || String(notice.id) !== id || notice.kind !== "tender") return null;
      return notice;
    } catch (err: any) {
      if ([301, 404, 410].includes(err?.response?.status)) return null;
      throw new Error(`TenderHub notice #${id} could not be read: ${err?.response?.status ? `HTTP ${err.response.status}` : err?.message}`);
    }
  }

  /** Cache the current public record of a notice; null when it is not public. */
  static async refreshFromTenderHub(sourceId: string | number): Promise<{ id: number; notice: any } | null> {
    const notice = await this.fetchPublicNotice(sourceId);
    if (!notice) return null;
    const { id } = await this.ingestTender(this.fromNotice(notice));
    return { id, notice };
  }

  /** Sync active notices from TenderHub API */
  static async syncFromTenderHub(limit = 20): Promise<{ fetched: number; imported: number }> {
    console.log(`[TenderAdapter] Syncing up to ${limit} notices from ${CONFIG.TENDERHUB_BASE_URL}...`);
    try {
      const notices: any[] = [];
      let page = 1;
      do {
        const res = await axios.get(`${CONFIG.TENDERHUB_API_URL}/notices`, {
          params: { limit: 1000, page, kind: 'tender', status: 'live', sort: 'newest' },
          timeout: 15000,
        });
        if (!Array.isArray(res.data?.data)) throw new Error('Invalid notice-list response.');
        notices.push(...res.data.data);
        if (page >= Number(res.data.meta?.pages || 1)) break;
        page++;
        if (page > 100) throw new Error('Notice sync exceeded its pagination safety limit.');
      } while (true);
      let imported = 0;

      for (const n of notices) {
        if (!n || !n.id) continue;
        const { isNew } = await this.ingestTender(this.fromNotice(n));
        if (isNew) imported++;
      }

      console.log(`[TenderAdapter] Sync completed. Fetched: ${notices.length}, New Imported: ${imported}`);
      return { fetched: notices.length, imported };
    } catch (err: any) {
      throw new Error(`TenderHub notice sync failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
