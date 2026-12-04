import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { generateEmeraldPosterSvg, posterPaletteForCategory, renderDocumentHeader, renderTenderEmeraldPoster, POSTER_SIZE, POSTER_TEMPLATE_PATH, DOCUMENT_FRAME, POSTER_TEMPLATE_ID, POSTER_WHATSAPP, POSTER_WEBSITE } from "../dist/services/poster-compositor.js";

const pixels = async input => sharp(input).removeAlpha().raw().toBuffer({ resolveWithObject: true });
const pixel = (raw, x, y) => [...raw.data.subarray((y * raw.info.width + x) * 3, (y * raw.info.width + x) * 3 + 3)];

test("emerald artwork contains visible tender text in every detail region", async () => {
  const tender = {
    title: "Procurement of Computers, Sewing Machines & School Bags",
    buyer: "High Commission of Pakistan", reference: "G040797", category: "ICT",
    district: "Colombo", province: "Western", published_at: "2026-10-04 00:00:00",
    closing_at: "2026-10-20 00:00:00",
  };
  const result = await pixels(await renderTenderEmeraldPoster(tender));
  assert.equal(POSTER_TEMPLATE_ID, "tenderhub-category-colour-v4");
  assert.equal(POSTER_WHATSAPP, "+94 77 712 0156");
  assert.equal(POSTER_WEBSITE, "tenderhub.lk");
  for (const [name, left, top, width, height, gold] of [
    ["title", 60, 120, 960, 150, false], ["buyer", 60, 280, 960, 55, true],
    ["reference", 410, 345, 260, 30, true], ["category", 165, 532, 330, 45, false],
    ["location", 661, 532, 330, 45, false], ["published", 165, 682, 330, 48, false],
    ["source", 661, 682, 330, 48, false],
  ]) {
    let visible = 0;
    for (let y = top; y < top + height; y++) for (let x = left; x < left + width; x++) {
      const [r,g,b] = pixel(result,x,y);
      if (gold ? r > 200 && g > 120 && b < 120 : r > 200 && g > 200 && b > 200) visible++;
    }
    assert.ok(visible > 50, `${name} text must be visible in the generated image`);
  }
  for (const [name, left] of [["WhatsApp footer", 60], ["website footer", 560]]) {
    let visible = 0;
    for (let y = 945; y < 988; y++) for (let x = left; x < left + 460; x++) {
      const [r,g,b] = pixel(result,x,y);
      if (r > 220 && g > 220 && b > 220) visible++;
    }
    assert.ok(visible > 50, `${name} text must be visible`);
  }
  const changed = await pixels(await renderTenderEmeraldPoster({ ...tender, title: "Supply of Uniform Shoes" }));
  assert.notDeepEqual(result.data.subarray(120*1080*3,270*1080*3),changed.data.subarray(120*1080*3,270*1080*3),'different tenders must produce different artwork text');
});

test("poster background palette follows the authentic tender category", () => {
  const cases = [
    ["ICT & Software", "technology-blue"],
    ["Medical Supplies", "medical-teal"],
    ["Construction & Civil Works", "construction-slate"],
    ["Agriculture and Food", "agriculture-green"],
    ["Transport & Logistics", "transport-indigo"],
    ["Financial Consultancy", "finance-plum"],
    ["Furniture Supplies", "goods-rust"],
    ["Unclassified Procurement", "general-emerald"],
  ];
  for (const [category, expected] of cases) assert.equal(posterPaletteForCategory(category).id, expected);

  const base = { title: "Tender", buyer: "Authority", reference: "REF-1" };
  const medical = posterPaletteForCategory("Medical Supplies");
  const medicalSvg = generateEmeraldPosterSvg({ ...base, category: "Medical Supplies" });
  const technologySvg = generateEmeraldPosterSvg({ ...base, category: "ICT" });
  assert.match(medicalSvg, new RegExp(medical.bgStart, "i"));
  assert.notEqual(medicalSvg, technologySvg, "different categories must render different poster backgrounds");
});

for (const [width, height] of [[400, 800], [80, 1600], [800, 40], [4, 4]]) {
  test(`only the top 25% is fitted without losing either edge: ${width}x${height}`, async () => {
    const cropHeight = Math.max(1, Math.floor(height / 4));
    const red = await sharp({ create: { width, height: cropHeight, channels: 3, background: "#ff0000" } }).png().toBuffer();
    const source = await sharp({ create: { width, height, channels: 3, background: "#0000ff" } })
      .composite([{ input: red, top: 0, left: 0 }]).png().toBuffer();
    const result = await pixels(await renderDocumentHeader(source));
    assert.equal(result.info.width, POSTER_SIZE);
    assert.equal(result.info.height, POSTER_SIZE);
    const scale = Math.min(DOCUMENT_FRAME.width / width, DOCUMENT_FRAME.height / cropHeight);
    const fittedW = Math.round(width * scale), fittedH = Math.round(cropHeight * scale);
    const x = DOCUMENT_FRAME.left + Math.floor((DOCUMENT_FRAME.width - fittedW) / 2);
    const y = DOCUMENT_FRAME.top + Math.floor((DOCUMENT_FRAME.height - fittedH) / 2);
    assert.deepEqual(pixel(result, x, y), [255, 0, 0]);
    assert.deepEqual(pixel(result, x + fittedW - 1, y + fittedH - 1), [255, 0, 0]);
    const template = await pixels(await sharp(POSTER_TEMPLATE_PATH).resize(POSTER_SIZE, POSTER_SIZE).png().toBuffer());
    assert.deepEqual(result.data.subarray(0, DOCUMENT_FRAME.top * POSTER_SIZE * 3), template.data.subarray(0, DOCUMENT_FRAME.top * POSTER_SIZE * 3));
    const footerStart = (DOCUMENT_FRAME.top + DOCUMENT_FRAME.height) * POSTER_SIZE * 3;
    assert.deepEqual(result.data.subarray(footerStart), template.data.subarray(footerStart));
  });
}

test("invalid or unavailable original cannot produce a synthetic poster", async () => {
  await assert.rejects(renderDocumentHeader(Buffer.from('{"error":"unavailable"}')));
  await assert.rejects(renderDocumentHeader("/missing/authentic-document.png"));
});

test("EXIF orientation is applied before selecting the document header", async () => {
  const source = await sharp({ create: { width: 400, height: 800, channels: 3, background: "#00ff00" } })
    .composite([{ input: await sharp({ create: { width: 100, height: 800, channels: 3, background: "#ff0000" } }).png().toBuffer(), left: 0, top: 0 }])
    .jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const result = await pixels(await renderDocumentHeader(source));
  const center = pixel(result, DOCUMENT_FRAME.left + Math.floor(DOCUMENT_FRAME.width / 2), DOCUMENT_FRAME.top + Math.floor(DOCUMENT_FRAME.height / 2));
  assert.ok(center[0] > 245 && center[1] < 10 && center[2] < 10, `Expected rotated red header, got ${center}`);
});
