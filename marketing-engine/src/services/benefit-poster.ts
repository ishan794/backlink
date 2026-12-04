import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

export const BENEFIT_TEMPLATES = ['intro', 'benefits', 'notifications', 'education', 'service'] as const;
export type BenefitTemplate = typeof BENEFIT_TEMPLATES[number] | `custom-${number}`;
const BACKGROUND_FILES: Partial<Record<BenefitTemplate, string>> = {
  intro: '01_intro_background.png',
  benefits: '02_benefits_background.png',
  notifications: '03_notifications_background.png',
  education: '04_how_it_works_background.png',
};

const escapeXml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]!);
function wrap(value: string, max = 30): string[] {
  const lines: string[] = [];
  let current = '';
  for (const word of value.trim().split(/\s+/)) {
    if (word.length > max) throw new Error('A claim word is too long for the poster template.');
    if (current && `${current} ${word}`.length > max) { lines.push(current); current = word; }
    else current = current ? `${current} ${word}` : word;
  }
  if (current) lines.push(current);
  return lines;
}
export function validateBenefitClaimText(value: string): boolean {
  try { return wrap(value, 30).length <= 5; } catch { return false; }
}
const textLines = (lines: string[], x: number, y: number, size: number, color: string, gap = size * 1.26) =>
  lines.map((line, i) => `<text x="${x}" y="${y + i * gap}" fill="${color}" font-size="${size}" font-weight="700">${escapeXml(line)}</text>`).join('');

/** Layout is deterministic; model output cannot alter placement, colours or fonts. */
export async function renderBenefitPoster(input: { claim: string; headline: string; template: BenefitTemplate; customBackground?: string; ctaLabel?: string }): Promise<Buffer> {
  const lines = wrap(input.claim, 30);
  if (lines.length > 5) throw new Error('Claim is too long for a legible poster.');
  const head = wrap(input.headline, 23);
  if (head.length > 2) throw new Error('Headline is too long for the poster.');
  const dark = input.template === 'intro' || input.template === 'notifications';
  const bg = dark ? '#073b76' : '#f4f8ff';
  const ink = dark ? '#ffffff' : '#092b58';
  const accent = '#ffcf00';
  const backgroundFile = BACKGROUND_FILES[input.template];
  const common = `<text x="72" y="218" fill="${dark ? '#bcdcff' : '#1555a1'}" font-size="23" font-weight="700" letter-spacing="4">TENDERHUB CAMPAIGN</text>`;
  let art = '';
  if (backgroundFile || input.customBackground) {
    const claimSize = 32;
    art = `${textLines(head, 72, 310, 48, ink, 61)}
      <rect x="70" y="420" width="510" height="354" rx="26" fill="${dark ? '#05254d' : '#ffffff'}" opacity=".89"/>
      <rect x="70" y="420" width="10" height="354" rx="5" fill="${accent}"/>
      ${textLines(lines, 104, 488, claimSize, ink, 53)}`;
  } else {
    art = `<rect x="0" y="0" width="1080" height="350" fill="#e8f2ff"/>
      <circle cx="950" cy="840" r="325" fill="#d0e6ff"/>
      <circle cx="950" cy="840" r="205" fill="#1377d7"/>
      <circle cx="950" cy="840" r="110" fill="#ffcf00"/>
      ${textLines(head, 72, 340, 60, '#092b58', 74)}
      <rect x="70" y="510" width="780" height="455" rx="30" fill="#ffffff" stroke="#d1e4f7" stroke-width="3"/>
      ${textLines(lines, 115, 610, 42, '#092b58', 61)}`;
  }
  const footer = `<rect x="0" y="1132" width="1080" height="218" fill="${dark ? '#05254d' : '#092b58'}"/>
    <rect x="72" y="1180" width="460" height="84" rx="42" fill="${accent}"/>
    <text x="113" y="1234" fill="#092b58" font-size="30" font-weight="800">${escapeXml(input.ctaLabel || 'Explore TenderHub')}</text>
    <text x="72" y="1313" fill="#ffffff" font-size="27">tenderhub.lk</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350" viewBox="0 0 1080 1350"><style>text{font-family:Arial,sans-serif}</style>${backgroundFile || input.customBackground ? '' : `<rect width="1080" height="1350" fill="${bg}"/>`}${art}${common}${footer}</svg>`;
  const logoPath = path.resolve(process.cwd(), `public/templates/tenderhub-logo-${dark ? 'white' : 'blue'}.png`);
  if (!fs.existsSync(logoPath)) throw new Error('TenderHub logo asset is missing.');
  const logo = await sharp(logoPath).resize({ width: 295 }).png().toBuffer();
  if (backgroundFile || input.customBackground) {
    const backgroundPath = input.customBackground || path.resolve(process.cwd(), 'public/templates/campaign', backgroundFile!);
    if (!fs.existsSync(backgroundPath)) throw new Error('TenderHub campaign background is missing.');
    return sharp(backgroundPath).composite([{ input: Buffer.from(svg), left: 0, top: 0 }, { input: logo, left: 72, top: 54 }]).jpeg({ quality: 94 }).toBuffer();
  }
  return sharp(Buffer.from(svg)).composite([{ input: logo, left: 72, top: 54 }]).jpeg({ quality: 94 }).toBuffer();
}
