/**
 * Saathi /export — All-time PDF report (multilingual)
 *
 * Pulls every personal trip + expense the driver ever logged and renders a
 * bank-statement style PDF in the driver's chosen language (Hindi /
 * Kannada / English). Uploads to R2 and returns a 24-hour signed URL.
 *
 * Fonts: we ship Noto Sans (Latin), Noto Sans Devanagari and Noto Sans
 * Kannada TTFs in server/assets/fonts. PDFKit registers them as logical
 * "Body" / "Bold" fonts at the start of each render so all text — labels,
 * categories, free-text notes — renders cleanly in the right script.
 */
import path from "path";
import fs from "fs";
import PDFDocument from "pdfkit";
import { asc, eq } from "drizzle-orm";
import { db } from "../db";
import {
  driverPersonalTrips,
  driverExpenses,
  type Driver,
} from "@shared/schema";
import { fileStorage } from "../fileStorage";

export type SaathiLang = "hi" | "kn" | "en";

interface ExportResult {
  url: string;
  filename: string;
  byteSize: number;
  tripCount: number;
  expenseCount: number;
  totalEarnings: number;
  totalExpenses: number;
}

// ── Font loading ─────────────────────────────────────────────────────────
// Read TTFs into memory once at module load (~2 MB total). process.cwd()
// points at the project root in dev (tsx) and prod (node dist/index.js).
const FONT_DIR = path.resolve(process.cwd(), "server/assets/fonts");

function tryReadFont(name: string): Buffer | null {
  try {
    return fs.readFileSync(path.join(FONT_DIR, name));
  } catch {
    return null;
  }
}

const FONT_BUFFERS = {
  latinRegular: tryReadFont("NotoSans-Regular.ttf"),
  latinBold: tryReadFont("NotoSans-Bold.ttf"),
  devRegular: tryReadFont("NotoSansDevanagari-Regular.ttf"),
  devBold: tryReadFont("NotoSansDevanagari-Bold.ttf"),
  knRegular: tryReadFont("NotoSansKannada-Regular.ttf"),
  knBold: tryReadFont("NotoSansKannada-Bold.ttf"),
};

/** Register Body/Bold fonts on a fresh PDFDocument based on lang. */
function registerFonts(doc: PDFKit.PDFDocument, lang: SaathiLang) {
  const reg =
    lang === "hi"
      ? FONT_BUFFERS.devRegular
      : lang === "kn"
      ? FONT_BUFFERS.knRegular
      : FONT_BUFFERS.latinRegular;
  const bold =
    lang === "hi"
      ? FONT_BUFFERS.devBold
      : lang === "kn"
      ? FONT_BUFFERS.knBold
      : FONT_BUFFERS.latinBold;
  // Fall back to Helvetica if the TTF didn't load (shouldn't happen in
  // prod but keeps render-time crashes away in case of a bad deploy).
  if (reg) doc.registerFont("Body", reg);
  else doc.registerFont("Body", "Helvetica");
  if (bold) doc.registerFont("Bold", bold);
  else doc.registerFont("Bold", "Helvetica-Bold");
}

// ── i18n labels ──────────────────────────────────────────────────────────
interface Labels {
  title: string;
  generated: string;
  driver: string;
  phone: string;
  summary: string;
  totalTrips: string;
  totalEarnings: string;
  totalTripCosts: string;
  fuel: string;
  toll: string;
  other: string;
  totalKharchaCount: string;
  totalKharchaAmount: string;
  netProfit: string;
  statement: string;
  noEntries: string;
  colDate: string;
  colDesc: string;
  colCategory: string;
  colCredit: string;
  colDebit: string;
  colBalance: string;
  closingBalance: string;
  tripIncome: (n: number, km: number, platform: string, notes: string) => string;
  tripFuel: (n: number) => string;
  tripToll: (n: number) => string;
  tripOther: string;
  tripNoAmount: (n: number) => string;
  tripCatIncome: string;
  tripCatFuel: string;
  tripCatToll: string;
  tripCatOther: string;
  tripCatNoAmount: string;
  kharchaCatFallback: string;
  via: (src: string) => string;
  footer: string;
}

const LABELS: Record<SaathiLang, Labels> = {
  en: {
    title: "Chalak Saathi — Data Export",
    generated: "Generated",
    driver: "Driver",
    phone: "Phone",
    summary: "Lifetime summary",
    totalTrips: "Total trips logged",
    totalEarnings: "Total earnings",
    totalTripCosts: "Total trip-side costs",
    fuel: "fuel",
    toll: "toll",
    other: "other",
    totalKharchaCount: "Total kharcha entries",
    totalKharchaAmount: "Total kharcha amount",
    netProfit: "Net profit (all-time)",
    statement: "Statement",
    noEntries: "No trips or kharcha logged yet.",
    colDate: "Date",
    colDesc: "Description",
    colCategory: "Category",
    colCredit: "Credit",
    colDebit: "Debit",
    colBalance: "Balance",
    closingBalance: "Closing balance (net profit, all-time)",
    tripIncome: (n, km, platform, notes) =>
      `Trip income: ${n} trip${n > 1 ? "s" : ""}` +
      (km > 0 ? `, ${km.toFixed(1)} km` : "") +
      (platform ? ` (${platform})` : "") +
      (notes ? ` — ${notes}` : ""),
    tripFuel: (n) => `Fuel for trip${n > 1 ? "s" : ""}`,
    tripToll: (n) => `Toll for trip${n > 1 ? "s" : ""}`,
    tripOther: "Other trip cost",
    tripNoAmount: (n) => `Trip logged (${n} trip${n > 1 ? "s" : ""})`,
    tripCatIncome: "Income / Trip",
    tripCatFuel: "Trip cost / Fuel",
    tripCatToll: "Trip cost / Toll",
    tripCatOther: "Trip cost / Other",
    tripCatNoAmount: "Trip / No amount",
    kharchaCatFallback: "Kharcha",
    via: (src) => ` (via ${src})`,
    footer:
      "Note: This export is a snapshot of your own logs in the Chalak app and Saathi WhatsApp bot. " +
      "For account deletion visit chalak.app/delete-account.",
  },
  hi: {
    title: "Chalak Saathi — डेटा एक्सपोर्ट",
    generated: "बनाया गया",
    driver: "ड्राइवर",
    phone: "फ़ोन",
    summary: "अब तक का हिसाब",
    totalTrips: "कुल trips",
    totalEarnings: "कुल कमाई",
    totalTripCosts: "Trip का कुल खर्चा",
    fuel: "तेल",
    toll: "टोल",
    other: "अन्य",
    totalKharchaCount: "कुल खर्चे की entries",
    totalKharchaAmount: "कुल खर्चा",
    netProfit: "शुद्ध मुनाफा (अब तक का)",
    statement: "बही-खाता",
    noEntries: "अभी तक कोई trip या खर्चा नहीं है।",
    colDate: "तारीख़",
    colDesc: "विवरण",
    colCategory: "श्रेणी",
    colCredit: "जमा",
    colDebit: "खर्च",
    colBalance: "बाकी",
    closingBalance: "अंतिम बाकी (कुल मुनाफा)",
    tripIncome: (n, km, platform, notes) =>
      `Trip कमाई: ${n} trip` +
      (km > 0 ? `, ${km.toFixed(1)} km` : "") +
      (platform ? ` (${platform})` : "") +
      (notes ? ` — ${notes}` : ""),
    tripFuel: () => `Trip का तेल`,
    tripToll: () => `Trip का टोल`,
    tripOther: "Trip का अन्य खर्चा",
    tripNoAmount: (n) => `Trip दर्ज हुआ (${n} trip)`,
    tripCatIncome: "कमाई / Trip",
    tripCatFuel: "Trip खर्च / तेल",
    tripCatToll: "Trip खर्च / टोल",
    tripCatOther: "Trip खर्च / अन्य",
    tripCatNoAmount: "Trip / बिना राशि",
    kharchaCatFallback: "खर्चा",
    via: (src) => ` (${src} से)`,
    footer:
      "नोट: यह file तेरे Chalak app और Saathi WhatsApp bot के logs का snapshot है। " +
      "Account हटाने के लिए chalak.app/delete-account पे जा।",
  },
  kn: {
    title: "Chalak Saathi — ಡೇಟಾ ರಫ್ತು",
    generated: "ತಯಾರಿಸಿದ ದಿನಾಂಕ",
    driver: "ಚಾಲಕ",
    phone: "ಫೋನ್",
    summary: "ಇಲ್ಲಿಯವರೆಗಿನ ಲೆಕ್ಕ",
    totalTrips: "ಒಟ್ಟು trips",
    totalEarnings: "ಒಟ್ಟು ಆದಾಯ",
    totalTripCosts: "Trip ಒಟ್ಟು ಖರ್ಚು",
    fuel: "ಪೆಟ್ರೋಲ್",
    toll: "ಟೋಲ್",
    other: "ಇತರ",
    totalKharchaCount: "ಒಟ್ಟು kharcha entries",
    totalKharchaAmount: "ಒಟ್ಟು kharcha",
    netProfit: "ನಿವ್ವಳ ಲಾಭ (ಇಲ್ಲಿಯವರೆಗೆ)",
    statement: "ಲೆಕ್ಕ ಪುಸ್ತಕ",
    noEntries: "ಇನ್ನೂ trip ಅಥವಾ kharcha ದಾಖಲಾಗಿಲ್ಲ.",
    colDate: "ದಿನಾಂಕ",
    colDesc: "ವಿವರ",
    colCategory: "ವರ್ಗ",
    colCredit: "ಜಮೆ",
    colDebit: "ಖರ್ಚು",
    colBalance: "ಬಾಕಿ",
    closingBalance: "ಅಂತಿಮ ಬಾಕಿ (ಒಟ್ಟು ಲಾಭ)",
    tripIncome: (n, km, platform, notes) =>
      `Trip ಆದಾಯ: ${n} trip` +
      (km > 0 ? `, ${km.toFixed(1)} km` : "") +
      (platform ? ` (${platform})` : "") +
      (notes ? ` — ${notes}` : ""),
    tripFuel: () => `Trip ಪೆಟ್ರೋಲ್`,
    tripToll: () => `Trip ಟೋಲ್`,
    tripOther: "Trip ಇತರ ಖರ್ಚು",
    tripNoAmount: (n) => `Trip ದಾಖಲಾಗಿದೆ (${n} trip)`,
    tripCatIncome: "ಆದಾಯ / Trip",
    tripCatFuel: "Trip ಖರ್ಚು / ಪೆಟ್ರೋಲ್",
    tripCatToll: "Trip ಖರ್ಚು / ಟೋಲ್",
    tripCatOther: "Trip ಖರ್ಚು / ಇತರ",
    tripCatNoAmount: "Trip / ಮೊತ್ತ ಇಲ್ಲ",
    kharchaCatFallback: "Kharcha",
    via: (src) => ` (${src} ಮೂಲಕ)`,
    footer:
      "ಸೂಚನೆ: ಈ file ನಿನ್ನ Chalak app ಮತ್ತು Saathi WhatsApp bot logs ನ snapshot. " +
      "Account ಅಳಿಸಲು chalak.app/delete-account ಗೆ ಹೋಗು.",
  },
};

// ── Helpers ──────────────────────────────────────────────────────────────

/** Strip control chars but keep all Unicode (Devanagari/Kannada/etc.) */
function clean(s: string | null | undefined): string {
  if (!s) return "";
  // eslint-disable-next-line no-control-regex
  return String(s).replace(/[\x00-\x1F\x7F]/g, " ").trim();
}

function fmtRs(n: number): string {
  return "₹" + Math.round(n).toLocaleString("en-IN");
}

function fmtDate(d: Date | string | null): string {
  if (!d) return "";
  const dt = typeof d === "string" ? new Date(d) : d;
  if (isNaN(dt.getTime())) return "";
  const dd = String(dt.getDate()).padStart(2, "0");
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  const yy = dt.getFullYear();
  return `${dd}-${mm}-${yy}`;
}

function num(v: unknown): number {
  if (v == null) return 0;
  const n = typeof v === "number" ? v : parseFloat(String(v));
  return isFinite(n) ? n : 0;
}

// ── Main entry ───────────────────────────────────────────────────────────

export async function buildDriverExportPdf(
  driver: Driver,
  lang: SaathiLang = "en",
): Promise<ExportResult> {
  const L = LABELS[lang];

  const [trips, expenses] = await Promise.all([
    db
      .select()
      .from(driverPersonalTrips)
      .where(eq(driverPersonalTrips.driverId, driver.id))
      .orderBy(asc(driverPersonalTrips.date)),
    db
      .select()
      .from(driverExpenses)
      .where(eq(driverExpenses.driverId, driver.id))
      .orderBy(asc(driverExpenses.date)),
  ]);

  const totalEarnings = trips.reduce((s, t) => s + num(t.earnings), 0);
  const totalTripFuel = trips.reduce((s, t) => s + num(t.fuelCost), 0);
  const totalTripToll = trips.reduce((s, t) => s + num(t.tollCost), 0);
  const totalTripOther = trips.reduce((s, t) => s + num(t.otherCost), 0);
  const totalKharcha = expenses.reduce((s, e) => s + num(e.amount), 0);
  const totalAllExpenses =
    totalKharcha + totalTripFuel + totalTripToll + totalTripOther;
  const netProfit = totalEarnings - totalAllExpenses;

  const doc = new PDFDocument({
    size: "A4",
    margin: 36,
    info: {
      Title: `Chalak data export - ${driver.name || driver.phoneNumber}`,
      Author: "Chalak Saathi",
      Subject: "Driver personal data export (all-time)",
    },
  });

  registerFonts(doc, lang);

  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  // Header
  doc.font("Bold").fontSize(18).text(L.title, { align: "left" }).moveDown(0.2);
  doc
    .font("Body")
    .fontSize(10)
    .fillColor("#444")
    .text(
      `${L.generated}: ${fmtDate(new Date())}    |    ${L.driver}: ${
        clean(driver.name) || "—"
      }    |    ${L.phone}: ${clean(driver.phoneNumber)}`,
    )
    .fillColor("#000")
    .moveDown(0.8);

  // Summary
  doc.font("Bold").fontSize(13).text(L.summary).moveDown(0.3);
  doc.font("Body").fontSize(11);
  doc.text(`${L.totalTrips}: ${trips.length}`);
  doc.text(`${L.totalEarnings}: ${fmtRs(totalEarnings)}`);
  doc.text(
    `${L.totalTripCosts}: ${fmtRs(
      totalTripFuel + totalTripToll + totalTripOther,
    )}  (${L.fuel} ${fmtRs(totalTripFuel)} + ${L.toll} ${fmtRs(
      totalTripToll,
    )} + ${L.other} ${fmtRs(totalTripOther)})`,
  );
  doc.text(`${L.totalKharchaCount}: ${expenses.length}`);
  doc.text(`${L.totalKharchaAmount}: ${fmtRs(totalKharcha)}`);
  doc.text(`${L.netProfit}: ${fmtRs(netProfit)}`);
  doc.moveDown(1);

  // Ledger
  doc
    .font("Bold")
    .fontSize(13)
    .text(`${L.statement} (${trips.length + expenses.length})`)
    .moveDown(0.4);
  if (trips.length === 0 && expenses.length === 0) {
    doc.font("Body").fontSize(10).fillColor("#666").text(L.noEntries).fillColor("#000");
  } else {
    drawLedger(doc, trips, expenses, L);
  }

  // Footer
  doc.moveDown(1);
  doc.font("Body").fontSize(8).fillColor("#666").text(L.footer, { align: "left" });

  doc.end();
  const pdfBuffer = await done;

  if (!fileStorage.isConfigured()) {
    throw new Error("R2 not configured");
  }
  const dateTag = new Date().toISOString().slice(0, 10);
  const filename = `chalak-export-${
    (driver.name || "driver").replace(/[^a-zA-Z0-9]+/g, "_").slice(0, 24) ||
    "driver"
  }-${dateTag}.pdf`;
  const { key } = await fileStorage.uploadFile(
    pdfBuffer,
    filename,
    `saathi-exports/${driver.id}`,
    "application/pdf",
  );
  const url = await fileStorage.getSignedUrl(key, 24 * 60 * 60);

  return {
    url,
    filename,
    byteSize: pdfBuffer.length,
    tripCount: trips.length,
    expenseCount: expenses.length,
    totalEarnings,
    totalExpenses: totalAllExpenses,
  };
}

// ── Table primitives ─────────────────────────────────────────────────────

interface Col {
  label: string;
  width: number;
  align?: "left" | "right";
}

function drawHeader(doc: PDFKit.PDFDocument, cols: Col[], startX: number) {
  doc.font("Bold").fontSize(9).fillColor("#000");
  let x = startX;
  const y = doc.y;
  for (const c of cols) {
    doc.text(c.label, x, y, { width: c.width, align: c.align || "left" });
    x += c.width;
  }
  doc.moveDown(0.3);
  doc
    .moveTo(startX, doc.y)
    .lineTo(startX + cols.reduce((s, c) => s + c.width, 0), doc.y)
    .strokeColor("#888")
    .lineWidth(0.5)
    .stroke()
    .strokeColor("#000");
  doc.moveDown(0.2);
}

function drawRow(
  doc: PDFKit.PDFDocument,
  cols: Col[],
  values: string[],
  startX: number,
  bold = false,
) {
  doc.font(bold ? "Bold" : "Body").fontSize(9);
  let x = startX;
  const y = doc.y;
  let rowHeight = 0;
  for (let i = 0; i < cols.length; i++) {
    const h = doc.heightOfString(values[i] || "", {
      width: cols[i].width,
      align: cols[i].align || "left",
    });
    if (h > rowHeight) rowHeight = h;
  }
  if (y + rowHeight > doc.page.height - doc.page.margins.bottom) {
    doc.addPage();
    drawHeader(doc, cols, startX);
    return drawRow(doc, cols, values, startX, bold);
  }
  for (let i = 0; i < cols.length; i++) {
    doc.text(values[i] || "", x, y, {
      width: cols[i].width,
      align: cols[i].align || "left",
    });
    x += cols[i].width;
  }
  doc.y = y + rowHeight + 2;
}

// ── Bank-statement style ledger ──────────────────────────────────────────

interface LedgerEvent {
  date: Date;
  description: string;
  category: string;
  credit: number;
  debit: number;
}

function drawLedger(
  doc: PDFKit.PDFDocument,
  trips: any[],
  expenses: any[],
  L: Labels,
) {
  const events: LedgerEvent[] = [];

  for (const t of trips) {
    const earn = num(t.earnings);
    const fuel = num(t.fuelCost);
    const toll = num(t.tollCost);
    const other = num(t.otherCost);
    const dist =
      num(t.distanceKm) ||
      (num(t.endOdo) - num(t.startOdo) > 0 ? num(t.endOdo) - num(t.startOdo) : 0);
    const tripCount = num(t.tripCount) || 1;
    const platform = clean(t.platformLabel || t.platform);
    const notes = clean(t.notes || t.customerName);
    const dateObj = new Date(t.date);

    if (earn > 0) {
      events.push({
        date: dateObj,
        description: L.tripIncome(tripCount, dist, platform, notes),
        category: L.tripCatIncome,
        credit: earn,
        debit: 0,
      });
    }
    if (fuel > 0) {
      events.push({
        date: dateObj,
        description: L.tripFuel(tripCount),
        category: L.tripCatFuel,
        credit: 0,
        debit: fuel,
      });
    }
    if (toll > 0) {
      events.push({
        date: dateObj,
        description: L.tripToll(tripCount),
        category: L.tripCatToll,
        credit: 0,
        debit: toll,
      });
    }
    if (other > 0) {
      events.push({
        date: dateObj,
        description: L.tripOther,
        category: L.tripCatOther,
        credit: 0,
        debit: other,
      });
    }
    if (earn === 0 && fuel === 0 && toll === 0 && other === 0) {
      events.push({
        date: dateObj,
        description: L.tripNoAmount(tripCount),
        category: L.tripCatNoAmount,
        credit: 0,
        debit: 0,
      });
    }
  }

  for (const e of expenses) {
    const cat =
      [clean(e.bucket), clean(e.category), clean(e.subcategory)]
        .filter(Boolean)
        .join(" / ") || L.kharchaCatFallback;
    const desc = clean(e.description) || cat;
    const src = clean(e.sourceChannel);
    events.push({
      date: new Date(e.date),
      description: src ? `${desc}${L.via(src)}` : desc,
      category: cat,
      credit: 0,
      debit: num(e.amount),
    });
  }

  events.sort((a, b) => a.date.getTime() - b.date.getTime());

  const cols: Col[] = [
    { label: L.colDate, width: 60 },
    { label: L.colDesc, width: 165 },
    { label: L.colCategory, width: 110 },
    { label: L.colCredit, width: 65, align: "right" },
    { label: L.colDebit, width: 65, align: "right" },
    { label: L.colBalance, width: 70, align: "right" },
  ];
  const startX = doc.page.margins.left;
  drawHeader(doc, cols, startX);

  let balance = 0;
  for (const ev of events) {
    balance += ev.credit - ev.debit;
    drawRow(
      doc,
      cols,
      [
        fmtDate(ev.date),
        ev.description || "—",
        ev.category || "—",
        ev.credit > 0 ? fmtRs(ev.credit) : "—",
        ev.debit > 0 ? fmtRs(ev.debit) : "—",
        fmtRs(balance),
      ],
      startX,
    );
  }

  // Closing balance row
  doc.moveDown(0.4);
  doc
    .moveTo(startX, doc.y)
    .lineTo(startX + cols.reduce((s, c) => s + c.width, 0), doc.y)
    .strokeColor("#000")
    .lineWidth(0.8)
    .stroke();
  doc.moveDown(0.2);
  drawRow(
    doc,
    cols,
    ["", L.closingBalance, "", "", "", fmtRs(balance)],
    startX,
    true,
  );
}
