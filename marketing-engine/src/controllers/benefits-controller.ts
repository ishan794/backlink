import type { Request, Response } from 'express';
import { BenefitsCampaigns, BenefitsError } from '../services/benefits-campaigns.js';
import type { BenefitTemplate } from '../services/benefit-poster.js';
import { CONFIG } from '../config/env.js';
import { BenefitPublisher } from '../services/benefit-publisher.js';

const who = (req: Request) => String(req.header('x-marketing-actor') || 'unknown');
const numberId = (req: Request) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) throw new BenefitsError('Invalid ID.', 400);
  return id;
};
const handle = (res: Response, error: unknown) => {
  if (error instanceof BenefitsError) return res.status(error.status).json({ success: false, error: error.message });
  console.error('[Benefits] Request failed:', error instanceof Error ? error.message : error);
  return res.status(500).json({ success: false, error: 'Benefits campaign request failed.' });
};
const run = async (res: Response, task: () => Promise<unknown>) => {
  try { res.json({ success: true, data: await task() }); }
  catch (error) { handle(res, error); }
};

export class BenefitsController {
  static config(_req: Request, res: Response) { res.json({ success: true, data: { gemini_configured: Boolean(CONFIG.GEMINI_API_KEY), weekly_draft_days: ['Tuesday', 'Friday'], timezone: 'Asia/Colombo', publishing_enabled: true } }); }
  static claims(_req: Request, res: Response) { return run(res, () => BenefitsCampaigns.claims()); }
  static createClaim(req: Request, res: Response) { return run(res, () => BenefitsCampaigns.createClaim(req.body, who(req))); }
  static verifyClaim(req: Request, res: Response) { return run(res, () => BenefitsCampaigns.verifyClaim(numberId(req), who(req), String(req.header('x-marketing-role') || ''))); }
  static campaigns(_req: Request, res: Response) { return run(res, () => BenefitsCampaigns.campaigns()); }
  static generate(_req: Request, res: Response) { return run(res, async () => ({ draftId: await BenefitsCampaigns.planWeeklyDraft(new Date(), true) })); }
  static publications(_req: Request, res: Response) { return run(res, () => BenefitsCampaigns.publications()); }
  static templates(_req: Request, res: Response) { return run(res, () => BenefitsCampaigns.templates()); }
  static addTemplate(req: Request, res: Response) { return run(res, () => BenefitsCampaigns.addTemplate(req.body, who(req))); }
  static create(req: Request, res: Response) { return run(res, () => BenefitsCampaigns.create(req.body, who(req))); }
  static approve(req: Request, res: Response) { return run(res, () => BenefitsCampaigns.approve(numberId(req), who(req))); }
  static queueApproved(req: Request, res: Response) { return run(res, () => BenefitsCampaigns.queueApproved(numberId(req), req.body, who(req))); }
  static regenerate(req: Request, res: Response) { return run(res, () => BenefitsCampaigns.regenerate(numberId(req), req.body?.template_id as BenefitTemplate, req.body?.use_gemini === true, who(req))); }
  static reject(req: Request, res: Response) { return run(res, () => BenefitsCampaigns.reject(numberId(req), who(req))); }
  static worker(_req: Request, res: Response) { return run(res, async () => ({ ...(await BenefitsCampaigns.runDraftTick()), publications: await BenefitPublisher.runDue() })); }
  static publishWorker(_req: Request, res: Response) { return run(res, () => BenefitPublisher.runDue()); }
}
