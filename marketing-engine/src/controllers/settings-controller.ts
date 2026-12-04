import { Request, Response } from "express";
import { queryAll, execute } from "../db/database.js";
import { CONFIG } from "../config/env.js";

export class SettingsController {
  /** Get all platform settings */
  static async getSettings(req: Request, res: Response) {
    try {
      const rows = await queryAll<{ key: string; value: string }>("SELECT key, value FROM settings");
      const settingsMap: Record<string, string> = {};
      for (const r of rows) {
        settingsMap[r.key] = r.value;
      }

      // Add environment statuses without leaking full secret tokens
      res.json({
        success: true,
        data: {
          ...settingsMap,
          has_facebook_token: !!(CONFIG.FACEBOOK_PAGE_ACCESS_TOKEN || settingsMap.facebook_page_access_token),
          has_gemini_key: !!CONFIG.GEMINI_API_KEY,
          has_openai_key: !!CONFIG.OPENAI_API_KEY,
          facebook_page_id: CONFIG.FACEBOOK_PAGE_ID || settingsMap.facebook_page_id,
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /** Update settings */
  static async updateSettings(req: Request, res: Response) {
    try {
      const updates = req.body;
      for (const [key, value] of Object.entries(updates)) {
        if (typeof value === "string") {
          await execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", [key, value]);
        }
      }
      res.json({ success: true, message: "Settings saved successfully" });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
}
