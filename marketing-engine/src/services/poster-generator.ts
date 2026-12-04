import fs from "fs";
import path from "path";
import sharp from "sharp";
import { CONFIG } from "../config/env.js";
import { queryOne, execute } from "../db/database.js";
import { TenderAdapter } from "./tender-adapter.js";
import {
  renderDocumentHeader,
  renderTenderEmeraldPoster,
  POSTER_TEMPLATE_ID,
  POSTER_SIZE,
} from "./poster-compositor.js";

export interface PosterGenerateOptions {
  tenderId: number;
  templateId?: string;
  format?: "square" | "portrait";
  blurLevel?: number;
  focalZoom?: number;
}

export class PosterGenerator {
  static async generatePoster(options: PosterGenerateOptions): Promise<{
    posterId: number; filePath: string; fileUrl: string;
  }> {
    const startTime = Date.now();
    const tender = await queryOne<any>("SELECT * FROM tenders WHERE id = ?", [options.tenderId]);
    if (!tender) throw new Error(`Tender #${options.tenderId} not found.`);

    let rendered: Buffer;
    if (options.templateId === "tenderhub-coastal-v1") {
      let sourceImagePath = tender.local_image_path;
      let validImage = false;
      if (sourceImagePath && fs.existsSync(sourceImagePath)) {
        try {
          const metadata = await sharp(sourceImagePath).metadata();
          validImage = !!(metadata.width && metadata.height);
        } catch { /* Preserve original files */ }
      }
      if (!validImage && tender.raw_image_url) {
        sourceImagePath = await TenderAdapter.downloadAndStoreRawImage(tender.raw_image_url, String(tender.source_id));
        if (sourceImagePath) {
          validImage = true;
          await execute("UPDATE tenders SET local_image_path = ?, has_image = 1 WHERE id = ?", [sourceImagePath, tender.id]);
        }
      }
      if (!validImage || !sourceImagePath) {
        throw new Error(`Tender #${tender.id}: authentic document image unavailable. No poster was generated.`);
      }
      rendered = await renderDocumentHeader(sourceImagePath);
    } else {
      // Default & Standard: Premium emerald marketing poster generated with authentic tender details
      rendered = await renderTenderEmeraldPoster(tender);
    }

    fs.mkdirSync(CONFIG.POSTERS_DIR, { recursive: true });
    const filename = `poster_${tender.id}_${Date.now()}.jpg`;
    const filePath = path.join(CONFIG.POSTERS_DIR, filename);
    await sharp(rendered).jpeg({ quality: 94, mozjpeg: true }).toFile(filePath);
    const fileUrl = `/storage/posters/${filename}`;
    const result = await execute(
      `INSERT INTO generated_posters (tender_id, template_id, format, width, height, file_path, file_url, blur_level, render_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tender.id, POSTER_TEMPLATE_ID, "square", POSTER_SIZE, POSTER_SIZE, filePath, fileUrl, 0, Date.now() - startTime],
    );
    return { posterId: result.lastInsertRowid, filePath, fileUrl };
  }
}
