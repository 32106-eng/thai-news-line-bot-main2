import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import QRCode from "qrcode";
import OpenAI from "openai";
import sharp from "sharp";
import cron from "node-cron";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

import { buildSubscriptionCollections, toDate } from "./subscription/db.js";
import { createAuditLogger, AUDIT_EVENTS } from "./subscription/auditLog.js";
import { createSubscriptionService, PLAN } from "./subscription/subscriptions.js";
import { createPaymentSessionService, PLAN_CATALOG } from "./subscription/paymentSessions.js";
import { createUploadSessionService } from "./subscription/uploadSessions.js";
import { createPaymentTransactionService, TX_STATUS } from "./subscription/paymentTransactions.js";
import { getPaymentProvider } from "./subscription/paymentProvider.js";
import { createQrService } from "./subscription/qr.js";
import { generateReportPdf } from "./reports/pdfReport.js";
import { readSlip } from "./subscription/ocr.js";
import { createRichMenuService } from "./subscription/richMenu.js";
import { createSubscriptionLineHandlers } from "./subscription/lineHandlers.js";
import { createGroupLinkService, CONFIRM_WINDOW_MINUTES } from "./subscription/groupLinks.js";
import { createGroupDebtService } from "./subscription/groupDebts.js";
import { createTokenUsageService } from "./subscription/tokenUsage.js";
import { createAdminChatAuthService } from "./subscription/adminChatAuth.js";
import { formatThaiDate, startOfTodayBangkok, startOfWeekBangkok } from "./shared/time.js";
import { createAdminAuth } from "./admin/auth.js";
import { createAdminRouter } from "./admin/routes.js";

for (const name of ["LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN", "FIREBASE_SERVICE_ACCOUNT", "ADMIN_SESSION_SECRET"]) {
  if (!process.env[name]) throw new Error(`Missing ${name}. Add it to .env.`);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
// data now lives in Firestore instead of a local file, so it survives every redeploy
const firebaseApp = initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const usersCol = getFirestore(firebaseApp).collection("panuan_users");
const aiKey = process.env.OPENAI_API_KEY ?? process.env.NVIDIA_API_KEY ?? process.env.OPENROUTER_API_KEY;
const aiBaseURL = process.env.OPENAI_API_KEY
  ? undefined
  : process.env.NVIDIA_API_KEY
    ? "https://integrate.api.nvidia.com/v1"
    : process.env.OPENROUTER_API_KEY
      ? "https://openrouter.ai/api/v1"
      : undefined;
// ลำดับความสำคัญ: OPENAI_API_KEY > NVIDIA_API_KEY > OPENROUTER_API_KEY — ตั้งค่าคีย์ตัวไหนไว้
// ระบบจะใช้ตัวนั้นเป็นหลักโดยอัตโนมัติ (ไม่ต้องลบคีย์ตัวเก่าออกก็ได้ แค่ตัวที่ priority สูงกว่าจะชนะ)
const ai = aiKey ? new OpenAI({ apiKey: aiKey, ...(aiBaseURL ? { baseURL: aiBaseURL } : {}) }) : null;
// Vision-capable model for reading receipt/slip photos. Not every free/cheap model can read images —
// a text-only model will just fail (e.g. "openai/gpt-oss-120b" on OpenRouter is TEXT-ONLY, no image
// input — do not point OPENAI_VISION_MODEL at it). Working vision options (Aug 2026):
//   NVIDIA NIM (free, higher rate limits ~40 RPM): "nvidia/nemotron-nano-12b-v2-vl"
//     (catalog changes often — if this 404s/410s, check https://build.nvidia.com/models for a current vision model)
//   OpenRouter (free, tighter rate limits): "google/gemma-4-31b-it:free"
//   OpenAI direct (paid): "gpt-4o-mini" / "gpt-4.1-mini"
// Falls back to OPENAI_MODEL if no separate vision model is set — but OPENAI_MODEL must ALSO be a vision
// model in that case, or slip/receipt reading will fail. Safer to always set OPENAI_VISION_MODEL explicitly.
const visionModel = process.env.OPENAI_VISION_MODEL ?? process.env.OPENAI_MODEL;

// ---------------------------------------------------------------------------
// Premium subscription + payment system (see docs/ARCHITECTURE.md)
// ---------------------------------------------------------------------------
const subCollections = buildSubscriptionCollections(firebaseApp);
const auditLog = createAuditLogger(subCollections);
const subscriptionService = createSubscriptionService(subCollections, auditLog);
const paymentSessionService = createPaymentSessionService(subCollections, auditLog);
const uploadSessionService = createUploadSessionService(subCollections);
const paymentTransactionService = createPaymentTransactionService(subCollections, {
  auditLog,
  paymentProvider: getPaymentProvider(),
  subscriptionService
});
const qrService = createQrService();
const richMenuService = createRichMenuService();
const tokenUsageService = createTokenUsageService(subCollections);
const adminChatAuthService = createAdminChatAuthService(subCollections);
// รหัสผ่านฝั่งแชท LINE สำหรับคำสั่ง "แอดมิน" (คนละชุดกับ /admin เว็บ — ดู adminChatAuth.js) ตั้งเองผ่าน .env ได้ ถ้าไม่ตั้งจะ fallback เป็นค่านี้
const ADMIN_CHAT_PASSWORD = process.env.ADMIN_CHAT_PASSWORD || "2122012";
function buildQrImageUrl(sessionId) {
  const base = process.env.PUBLIC_BASE_URL?.replace(/\/$/, "");
  return base ? `${base}/qr/${sessionId}.png` : null;
}
const subLineHandlers = createSubscriptionLineHandlers({
  subscriptionService,
  paymentSessionService,
  uploadSessionService,
  paymentTransactionService,
  richMenuService,
  qrService,
  auditLog,
  ai,
  visionModel,
  buildQrImageUrl,
  getLineDisplayName,
  makeSlipThumbnail,
  tokenUsageService
});
const adminAuth = createAdminAuth(subCollections);
app.use("/admin", createAdminRouter({ collections: subCollections, adminAuth, subscriptionService, paymentTransactionService, tokenUsageService }));

// ---------------------------------------------------------------------------
// กลุ่มจดบัญชี (group ledger): บอทเข้ากลุ่มได้เฉพาะที่มีคนยืนยันว่าเป็นเจ้าของ Premium เท่านั้น
// ทุกคำสั่ง/ข้อความในกลุ่ม-ห้อง ต้องขึ้นต้นด้วย "/บอท" เสมอ ไม่งั้นบอทจะไม่ตอบ (ดู docs/ARCHITECTURE.md)
// ---------------------------------------------------------------------------
const groupLinkService = createGroupLinkService(subCollections, auditLog, subscriptionService);
const groupDebtService = createGroupDebtService(subCollections, auditLog);
const BOT_PREFIX = "/บอท";
function stripBotPrefix(text) {
  if (!text.startsWith(BOT_PREFIX)) return null;
  return text.slice(BOT_PREFIX.length).trim();
}

// housekeeping: mark expired subscriptions daily (NOT the source of truth for access control —
// isPremium() always re-checks expires_at live against server time, see spec §13)
cron.schedule("15 0 * * *", async () => {
  try { const count = await subscriptionService.sweepExpired(); if (count) console.log(`Expired ${count} subscription(s)`); }
  catch (error) { console.error("Subscription expiry sweep failed:", error.message); }
}, { timezone: "Asia/Bangkok" });

// housekeeping: กลุ่มที่ยังไม่มีใครยืนยันเป็นเจ้าของภายในเวลาที่กำหนด (CONFIRM_WINDOW_MINUTES) ให้บอทออกจากกลุ่มเอง
// รันถี่กว่า sweep ปกติเพราะ deadline สั้นแค่ไม่กี่นาที (ตรวจทุก 2 นาทีพอ ไม่ต้องเรียลไทม์เป๊ะ)
cron.schedule("*/2 * * * *", async () => {
  try {
    const expiredGroupIds = await groupLinkService.findExpiredPending();
    for (const groupId of expiredGroupIds) {
      try {
        await leaveGroup(groupId);
        await groupLinkService.markLeft(groupId);
        console.log(`Left group ${groupId}: no owner confirmation within ${CONFIRM_WINDOW_MINUTES} min`);
      } catch (error) { console.error(`Leaving group ${groupId} failed:`, error.message); }
    }
  } catch (error) { console.error("Group pending sweep failed:", error.message); }
}, { timezone: "Asia/Bangkok" });

// housekeeping: กลุ่มที่ LINKED อยู่ แต่ Premium ของเจ้าของกลุ่มหมดอายุไปแล้ว (สด ๆ) -> ถามในกลุ่มว่ายังอยากให้ยายจันทร์อยู่ต่อไหม
// ไม่มี deadline ในการตอบ (ตามที่ระบุ) แต่ระหว่างรอตอบ ฟีเจอร์ Premium ทั้งหมดใช้ไม่ได้ทันที (isPremiumGroup เช็ค owner สด ๆ อยู่แล้ว)
// ถามครั้งเดียวตอนเพิ่งหมดอายุ (findNewlyExpiredLinked กันถามซ้ำด้วยการย้ายสถานะไป RECONFIRM_PENDING ทันที)
cron.schedule("*/10 * * * *", async () => {
  try {
    const groups = await groupLinkService.findNewlyExpiredLinked();
    for (const { groupId } of groups) {
      try {
        await groupLinkService.askReconfirm(groupId);
        await push(groupId, reconfirmAskFlexMessage());
        console.log(`Asked group ${groupId} to reconfirm: owner Premium expired`);
      } catch (error) { console.error(`Asking reconfirm for group ${groupId} failed:`, error.message); }
    }
  } catch (error) { console.error("Group reconfirm sweep failed:", error.message); }
}, { timezone: "Asia/Bangkok" });

// เตือนหนี้ที่ครบกำหนดคืนแล้ว (dueDate <= วันนี้ ตามเวลาไทย, เฉพาะที่ยังไม่เคลียร์) — เช็ควันละครั้งตอนเที่ยงคืนครึ่ง
cron.schedule("30 0 * * *", async () => {
  try {
    const dueDebts = await groupDebtService.findDueReminders();
    for (const debt of dueDebts) {
      try {
        const [debtorName, creditorName] = await Promise.all([
          getGroupMemberName(debt.groupId, debt.debtorId),
          getGroupMemberName(debt.groupId, debt.creditorId)
        ]);
        await push(debt.groupId, debtDueFlexMessage(debt, { debtorName: debtorName ?? "เพื่อนสมาชิก", creditorName: creditorName ?? "เพื่อนสมาชิก" }));
        await groupDebtService.markReminded(debt.id);
      } catch (error) { console.error(`Debt due reminder failed for debt ${debt.id}:`, error.message); }
    }
  } catch (error) { console.error("Debt due-reminder sweep failed:", error.message); }
}, { timezone: "Asia/Bangkok" });

const CATEGORIES = {
  "อาหาร": ["กาแฟ", "ข้าว", "อาหาร", "กิน", "ร้าน", "น้ำ", "ชา"],
  "เดินทาง": ["รถ", "น้ำมัน", "แท็กซี่", "bts", "mrt", "grab", "ที่จอด"],
  "บิล": ["ค่าไฟ", "ค่าน้ำ", "เน็ต", "โทรศัพท์", "บิล", "ประกัน"],
  "สุขภาพ": ["ยา", "หมอ", "โรงพยาบาล", "ฟิตเนส"],
  "บันเทิง": ["เกม", "หนัง", "เที่ยว", "คอนเสิร์ต", "spotify", "netflix"],
  "ช้อปปิ้ง": ["ช้อป", "ซื้อ", "ของใช้", "เสื้อ", "รองเท้า"],
  "อื่น ๆ": []
};
const INCOME_WORDS = ["เงินเดือน", "รายรับ", "รายได้", "โบนัส", "ขาย", "ได้เงิน", "คืนเงิน", "ดอกเบี้ย", "กำไร", "ค่าจ้าง", "จดรับ", "บันทึกรับ", "รับเงิน", "เงินเข้า", "โอนเข้า"];
// คำนำหน้าสั้น ๆ ที่หมายถึง "นี่คือรายรับ" เช่น "รับ 30", "+30", "จดรับ30"
const INCOME_PREFIX = /^(?:\+|รับ)\s*(?=[0-9])|^จดรับ\s*(?=[0-9]|\s)/;

// confirmMessagePrefs: ปรับแต่งการ์ด "จดสำเร็จ" (txFlexMessage) — ฟีเจอร์ Premium ใช้ได้ทั้งกลุ่มและแชทส่วนตัว 1:1 (ดู /api/confirm-message-prefs)
// ค่า default ทุกตัว = พฤติกรรมเดิมของการ์ด (เปิดหมด, ธีมชมพู) เพื่อไม่กระทบผู้ใช้เก่าที่ยังไม่เคยตั้งค่า
function defaultConfirmMessagePrefs() {
  return {
    showBudgetBar: true, showAuthorName: true, showEditButton: true, showDeleteButton: true,
    showAiPickButton: true,
    theme: "pink",
    // categoryTheme: สีของการ์ด "เลือกหมวดหมู่" (categoryPickerFlexMessage) แยกอิสระจาก theme ด้านบนซึ่งคุมทั้งการ์ด "จดสำเร็จ" และการ์ด "เว็บ"
    // ตั้งใจแยกเพราะการ์ดนี้เป็นขั้นตอนกลางทาง (ถามก่อนบันทึกจริง) บางคนอยากให้สีต่างจากการ์ดผลลัพธ์สุดท้ายเพื่อแยกความรู้สึก "ยังไม่เสร็จ" ออกจาก "เสร็จแล้ว"
    categoryTheme: "pink",
    // ตั้งค่าการ์ด "เว็บ" (dashboardFlexMessage ที่ส่งตอนพิมพ์ "เว็บ") — ใช้ theme เดียวกับการ์ดจดสำเร็จเสมอ (ไม่แยก) แต่เปิด/ปิดส่วนประกอบและข้อความปุ่มได้อิสระ
    dashboardShowSummary: true,
    dashboardShowRatioBar: true,
    dashboardShowTip: true,
    dashboardCtaLabel: "เปิดแดชบอร์ด"
  };
}
function emptyUser() { return { transactions: [], recurring: [], budgets: {}, dailyReminder: false, reminderTime: "20:00", confirmMessagePrefs: defaultConfirmMessagePrefs() }; }
async function getUser(uid) {
  const snap = await usersCol.doc(String(uid)).get();
  return snap.exists ? { ...emptyUser(), ...snap.data() } : emptyUser();
}
async function saveUser(uid, user) { await usersCol.doc(String(uid)).set(user); }
function perUserToken(uid) { return crypto.createHmac("sha256", process.env.DASHBOARD_TOKEN ?? "").update(String(uid)).digest("hex").slice(0, 32); }
function money(value) { return new Intl.NumberFormat("th-TH", { maximumFractionDigits: 2 }).format(value); }
function parts(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) return null;
  return Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(value).map(({ type, value }) => [type, value]));
}
function sameDay(date) { const a = parts(date), b = parts(); return Boolean(a && b && a.year === b.year && a.month === b.month && a.day === b.day); }
function sameMonth(date, year = parts().year, month = parts().month) { const p = parts(date); return Boolean(p && p.year === year && p.month === month); }
function totals(list) { return list.reduce((x, tx) => ({ income: x.income + (tx.type === "income" ? tx.amount : 0), expense: x.expense + (tx.type === "expense" ? tx.amount : 0) }), { income: 0, expense: 0 }); }
function categoryFor(text) { const lower = text.toLowerCase(); return Object.entries(CATEGORIES).find(([, words]) => words.some((word) => lower.includes(word)))?.[0] ?? "อื่น ๆ"; }
// คำที่ส่งสัญญาณว่าเป็น "คำถาม/ขอคำปรึกษา" ไม่ใช่การจดรายการ แม้จะไม่มีเครื่องหมาย ? หรือคำถามชัด ๆ
const QUESTION_HINTS = /[?？]|ไหม|หรือเปล่า|หรือไม่|หรือยัง|ทำไม|ยังไง|อย่างไร|เท่าไหร่|เท่าไร|มั้ย|รึเปล่า|หรือป่าว|ช่วย|หน่อย|แนะนำ|วางแผน|ควร(?:จะ)?|คิดว่า|ดีไหม|ดีมั้ย|ยังไงดี|ทำยังไง|อยากรู้|อยากถาม|บ้าง(?:คะ|ครับ)?$|มีอะไรบ้าง/;
function looksLikeQuestion(text) {
  if (QUESTION_HINTS.test(text)) return true;
  // ประโยคยาว (เกิน 4 คำ) ที่ไม่มีสกุลเงินกำกับชัดเจน (฿/บาท ติดกับตัวเลข) มีแนวโน้มเป็นประโยคคุย/คำถามมากกว่ารายการจด
  // (รายการจดจริง ๆ มักสั้น เช่น "กาแฟ 60" ไม่ใช่ประโยคยาวหลายคำ)
  const trimmed = text.trim();
  const hasExplicitCurrency = /(?:฿|บาท)\s*[0-9]|[0-9][0-9,]*(?:\.\d{1,2})?\s*(?:฿|บาท)/.test(trimmed);
  if (!hasExplicitCurrency && trimmed.split(/\s+/).length > 4) return true;
  return false;
}
function parse(text) {
  const trimmed = text.trim();
  if (looksLikeQuestion(trimmed)) return null;
  // require an explicit currency marker (฿ / บาท) next to the number ...
  let hit = trimmed.match(/(?:฿|บาท)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/) ?? trimmed.match(/([0-9][0-9,]*(?:\.\d{1,2})?)\s*(?:฿|บาท)/);
  // ...or fall back to a short "item amount" style entry only (e.g. "กาแฟ 60"), never a long sentence
  if (!hit && trimmed.split(/\s+/).length <= 4) hit = trimmed.match(/([0-9][0-9,]*(?:\.\d{1,2})?)/);
  if (!hit) return null;
  const amount = Number(hit[1].replaceAll(",", ""));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) return null;
  const matchedIncomeSignal = INCOME_PREFIX.test(trimmed) || INCOME_WORDS.some((word) => trimmed.toLowerCase().includes(word));
  const income = matchedIncomeSignal;
  const description = trimmed.replace(hit[0], "").replace(/^(รายรับ|รายจ่าย|จดรับ|จดจ่าย|รับ|\+)\s*/i, "").trim() || (income ? "รายรับ" : "รายจ่าย");
  // ambiguous = no explicit income/expense keyword or prefix matched, so we fell back to the "expense by default" guess
  const typeAmbiguous = !matchedIncomeSignal;
  return { id: crypto.randomUUID(), type: income ? "income" : "expense", category: income ? "รายรับ" : categoryFor(trimmed), description, amount, createdAt: new Date().toISOString(), _typeAmbiguous: typeAmbiguous };
}
// รวม "จำแนกรายรับ/รายจ่าย" (เมื่อกำกวม) และ "จำแนกหมวดหมู่" (เมื่อยังเป็น "อื่น ๆ") ให้เป็น AI call เดียว
// เดิมยิง 2 ครั้งติดกัน (sequential) ทำให้แชท 1:1 ตอบช้าลงเท่าตัวในเคสที่ทั้งกำกวมและหมวดไม่ชัด
async function enrichWithAi(tx, source, typeWasAmbiguous, userId) {
  const needType = typeWasAmbiguous;
  const needCategory = tx.type === "expense" && tx.category === "อื่น ๆ";
  if (!ai || !process.env.OPENAI_MODEL || (!needType && !needCategory)) return tx;
  try {
    const instructions = [];
    if (needType) instructions.push('"type": ตัดสินว่าข้อความนี้เป็น "income" (เงินเข้า/รายรับ) หรือ "expense" (เงินออก/รายจ่าย)');
    // เดิมบังคับเลือกจาก 7 หมวดคงที่เท่านั้น (Object.hasOwn(CATEGORIES, ...) กรองทิ้งถ้าไม่ตรง) ทำให้รายจ่ายที่ไม่เข้าหมวดไหนเลย
    // ถูกจัดเป็น "อื่น ๆ" เสมอ แม้ผู้ใช้จะพิมพ์ชัดเจนแค่ไหนก็ตาม (เช่น "ค่าเลี้ยงลูก", "ค่าเทอม", "ทำบุญ") ตอนนี้ให้ AI ตั้งชื่อหมวดใหม่ได้เอง
    // ถ้าเข้ากับหมวดเดิม (อาหาร/เดินทาง/บิล/สุขภาพ/บันเทิง/ช้อปปิ้ง) ให้ใช้หมวดเดิมต่อ (กันหมวดเดียวกันแตกเป็นหลายชื่อโดยไม่จำเป็น
    // เช่น "อาหาร" กับ "ค่ากิน" ควรเป็นหมวดเดียวกัน) ใช้เฉพาะตอนไม่เข้าหมวดไหนจริง ๆ เท่านั้นถึงตั้งชื่อหมวดใหม่สั้น ๆ ให้
    if (needCategory) instructions.push(`"category": จัดหมวดรายจ่ายนี้ (ใส่เฉพาะกรณีเป็นรายจ่ายเท่านั้น) — ถ้าเข้ากับหมวดใดหมวดหนึ่งใน ${Object.keys(CATEGORIES).filter((c) => c !== "อื่น ๆ").join(", ")} ให้ใช้ชื่อหมวดเดิมนั้นเป๊ะ ๆ แต่ถ้าไม่เข้าหมวดไหนเลยจริง ๆ ให้ตั้งชื่อหมวดใหม่สั้น ๆ ภาษาไทยเอง (1-3 คำ ไม่ต้องมีคำว่า "ค่า" นำหน้าถ้าไม่จำเป็น เช่น "เลี้ยงลูก" "การศึกษา" "ทำบุญ") ห้ามใช้ "อื่น ๆ" ถ้าพอเดาความหมายของรายการได้`);
    const fields = [needType ? '"type":"income"|"expense"' : null, needCategory ? '"category":"..."' : null].filter(Boolean).join(", ");
    const completion = await ai.chat.completions.create({
      model: process.env.OPENAI_MODEL,
      temperature: 0,
      max_tokens: 40, // เอาต์พุตเป็น JSON เล็ก ๆ แค่ {"type":"...","category":"..."} เท่านั้น ไม่ต้องเผื่อพื้นที่มาก
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: `ข้อความนี้เป็นการจดบันทึกทางการเงินสั้น ๆ ภาษาไทย ให้ตอบ JSON เท่านั้นตามฟิลด์ที่ร้องขอ:\n${instructions.join("\n")}\nรูปแบบ: {${fields}}` },
        { role: "user", content: source }
      ]
    });
    if (completion.usage) tokenUsageService.record({ userId, feature: "enrich", model: process.env.OPENAI_MODEL, usage: completion.usage }); // fire-and-forget เหมือน auditLog — ห้ามรอ/พังของจริง
    const parsed = JSON.parse(completion.choices[0]?.message?.content ?? "{}");
    let next = tx;
    if (needType && (parsed.type === "income" || parsed.type === "expense") && parsed.type !== next.type) {
      next = { ...next, type: parsed.type, category: parsed.type === "income" ? "รายรับ" : categoryFor(source) };
    }
    // รับชื่อหมวดจาก AI ได้ทั้งหมวดเดิม (Object.hasOwn) และหมวดใหม่ที่ AI ตั้งเอง — validate ขั้นต่ำกันขยะ/พัง:
    // ต้องเป็น string, ไม่ว่างหลัง trim, ไม่ยาวเกินไป (กัน AI หลุดตอบเป็นประโยคยาวแทนชื่อหมวด), ไม่ใช่ "อื่น ๆ" ซ้ำ (ไม่มีประโยชน์)
    if (needCategory && next.type === "expense" && typeof parsed.category === "string") {
      const proposedCategory = parsed.category.trim().slice(0, 20);
      if (proposedCategory && proposedCategory !== "อื่น ๆ") next = { ...next, category: proposedCategory };
    }
    return next;
  } catch (error) { console.warn("AI enrichment skipped:", error.message); return tx; }
}
function advice(monthTransactions) {
  const expenses = monthTransactions.filter((tx) => tx.type === "expense");
  if (expenses.length < 3) return "คำแนะนำ: บันทึกรายการต่อเนื่องอีกนิด ยายจันทร์จะช่วยดูพฤติกรรมการใช้เงินให้";
  const groups = expenses.reduce((out, tx) => ({ ...out, [tx.category]: (out[tx.category] ?? 0) + tx.amount }), {});
  const [category, value] = Object.entries(groups).sort((a, b) => b[1] - a[1])[0];
  return `คำแนะนำ: เดือนนี้ใช้หมวด${category}มากสุด ${money(value)} บาท ลองตั้งวงเงินหมวดนี้ไว้ดูนะ`;
}
function summary(list, title) { const t = totals(list); return `📊 สรุป${title}\nรายรับ: ${money(t.income)} บาท\nรายจ่าย: ${money(t.expense)} บาท\nคงเหลือ: ${money(t.income - t.expense)} บาท\nจำนวนรายการ: ${list.length}`; }
// ปุ่ม "วิเคราะห์" บน Rich Menu: ต่างจาก advice() (ที่ตอบสั้น ๆ ต่อท้ายสรุปเดือน) ตรงที่ตอบเป็นข้อความเดี่ยว ๆ
// ครบทั้ง breakdown 3 หมวดที่ใช้เงินเยอะสุด + สัดส่วน % ของรายจ่ายทั้งเดือน ให้เห็นภาพว่า "ใช้เงินกับอะไรเยอะสุด" จริง ๆ
function spendingAnalysis(monthTransactions) {
  const expenses = monthTransactions.filter((tx) => tx.type === "expense");
  if (expenses.length === 0) return "📊 วิเคราะห์รายจ่ายเดือนนี้\n\nยังไม่มีรายการรายจ่ายเดือนนี้เลย ลองพิมพ์รายการดูนะ เช่น กาแฟ 60";
  const t = totals(monthTransactions);
  const groups = expenses.reduce((out, tx) => ({ ...out, [tx.category]: (out[tx.category] ?? 0) + tx.amount }), {});
  const ranked = Object.entries(groups).sort((a, b) => b[1] - a[1]);
  const top = ranked.slice(0, 3);
  const lines = top.map(([category, value], i) => {
    const pct = t.expense > 0 ? Math.round((value / t.expense) * 100) : 0;
    const medal = ["🥇", "🥈", "🥉"][i];
    return `${medal} ${category}: ${money(value)} บาท (${pct}%)`;
  });
  const [topCategory, topValue] = ranked[0];
  const topPct = t.expense > 0 ? Math.round((topValue / t.expense) * 100) : 0;
  const tip = topPct >= 40
    ? `\n\nหมวด${topCategory}กินสัดส่วนรายจ่ายไปเกือบครึ่งเดือนนี้ ลองตั้งวงเงินหมวดนี้ไว้ดูนะ`
    : `\n\nลองตั้งวงเงินหมวด${topCategory}ไว้ดูนะ จะได้คุมง่ายขึ้น`;
  return `📊 วิเคราะห์รายจ่ายเดือนนี้\nรวมรายจ่าย: ${money(t.expense)} บาท จาก ${expenses.length} รายการ\n\nใช้เงินเยอะสุด 3 อันดับ:\n${lines.join("\n")}${tip}`;
}
function signatureValid(raw, signature) { const expected = crypto.createHmac("sha256", process.env.LINE_CHANNEL_SECRET).update(raw).digest("base64"); return Boolean(signature) && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected)); }
async function line(endpoint, body) { const r = await fetch(`https://api.line.me/v2/bot/message/${endpoint}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` }, body: JSON.stringify(body) }); if (!r.ok) { const detail = await r.text().catch(() => ""); throw new Error(`LINE ${endpoint}: ${r.status} ${detail}`); } }
// แสดง "..." กำลังพิมพ์ในแชท ระหว่างรอ AI อ่านสลิป — ใช้ได้เฉพาะแชท 1:1 เท่านั้น (LINE ไม่รองรับในกลุ่ม/ห้อง)
// จะหายไปเองตอนบอทตอบกลับ (reply) หรือหมดเวลาตาม loadingSeconds แล้วแต่ว่าอันไหนถึงก่อน จึงไม่ต้องมีฟังก์ชันหยุดแยก
// ยิงแบบ fire-and-forget เสมอ (ไม่ await ตรง call site) เพราะแค่พลาดแล้วไม่มี loading โชว์ ไม่ควรทำให้ทั้ง flow ล้ม
async function startLoadingAnimation(chatId, loadingSeconds = 20) {
  try {
    const r = await fetch("https://api.line.me/v2/bot/chat/loading/start", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` },
      body: JSON.stringify({ chatId, loadingSeconds }),
    });
    if (!r.ok) console.warn(`LINE loading animation failed: ${r.status}`);
  } catch (error) { console.warn("LINE loading animation failed:", error.message); }
}
async function replyMessages(token, messages) { return line("reply", { replyToken: token, messages }); }
async function reply(token, text) { return replyMessages(token, [{ type: "text", text: text.slice(0, 4900) }]); }
async function push(to, message) { const messages = typeof message === "string" ? [{ type: "text", text: message.slice(0, 4900) }] : [message]; return line("push", { to, messages }); }
function qrImageMessage(url) { return { type: "image", originalContentUrl: url, previewImageUrl: url }; }

// ชุดธีมสีของการ์ด "จดสำเร็จ" — ปรับได้จากหน้าตั้งค่า (ดู /api/confirm-message-prefs), ค่า default คือ "pink" (สีเดิมของการ์ดก่อนมีฟีเจอร์นี้)
// accent = สีหลัก (แท็กประเภท/ตัวเลขเงิน/แถบงบ), accentSoft = พื้นหลังแท็กหมวดหมู่, accentDeep = สีแถบงบตอนเกินงบ, cream = พื้นหลังการ์ด
// พื้นหลังการ์ด (cream) ใช้สีเดียวกันทุกธีมเสมอ — เปลี่ยนธีมมีผลแค่สีข้อความ/แท็ก/ปุ่ม (accent, accentSoft, accentDeep) เท่านั้น
// ไม่แตะพื้นหลัง เพื่อให้การ์ดยังคงอ่านง่ายสม่ำเสมอไม่ว่าจะเลือกธีมไหน (เดิมแต่ละธีมมี cream เป็นสีของตัวเอง ทำให้พื้นหลังเปลี่ยนเฉด
// เล็กน้อยตามธีมไปด้วย ซึ่งไม่ใช่พฤติกรรมที่ต้องการ)
const CARD_CREAM = "#FBF3EC";
const CONFIRM_MESSAGE_THEMES = {
  pink: { accent: "#D23283", accentSoft: "#FCE4EF", accentDeep: "#B0225F", cream: CARD_CREAM },
  green: { accent: "#4B6A58", accentSoft: "#E7EFE8", accentDeep: "#33493C", cream: CARD_CREAM },
  brown: { accent: "#8A5A3B", accentSoft: "#F1E4D8", accentDeep: "#623F29", cream: CARD_CREAM },
  gold: { accent: "#A6772E", accentSoft: "#F5ECD9", accentDeep: "#7A5820", cream: CARD_CREAM },
  purple: { accent: "#7B5AA6", accentSoft: "#EAE3F5", accentDeep: "#5A3F80", cream: CARD_CREAM },
  orange: { accent: "#D2662E", accentSoft: "#FCE6D8", accentDeep: "#A8501F", cream: CARD_CREAM }
};
function confirmMessageTheme(name) { return CONFIRM_MESSAGE_THEMES[name] ?? CONFIRM_MESSAGE_THEMES.pink; }

// การ์ด Flex Message แสดงผลตอนจดรายการสำเร็จ (แทนข้อความ text ธรรมดา)
// tx: รายการที่เพิ่งบันทึก, opts.budget: { limit, spent } หมวดนี้ในเดือนนี้ (ถ้ามีตั้งงบไว้), opts.dashboardUrl: ลิงก์แก้ไขผ่านเว็บ, opts.userId: เจ้าของบัญชี (ใช้ผูกปุ่มลบ)
// opts.prefs: confirmMessagePrefs ของ user (ดู defaultConfirmMessagePrefs) — คุมว่าจะโชว์แถบงบ/ชื่อผู้จด/ปุ่มแก้ไข/ปุ่มลบ และธีมสีไหน
// ไม่ส่ง opts.prefs มา = fallback เป็นค่า default ทั้งหมด (พฤติกรรมเดิมก่อนมีฟีเจอร์นี้ ไม่กระทบ user เก่า)
function txFlexMessage(tx, opts = {}) {
  const isIncome = tx.type === "income";
  const typeLabel = isIncome ? "รายรับ" : "รายจ่าย";
  const prefs = { ...defaultConfirmMessagePrefs(), ...(opts.prefs ?? {}) };
  const { accent: pink, accentSoft: pinkSoft, accentDeep: pinkDeep, cream } = confirmMessageTheme(prefs.theme);
  const { budget, dashboardUrl, userId } = opts;

  const bodyContents = [
    // แถวแท็ก: ประเภท + หมวดหมู่ (พื้นชมพู ตัวอักษรขาว) — กล่องสีพื้นหลังต้องอยู่บน box ไม่ใช่ text โดยตรง
    {
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      contents: [
        {
          type: "box",
          layout: "vertical",
          backgroundColor: pink,
          cornerRadius: "12px",
          paddingAll: "6px",
          paddingStart: "10px",
          paddingEnd: "10px",
          flex: 0,
          contents: [
            { type: "text", text: typeLabel, size: "xs", weight: "bold", color: "#FFFFFF", align: "center", gravity: "center" }
          ]
        },
        {
          type: "box",
          layout: "vertical",
          backgroundColor: pinkSoft,
          cornerRadius: "12px",
          paddingAll: "6px",
          paddingStart: "10px",
          paddingEnd: "10px",
          flex: 0,
          contents: [
            { type: "text", text: tx.category, size: "xs", weight: "bold", color: pink, align: "center", gravity: "center" }
          ]
        },
        { type: "filler" }
      ]
    },
    // ชื่อรายการ
    { type: "text", text: tx.description || typeLabel, size: "md", weight: "bold", color: "#3A3540", margin: "md", wrap: true },
    (prefs.showAuthorName && tx.authorName) ? { type: "text", text: `ผู้จด: ${tx.authorName}`, size: "xs", color: "#9B94A0", margin: "xs" } : null,
    { type: "separator", margin: "lg", color: "#EFE3D8" },
    // จำนวนเงินตัวใหญ่สีชมพู
    {
      type: "box",
      layout: "vertical",
      margin: "lg",
      contents: [
        { type: "text", text: "จำนวนเงิน", size: "xs", color: "#9B94A0" },
        { type: "text", text: `${isIncome ? "+" : "-"}${money(tx.amount)} บาท`, size: "xxl", weight: "bold", color: pink, margin: "xs" }
      ]
    }
  ].filter(Boolean);

  // แถบ progress bar เทียบยอดรวม (หมวดนี้/เดือนนี้) กับงบที่ตั้งไว้ — แสดงเฉพาะรายจ่ายที่มีการตั้งงบหมวดนี้ และเปิด showBudgetBar ไว้
  if (prefs.showBudgetBar && !isIncome && budget && budget.limit > 0) {
    const ratio = Math.min(budget.spent / budget.limit, 1);
    const overBudget = budget.spent > budget.limit;
    bodyContents.push(
      { type: "separator", margin: "lg", color: "#EFE3D8" },
      {
        type: "box",
        layout: "vertical",
        margin: "lg",
        spacing: "xs",
        contents: [
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: `งบ${tx.category}เดือนนี้`, size: "xs", color: "#9B94A0", flex: 1 },
              { type: "text", text: `${money(budget.spent)} / ${money(budget.limit)} บาท`, size: "xs", color: overBudget ? pink : "#9B94A0", align: "end" }
            ]
          },
          {
            type: "box",
            layout: "horizontal",
            height: "8px",
            cornerRadius: "4px",
            contents: [
              { type: "box", layout: "vertical", flex: Math.max(Math.round(ratio * 100), 4), backgroundColor: overBudget ? pinkDeep : pink, contents: [] },
              { type: "box", layout: "vertical", flex: Math.max(100 - Math.round(ratio * 100), 0), backgroundColor: "#F1E7DC", contents: [] }
            ]
          },
          overBudget ? { type: "text", text: "เกินงบที่ตั้งไว้แล้วนะ", size: "xxs", color: pinkDeep, margin: "xs" } : null
        ].filter(Boolean)
      }
    );
  }

  const footerButtons = [];
  if (prefs.showEditButton && dashboardUrl) {
    footerButtons.push({ type: "button", style: "secondary", height: "sm", color: "#F1E7DC", action: { type: "uri", label: "แก้ไข", uri: dashboardUrl } });
  }
  // ปุ่ม "ลบ": ยิง postback กลับมาให้บอทลบรายการนี้ทันที (ไม่เปิดเว็บ, ไม่ถามยืนยันซ้ำ)
  if (prefs.showDeleteButton && userId && tx.id) {
    // displayText เว้นว่างไว้ตั้งใจ: กันไม่ให้มีข้อความ "ลบรายการนี้" เด้งขึ้นฝั่งเราเองตอนกด (จะรกแชท)
    footerButtons.push({ type: "button", style: "secondary", height: "sm", color: pinkSoft, action: { type: "postback", label: "ลบ", data: `delete_tx=${tx.id}&u=${encodeURIComponent(userId)}`, displayText: "\u200b" } });
  }

  return {
    type: "flex",
    altText: `จดสำเร็จ: ${tx.description || typeLabel} ${money(tx.amount)} บาท`,
    contents: {
      type: "bubble",
      size: "kilo",
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: cream,
        paddingAll: "20px",
        contents: [
          { type: "text", text: "จดสำเร็จ ✅", size: "lg", weight: "bold", color: "#3A3540" },
          { type: "box", layout: "vertical", margin: "md", spacing: "sm", contents: bodyContents }
        ]
      },
      footer: footerButtons.length
        ? { type: "box", layout: "horizontal", spacing: "sm", paddingAll: "12px", backgroundColor: cream, contents: footerButtons }
        : undefined
    }
  };
}
// การ์ด Flex Message ถามยืนยันประเภท "รายรับ/รายจ่าย" หลังอ่านสลิปเสร็จ — ยังไม่บันทึกจริงจนกว่าจะกดปุ่ม
// receipt: { merchant, amount } จาก readReceipt, meta: { authorId, theme } (theme มีเฉพาะตอนผู้เป็น Premium ตั้งธีมไว้ที่หน้า confirm-message)
// ข้อมูลที่ต้องใช้ต่อถูกเข้ารหัสไว้ใน postback data ตรง ๆ (ไม่ผ่าน session ฝั่งเซิร์ฟเวอร์) เพราะเป็นข้อมูลเล็กและอายุสั้น
function receiptConfirmFlexMessage(receipt, meta = {}) {
  const { accent: pink, cream } = confirmMessageTheme(meta.theme);
  const merchant = String(receipt.merchant ?? "อื่น ๆ").slice(0, 60); // ใช้ตัวเต็มแค่ตอนแสดงผลในการ์ด
  // LINE postback data จำกัดไม่เกิน 300 ตัวอักษร ภาษาไทย 1 ตัวอักษร URL-encode แล้วกินพื้นที่ ~9 ไบต์
  // ตัด merchant เหลือ 15 ตัวในพารามิเตอร์ m (คนละตัวกับ merchant ด้านบนที่ใช้แสดงผล) กันเกิน limit ตอนรวมกับ slip_step/aid/c (เพิ่มมาใหม่)
  const payloadMerchant = merchant.slice(0, 15);
  // "รายจ่าย" ไม่บันทึกทันทีอีกต่อไป -> ไปที่ slip_step=category ก่อน (ดู categoryPickerFlexMessage) ให้เลือกหมวดก่อนค่อยบันทึกจริง
  // "รายรับ" ยังบันทึกทันทีเหมือนเดิม เพราะรายรับไม่มีแนวคิดเรื่องหมวดหมู่ในระบบนี้ (category ถูกตั้งเป็น "รายรับ" คงที่เสมอ)
  const payload = (step, type) => `slip_step=${step}&slip_type=${type}&m=${encodeURIComponent(payloadMerchant)}&a=${receipt.amount}${meta.authorId ? `&aid=${meta.authorId}` : ""}`;
  return {
    type: "flex",
    altText: `อ่านสลิปได้ ${money(receipt.amount)} บาท — เป็นรายรับหรือรายจ่าย?`,
    contents: {
      type: "bubble",
      size: "kilo",
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: cream,
        paddingAll: "20px",
        contents: [
          { type: "text", text: "อ่านสลิปสำเร็จ 🧾", size: "lg", weight: "bold", color: "#3A3540" },
          { type: "text", text: merchant, size: "md", weight: "bold", color: "#3A3540", margin: "md", wrap: true },
          { type: "text", text: `${money(receipt.amount)} บาท`, size: "xxl", weight: "bold", color: pink, margin: "xs" },
          { type: "separator", margin: "lg", color: "#EFE3D8" },
          { type: "text", text: "รายการนี้เป็นรายรับหรือรายจ่าย?", size: "sm", color: "#9B94A0", margin: "lg" }
        ]
      },
      footer: {
        type: "box",
        layout: "horizontal",
        spacing: "sm",
        paddingAll: "12px",
        backgroundColor: cream,
        contents: [
          { type: "button", style: "primary", height: "sm", color: pink, action: { type: "postback", label: "รายจ่าย", data: payload("category", "expense"), displayText: "รายจ่าย" } },
          { type: "button", style: "secondary", height: "sm", color: "#F1E7DC", action: { type: "postback", label: "รายรับ", data: payload("save", "income"), displayText: "รายรับ" } }
        ]
      }
    }
  };
}
// การ์ดเลือกหมวดหมู่ — โผล่หลังกดปุ่ม "รายจ่าย" บนการ์ดยืนยันสลิป (ก่อนหน้านี้กดปุ่ม "รายจ่าย" แล้วบันทึกเลย
// ให้ categoryFor()/enrichWithAi ตัดสินหมวดเอาเองทั้งหมด ตอนนี้เปิดให้ผู้ใช้เลือกเองก่อนได้ ลดโอกาสตกไปเป็น "อื่น ๆ" ผิด ๆ)
// เลือก "ให้ยายเลือกให้" ได้ ถ้าไม่อยากเลือกเอง -> ทำงานเหมือนพฤติกรรมเดิมทุกอย่าง (keyword match + AI ช่วยตัดสินตอน "อื่น ๆ")
function categoryPickerFlexMessage(merchant, amount, meta = {}) {
  const { accent: pink, cream } = confirmMessageTheme(meta.categoryTheme);
  const displayMerchant = String(merchant ?? "อื่น ๆ").slice(0, 60); // ใช้ตัวเต็มแค่ตอนแสดงผลในการ์ด
  // ตัด merchant ให้สั้นลงเหลือ 15 ตัวอักษรตอนใส่ใน postback data เท่านั้น (คนละตัวกับ displayMerchant ด้านบน, เท่ากับ limit ที่ใช้ใน receiptConfirmFlexMessage)
  // เพราะภาษาไทย 1 ตัวอักษร URL-encode แล้วกินพื้นที่ ~9 ไบต์ ถ้าปล่อยยาวเกินไปรวมกับ slip_step/c/aid จะเกิน 300 ตัวอักษรที่ LINE postback data รับได้
  const payloadMerchant = String(merchant ?? "อื่น ๆ").slice(0, 15);
  const payload = (category) => `slip_step=save&slip_type=expense&m=${encodeURIComponent(payloadMerchant)}&a=${amount}&c=${encodeURIComponent(category)}${meta.authorId ? `&aid=${meta.authorId}` : ""}`;
  const categoryLabels = Object.keys(CATEGORIES).filter((c) => c !== "อื่น ๆ"); // "อื่น ๆ" ไม่ต้องมีปุ่มเฉพาะ ใช้ปุ่ม "ให้ยายเลือกให้" แทน (ครอบคลุมเคสนี้อยู่แล้ว)
  const categoryButtons = categoryLabels.map((label) => ({
    type: "button", style: "secondary", height: "sm", color: "#F1E7DC",
    action: { type: "postback", label, data: payload(label), displayText: label }
  }));
  return {
    type: "flex",
    altText: `${displayMerchant} ${money(amount)} บาท — เลือกหมวดหมู่รายจ่าย`,
    contents: {
      type: "bubble",
      size: "kilo",
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: cream,
        paddingAll: "20px",
        contents: [
          { type: "text", text: displayMerchant, size: "md", weight: "bold", color: "#3A3540", wrap: true },
          { type: "text", text: `${money(amount)} บาท`, size: "xl", weight: "bold", color: pink, margin: "xs" },
          { type: "separator", margin: "lg", color: "#EFE3D8" },
          { type: "text", text: "รายจ่ายนี้เป็นหมวดไหน?", size: "sm", color: "#9B94A0", margin: "lg" },
          {
            type: "box", layout: "vertical", spacing: "sm", margin: "md",
            contents: [
              // จัดปุ่มเป็นแถวละ 2 ปุ่ม อ่านง่ายกว่าเรียงแนวตั้งยาว ๆ ทีละปุ่ม
              ...Array.from({ length: Math.ceil(categoryButtons.length / 2) }, (_, i) => ({
                type: "box", layout: "horizontal", spacing: "sm",
                contents: categoryButtons.slice(i * 2, i * 2 + 2)
              }))
            ]
          }
        ]
      },
      // ปุ่ม "ให้ยายเลือกให้" ปิดได้จาก confirmMessagePrefs.showAiPickButton (ดู confirmMessagePrefsInput) — คนที่อยากบังคับตัวเองเลือกหมวดเองทุกครั้งจะได้ไม่เผลอกดข้าม
      // ถ้าปิดไว้และไม่มีปุ่มหมวดไหนเข้าเกณฑ์เลย ก็จะไม่มี footer เลย (การ์ดยังใช้งานได้ปกติ แค่ไม่มีทางลัด)
      ...(meta.showAiPickButton === false ? {} : {
        footer: {
          type: "box", layout: "vertical", paddingAll: "12px", backgroundColor: cream,
          contents: [
            { type: "button", style: "primary", height: "sm", color: pink, action: { type: "postback", label: "ให้ยายเลือกให้ 👵", data: payload(""), displayText: "ให้ยายเลือกให้" } }
          ]
        }
      })
    }
  };
}
// สร้างและบันทึกรายการจากสลิปที่ยืนยันประเภทแล้ว (เรียกจาก postback handler)
// merchant/amount มาจาก postback data ที่ผู้ใช้กดยืนยัน, type คือ "income" | "expense"
// category: ถ้าผู้ใช้เลือกเองจาก categoryPickerFlexMessage จะส่งมาตรงนี้ ถ้าไม่ส่งมา (undefined/"") ให้ categoryFor()/enrichWithAi ตัดสินเองเหมือนเดิม
async function saveConfirmedSlipTx({ userId, type, merchant, amount, category, authorId, isGroupChat }) {
  const user = await getUser(userId);
  const resolvedCategory = type === "income" ? "รายรับ" : (category || categoryFor(merchant));
  let tx = { id: crypto.randomUUID(), type, category: resolvedCategory, description: merchant, amount, createdAt: new Date().toISOString() };
  // ถ้าผู้ใช้เลือกหมวดเองแล้ว ไม่ต้องให้ AI มาเดาซ้ำทับ (เฉพาะตอนยังเป็น "อื่น ๆ" หรือไม่ได้เลือกมาเท่านั้นถึงให้ AI ช่วย)
  if (type === "expense" && tx.category === "อื่น ๆ") tx = await enrichWithAi(tx, merchant, undefined, userId);
  if (isGroupChat) tx = { ...tx, authorId, authorName: await getGroupMemberName(userId, authorId) };
  user.transactions.push(tx);
  await saveUser(userId, user);
  return { user, tx };
}
// การ์ดเลือกแผนสมัครพรีเมียม (รายเดือน/รายปี) — โผล่ตอนพิมพ์ "สมัครพรีเมียม" แทนที่จะสร้าง QR ทันทีแบบเดิม (เดิมขายได้แค่รายเดือน)
// ใช้ PLAN_CATALOG จาก paymentSessions.js เป็นแหล่งราคาเดียว ไม่ hardcode ราคาซ้ำที่นี่ กันราคาไม่ตรงกันระหว่างการ์ดนี้กับตอนสร้าง session จริง
function planPickerFlexMessage(planCatalog) {
  const pink = "#7A2B3D";
  const cream = "#FBF3EC";
  return {
    type: "flex",
    altText: "เลือกแผนสมัคร Premium — รายเดือนหรือรายปี",
    contents: {
      type: "bubble",
      size: "kilo",
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: cream,
        paddingAll: "20px",
        contents: [
          { type: "text", text: "สมัคร Premium", size: "lg", weight: "bold", color: "#3A3540" },
          { type: "text", text: "เลือกรอบบิลที่สะดวก", size: "sm", color: "#9B94A0", margin: "xs" },
          { type: "separator", margin: "lg", color: "#EFE3D8" },
          {
            type: "box", layout: "vertical", margin: "lg", spacing: "sm",
            contents: [
              { type: "text", text: `รายเดือน ${money(planCatalog.MONTHLY.amount)} บาท/เดือน`, size: "sm", color: "#3A3540" },
              { type: "text", text: `รายปี ${money(planCatalog.YEARLY.amount)} บาท/ปี (เฉลี่ย ~${money(Math.round(planCatalog.YEARLY.amount / 12))} บาท/เดือน คุ้มกว่า)`, size: "sm", color: "#3A3540" }
            ]
          }
        ]
      },
      footer: {
        type: "box", layout: "horizontal", spacing: "sm", paddingAll: "12px", backgroundColor: cream,
        contents: [
          { type: "button", style: "secondary", height: "sm", color: "#F1E7DC", action: { type: "postback", label: "รายเดือน", data: "pn_plan=MONTHLY", displayText: "รายเดือน" } },
          { type: "button", style: "primary", height: "sm", color: pink, action: { type: "postback", label: "รายปี (คุ้มกว่า)", data: "pn_plan=YEARLY", displayText: "รายปี" } }
        ]
      }
    }
  };
}
// การ์ด Flex Message สำหรับคำสั่ง "เว็บ" — สรุปยอดเดือนนี้แบบย่อ + ปุ่มใหญ่กดเข้าแดชบอร์ด
// แทนที่ข้อความ text ธรรมดา + ลิงก์ยาว ๆ แบบเดิม ให้ธีมตรงกับ txFlexMessage/receiptConfirmFlexMessage
// user.confirmMessagePrefs.theme ใช้ธีมเดียวกับการ์ด "จดสำเร็จ" ทุกครั้ง ไม่ต้องตั้งแยก ให้ทุกการ์ดที่ยายจันทร์ส่งดูเป็นชุดเดียวกัน
function dashboardFlexMessage(user, { isGroupChat, dashboardUrl } = {}) {
  const { accent: pink, cream } = confirmMessageTheme(user?.confirmMessagePrefs?.theme);
  const gold = "#C79A46";
  const prefs = { ...defaultConfirmMessagePrefs(), ...(user?.confirmMessagePrefs ?? {}) };
  const month = user.transactions.filter((tx) => sameMonth(tx.createdAt));
  const t = totals(month);
  const balance = t.income - t.expense;
  const ratio = t.income > 0 ? Math.min(t.expense / t.income, 1) : (t.expense > 0 ? 1 : 0);
  const overspending = t.income > 0 && t.expense > t.income;
  const scopeLabel = isGroupChat ? "กองกลางของกลุ่มนี้" : "ของคุณเดือนนี้";

  return {
    type: "flex",
    altText: "เปิดแดชบอร์ด 📊 ดูสรุปบัญชีแบบเต็มรูปแบบได้ที่เว็บ",
    contents: {
      type: "bubble",
      size: "kilo",
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: cream,
        paddingAll: "20px",
        contents: [
          // หัวการ์ด: ไอคอนดวงตรา + ชื่อ
          {
            type: "box",
            layout: "horizontal",
            spacing: "sm",
            contents: [
              {
                type: "box", layout: "vertical", width: "34px", height: "34px", cornerRadius: "17px",
                backgroundColor: pink, justifyContent: "center", alignItems: "center",
                contents: [{ type: "text", text: "จ", size: "sm", weight: "bold", color: "#FFFFFF", align: "center", gravity: "center" }]
              },
              {
                type: "box", layout: "vertical", flex: 1, justifyContent: "center",
                contents: [
                  { type: "text", text: "แดชบอร์ด", size: "lg", weight: "bold", color: "#3A3540" },
                  { type: "text", text: scopeLabel, size: "xxs", color: "#9B94A0" }
                ]
              }
            ]
          },
          { type: "separator", margin: "lg", color: "#EFE3D8" },
          // สรุปรายรับ/รายจ่าย/คงเหลือ แบบย่อ — ปิดได้จาก confirmMessagePrefs.dashboardShowSummary
          ...(prefs.dashboardShowSummary ? [{
            type: "box",
            layout: "horizontal",
            margin: "lg",
            contents: [
              { type: "box", layout: "vertical", flex: 1, contents: [
                { type: "text", text: "รายรับ", size: "xxs", color: "#9B94A0" },
                { type: "text", text: money(t.income), size: "md", weight: "bold", color: "#4B7A63", margin: "xs" }
              ] },
              { type: "box", layout: "vertical", flex: 1, contents: [
                { type: "text", text: "รายจ่าย", size: "xxs", color: "#9B94A0", align: "center" },
                { type: "text", text: money(t.expense), size: "md", weight: "bold", color: pink, align: "center", margin: "xs" }
              ] },
              { type: "box", layout: "vertical", flex: 1, contents: [
                { type: "text", text: "คงเหลือ", size: "xxs", color: "#9B94A0", align: "end" },
                { type: "text", text: money(balance), size: "md", weight: "bold", color: "#3A3540", align: "end", margin: "xs" }
              ] }
            ]
          }] : []),
          // แถบสัดส่วนรายจ่ายเทียบรายรับเดือนนี้ (เส้นบาง ๆ โทนทอง) — ปิดได้จาก confirmMessagePrefs.dashboardShowRatioBar
          ...(prefs.dashboardShowRatioBar ? [
            {
              type: "box", layout: "horizontal", height: "6px", cornerRadius: "3px", margin: "md",
              contents: [
                { type: "box", layout: "vertical", flex: Math.max(Math.round(ratio * 100), ratio > 0 ? 3 : 0), backgroundColor: overspending ? pink : gold, contents: [] },
                { type: "box", layout: "vertical", flex: Math.max(100 - Math.round(ratio * 100), 0), backgroundColor: "#F1E7DC", contents: [] }
              ]
            },
            { type: "text", text: overspending ? "เดือนนี้ใช้เกินรายรับแล้วนะ" : `ใช้ไป ${Math.round(ratio * 100)}% ของรายรับเดือนนี้`, size: "xxs", color: overspending ? pink : "#9B94A0", margin: "sm" }
          ] : []),
          { type: "separator", margin: "lg", color: "#EFE3D8" },
          // ข้อความคำแนะนำท้ายการ์ด — ปิดได้จาก confirmMessagePrefs.dashboardShowTip
          ...(prefs.dashboardShowTip ? [{ type: "text", text: "เปิดเว็บดูกราฟ ประวัติย้อนหลัง และตั้งงบประมาณแบบเต็ม ๆ ได้เลย", size: "xs", color: "#9B94A0", margin: "lg", wrap: true }] : [])
        ]
      },
      footer: dashboardUrl
        ? {
            type: "box", layout: "vertical", paddingAll: "12px", backgroundColor: cream,
            contents: [
              // ข้อความปุ่มตั้งเองได้จาก confirmMessagePrefs.dashboardCtaLabel (ค่าเริ่มต้น "เปิดแดชบอร์ด")
              { type: "button", style: "primary", height: "sm", color: pink, action: { type: "uri", label: prefs.dashboardCtaLabel || "เปิดแดชบอร์ด", uri: dashboardUrl } }
            ]
          }
        : {
            type: "box", layout: "vertical", paddingAll: "12px", backgroundColor: cream,
            contents: [{ type: "text", text: "ยังไม่ได้ตั้งค่า PUBLIC_BASE_URL สำหรับแดชบอร์ด", size: "xs", color: "#9B94A0", wrap: true }]
          }
    }
  };
}
// การ์ดต้อนรับตอนบอทถูกเชิญเข้ากลุ่ม/ห้อง (ใช้ธีมเดียวกับ dashboardFlexMessage — ครีม/ชมพู + ตรา "จ")
// ต้องมีใครยืนยันเป็น "เจ้าของ" ภายใน CONFIRM_WINDOW_MINUTES ไม่งั้นบอทออกจากกลุ่มเอง (ดู housekeeping cron ด้านบน)
// การ์ดต้อนรับตอนผู้ใช้แอดบอทเป็นเพื่อนใหม่ (1-1 chat) — คนละ flow กับ groupWelcomeFlexMessage ด้านล่าง (นั่นคือตอนถูกเชิญเข้ากลุ่ม)
// ในแชทเดี่ยวไม่ต้องมี "/บอท" นำหน้าคำสั่ง (จำกัดเฉพาะในกลุ่มเท่านั้น ดู BOT_PREFIX ด้านบน) เลยตัวอย่างคำสั่งในการ์ดนี้จะพิมพ์สั้น ๆ ได้เลย
function followWelcomeFlexMessage() {
  const pink = "#D23283", cream = "#FBF3EC";
  return {
    type: "flex",
    altText: `สวัสดีค่า ยายจันทร์มาแล้ว 👵 พิมพ์ "กาแฟ 60" เพื่อจดรายจ่ายแรกได้เลยนะ`,
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", paddingAll: "20px", backgroundColor: cream,
        contents: [
          {
            type: "box", layout: "horizontal", alignItems: "center", spacing: "md",
            contents: [
              { type: "box", layout: "vertical", width: "44px", height: "44px", cornerRadius: "22px", backgroundColor: pink, justifyContent: "center", alignItems: "center",
                contents: [{ type: "text", text: "จ", color: "#FFFFFF", weight: "bold", size: "lg", align: "center" }] },
              { type: "box", layout: "vertical", contents: [
                { type: "text", text: "สวัสดีค่า ยายจันทร์มาแล้ว 👵", weight: "bold", size: "md", color: "#2B2320", wrap: true },
                { type: "text", text: "สมุดบัญชีที่จดง่ายในแชท", size: "xxs", color: "#9B94A0" }
              ] }
            ]
          },
          { type: "separator", margin: "lg", color: "#EFE3D8" },
          { type: "text", text: "ยายช่วยจดรายรับ-รายจ่ายให้หลานได้เลย พิมพ์เป็นประโยคธรรมดา ยายเข้าใจเอง", size: "xs", color: "#5B5450", margin: "lg", wrap: true },
          {
            type: "box", layout: "vertical", margin: "lg", paddingAll: "12px", cornerRadius: "12px", backgroundColor: "#FFFFFF",
            contents: [
              { type: "text", text: "ลองพิมพ์ดูสิ", size: "xxs", color: "#9B94A0" },
              { type: "text", text: "กาแฟ 60", weight: "bold", size: "sm", color: pink, margin: "xs" },
              { type: "text", text: "เงินเดือน 15000", weight: "bold", size: "sm", color: pink, margin: "xs" }
            ]
          },
          { type: "text", text: "ถามยายได้ด้วยนะ เช่น \"เดือนนี้ใช้จ่ายอะไรเยอะสุด\" ยายจะดึงรายการมาสรุปให้เลย", size: "xxs", color: "#9B94A0", margin: "md", wrap: true }
        ]
      }
    }
  };
}

function groupWelcomeFlexMessage() {
  const pink = "#D23283", cream = "#FBF3EC";
  return {
    type: "flex",
    altText: `สวัสดีค่า ยายจันทร์มาแล้ว 👵 พิมพ์ "/บอท ยืนยันเจ้าของ" ภายใน ${CONFIRM_WINDOW_MINUTES} นาที เพื่อเริ่มใช้งานในกลุ่มนี้`,
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", paddingAll: "20px", backgroundColor: cream,
        contents: [
          {
            type: "box", layout: "horizontal", alignItems: "center", spacing: "md",
            contents: [
              { type: "box", layout: "vertical", width: "44px", height: "44px", cornerRadius: "22px", backgroundColor: pink, justifyContent: "center", alignItems: "center",
                contents: [{ type: "text", text: "จ", color: "#FFFFFF", weight: "bold", size: "lg", align: "center" }] },
              { type: "box", layout: "vertical", contents: [
                { type: "text", text: "สวัสดีค่า ยายจันทร์มาแล้ว 👵", weight: "bold", size: "md", color: "#2B2320", wrap: true },
                { type: "text", text: "สมุดบัญชีกลุ่มที่จดง่ายในแชท", size: "xxs", color: "#9B94A0" }
              ] }
            ]
          },
          { type: "separator", margin: "lg", color: "#EFE3D8" },
          { type: "text", text: "ฟีเจอร์นี้ใช้ได้เฉพาะกลุ่มที่มีสมาชิก Premium เชิญเข้ามาเท่านั้นนะคะ", size: "xs", color: pink, weight: "bold", margin: "lg", wrap: true },
          { type: "text", text: `ถ้าคุณเป็น Premium อยู่แล้ว ต้องมีคนพิมพ์ยืนยันก่อน ถึงจะเริ่มจดบัญชีในกลุ่มนี้ได้ (ภายใน ${CONFIRM_WINDOW_MINUTES} นาที ไม่งั้นยายจันทร์ขอตัวออกจากกลุ่มก่อนนะคะ)`, size: "xs", color: "#5B5450", margin: "sm", wrap: true },
          {
            type: "box", layout: "vertical", margin: "lg", paddingAll: "12px", cornerRadius: "12px", backgroundColor: "#FFFFFF",
            contents: [
              { type: "text", text: "พิมพ์ในกลุ่มนี้เลย", size: "xxs", color: "#9B94A0" },
              { type: "text", text: "/บอท ยืนยันเจ้าของ", weight: "bold", size: "sm", color: pink, margin: "xs" }
            ]
          },
          { type: "text", text: "หลังยืนยันแล้ว ทุกคำสั่งในกลุ่มต้องขึ้นต้นด้วย \"/บอท\" เสมอ เช่น /บอท กาแฟ 60", size: "xxs", color: "#9B94A0", margin: "md", wrap: true }
        ]
      }
    }
  };
}
// การ์ดถามในกลุ่มตอน Premium ของเจ้าของกลุ่มหมดอายุแล้ว: ยังอยากให้ยายจันทร์อยู่ต่อไหม (ไม่มี deadline ตอบ)
// ระหว่างรอตอบ ฟีเจอร์ Premium ทั้งหมดใช้ไม่ได้แล้ว (isPremiumGroup เช็คสด ๆ) — ต้องมีคนตอบก่อนถึงจะกลับมาใช้ได้/บอทออกจากกลุ่ม
function reconfirmAskFlexMessage() {
  const pink = "#D23283", cream = "#FBF3EC";
  return {
    type: "flex",
    altText: "Premium ของกลุ่มนี้หมดอายุแล้ว ยังอยากให้ยายจันทร์อยู่ต่อไหมคะ? พิมพ์ \"/บอท ยืนยันต่อ\" (ต้องมี Premium) หรือ \"/บอท ยืนยันต่อ ไม่\"",
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", paddingAll: "20px", backgroundColor: cream,
        contents: [
          { type: "text", text: "Premium ของกลุ่มนี้หมดอายุแล้วนะคะ 🙏", weight: "bold", size: "md", color: "#2B2320", wrap: true },
          { type: "separator", margin: "lg", color: "#EFE3D8" },
          { type: "text", text: "ยังอยากให้ยายจันทร์อยู่ในกลุ่มนี้ต่อไหมคะ? ไม่รีบนะคะ ตอบได้ตลอดเวลา แต่ระหว่างนี้ฟีเจอร์ Premium ในกลุ่มจะใช้ไม่ได้ก่อน", size: "xs", color: "#5B5450", margin: "lg", wrap: true },
          {
            type: "box", layout: "vertical", margin: "lg", paddingAll: "12px", cornerRadius: "12px", backgroundColor: "#FFFFFF",
            contents: [
              { type: "text", text: "ถ้าอยากให้อยู่ต่อ (ต้องมีสมาชิก Premium ยืนยัน)", size: "xxs", color: "#9B94A0" },
              { type: "text", text: "/บอท ยืนยันต่อ", weight: "bold", size: "sm", color: pink, margin: "xs" },
              { type: "text", text: "ถ้าไม่ต้องการแล้ว", size: "xxs", color: "#9B94A0", margin: "md" },
              { type: "text", text: "/บอท ยืนยันต่อ ไม่", weight: "bold", size: "sm", color: "#7A2B3D", margin: "xs" }
            ]
          }
        ]
      }
    }
  };
}

// การ์ดยืนยันตอนบันทึกหนี้สำเร็จ (/บอท @ชื่อ ติดหนี้ ...)
function debtFlexMessage(debt, { debtorName, creditorName }) {
  const pink = "#D23283", cream = "#FBF3EC";
  const dueLine = debt.dueDate ? `กำหนดคืน: ${formatThaiDate(debt.dueDate)}` : "ไม่กำหนดวันคืน";
  return {
    type: "flex",
    altText: `บันทึกแล้ว: ${debtorName} ติดหนี้ ${creditorName} ${money(debt.amount)} บาท`,
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", paddingAll: "20px", backgroundColor: cream,
        contents: [
          { type: "text", text: "📒 บันทึกหนี้แล้ว", weight: "bold", size: "md", color: "#2B2320" },
          { type: "separator", margin: "md", color: "#EFE3D8" },
          { type: "text", text: `${debtorName} ติดหนี้ ${creditorName}`, size: "sm", color: "#5B5450", margin: "md", wrap: true },
          { type: "text", text: `${money(debt.amount)} บาท`, weight: "bold", size: "xl", color: pink, margin: "xs" },
          ...(debt.note ? [{ type: "text", text: debt.note, size: "xs", color: "#9B94A0", margin: "xs", wrap: true }] : []),
          { type: "text", text: dueLine, size: "xxs", color: "#9B94A0", margin: "md" }
        ]
      }
    }
  };
}

// การ์ดเตือนหนี้ครบกำหนดคืนแล้ว (ส่งเข้ากลุ่ม, cron รายวัน) — debtorName/creditorName resolve ล่วงหน้าแล้ว (ดู getGroupMemberName)
function debtDueFlexMessage(debt, { debtorName, creditorName }) {
  return {
    type: "flex",
    altText: `ครบกำหนดคืนแล้ว: ${money(debt.amount)} บาท`,
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", paddingAll: "20px", backgroundColor: "#FBF3EC",
        contents: [
          { type: "text", text: "⏰ ถึงกำหนดคืนเงินแล้วนะ", weight: "bold", size: "md", color: "#7A2B3D", wrap: true },
          { type: "separator", margin: "md", color: "#EFE3D8" },
          { type: "text", text: `${debtorName} ยังติดหนี้ ${creditorName} อยู่`, size: "sm", color: "#5B5450", margin: "md", wrap: true },
          { type: "text", text: `${money(debt.amount)} บาท`, weight: "bold", size: "xl", color: "#D23283", margin: "xs" },
          ...(debt.note ? [{ type: "text", text: debt.note, size: "xs", color: "#9B94A0", margin: "xs", wrap: true }] : [])
        ]
      }
    }
  };
}

// การ์ดแจ้งเตือนสั้น ๆ ทั่วไป (สำเร็จ/ผิดพลาด/แจ้งข้อมูล) แทนข้อความ text ล้วน — ใช้แทนที่ reply(token, "ข้อความยาว ๆ") เดิม
// tone: 'success' | 'error' | 'info' — คุมสีแถบด้านซ้ายกับไอคอนหัวการ์ดเท่านั้น เนื้อหายังเป็นข้อความปกติ ใส่ \n ได้ตามเดิม
function noticeFlexMessage(text, tone = "info") {
  const theme = {
    success: { icon: "✅", bar: "#4B6A58", altPrefix: "" },
    error: { icon: "⚠️", bar: "#7A2B3D", altPrefix: "" },
    info: { icon: "ℹ️", bar: "#D23283", altPrefix: "" },
  }[tone] ?? { icon: "ℹ️", bar: "#D23283" };
  return {
    type: "flex",
    altText: text.slice(0, 400),
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "horizontal", paddingAll: "16px", backgroundColor: "#FBF3EC",
        contents: [
          { type: "box", layout: "vertical", width: "4px", backgroundColor: theme.bar, cornerRadius: "2px", contents: [{ type: "filler" }] },
          { type: "box", layout: "vertical", paddingStart: "12px", spacing: "xs", contents: [
            { type: "text", text: theme.icon, size: "sm" },
            { type: "text", text: text.slice(0, 900), size: "sm", color: "#2B2320", wrap: true, margin: "xs" }
          ] }
        ]
      }
    }
  };
}

// การ์ดตอบปุ่ม "จดรายรับ/รายจ่าย" บน Rich Menu — โชว์ตัวอย่างพิมพ์ + ปุ่ม "จดเลย"
// ปุ่มใช้ action type "postback" (ไม่ใช่ "message") — postback ไม่แสดงข้อความอะไรในแชทฝั่งผู้ใช้เลย
// (ต่างจาก type "message" ที่กดแล้วข้อความจะโผล่ในแชทก่อนบอทตอบ) กดแล้วบอทจะได้รับ postback event
// แล้วตอบกลับด้วยการ์ดแนะนำวิธีพิมพ์ทันที (ดู "quicklog" handler ในบล็อก postback ด้านล่างของไฟล์นี้)
// ผลคือแชทดูครีน มีแต่ข้อความที่บอทตอบ ไม่มีข้อความ "จดเลย" ของฝั่งเราไปค้างอยู่
// หมายเหตุ: postback ไม่มี inputOption/fillInText เหมือน uri จึงไม่เปิดคีย์บอร์ดอัตโนมัติ ผู้ใช้ต้องพิมพ์เองต่อ
function quickLogFlexMessage({ isGroupChat } = {}) {
  const pink = "#D23283", cream = "#FBF3EC";
  const example1 = isGroupChat ? "/บอท ข้าวมันไก่ 50" : "ข้าวมันไก่ 50";
  const example2 = isGroupChat ? "/บอท เงินเดือน 20000" : "เงินเดือน 20000";
  return {
    type: "flex",
    altText: "พิมพ์บอกยายจันทร์ได้เลย เช่น ข้าวมันไก่ 50 หรือ เงินเดือน 20000",
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", paddingAll: "20px", backgroundColor: cream,
        contents: [
          {
            type: "box", layout: "horizontal", alignItems: "center", spacing: "md",
            contents: [
              { type: "box", layout: "vertical", width: "40px", height: "40px", cornerRadius: "20px", backgroundColor: pink, justifyContent: "center", alignItems: "center",
                contents: [{ type: "text", text: "👵", size: "md", align: "center" }] },
              { type: "box", layout: "vertical", flex: 1, contents: [
                { type: "text", text: "พิมพ์บอกยายได้เลย เช่น", weight: "bold", size: "sm", color: "#2B2320", wrap: true }
              ] }
            ]
          },
          {
            type: "box", layout: "vertical", margin: "lg", paddingAll: "12px", cornerRadius: "12px", backgroundColor: "#FFFFFF",
            contents: [
              { type: "text", text: `- ${example1}`, size: "sm", color: "#5B5450" },
              { type: "text", text: `- ${example2}`, size: "sm", color: "#5B5450", margin: "sm" }
            ]
          },
          { type: "text", text: "ยายจะจดและจัดประเภทให้อัตโนมัติค่ะ", size: "xs", color: "#9B94A0", margin: "lg", wrap: true }
        ]
      },
      footer: {
        type: "box", layout: "vertical", paddingAll: "12px", backgroundColor: cream,
        contents: [
          {
            type: "button", style: "primary", height: "sm", color: pink,
            action: {
              type: "postback",
              label: "จดเลย",
              data: `quicklog=1`,
              displayText: "\u200b" // zero-width space กัน LINE fallback ไปโชว์ label เป็นข้อความในแชท (เหมือนปุ่ม "ลบ" ด้านบน)
            }
          }
        ]
      }
    }
  };
}

function budgetProgressFor(user, tx) {
  if (tx.type !== "expense") return null;
  const limit = user.budgets?.[tx.category];
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const spent = user.transactions.filter((t) => t.type === "expense" && t.category === tx.category && sameMonth(t.createdAt)).reduce((sum, t) => sum + t.amount, 0);
  return { limit, spent };
}
function dashboardEditUrl(userId, page) {
  const base = process.env.PUBLIC_BASE_URL?.replace(/\/$/, "");
  if (!base) return null;
  const pageQuery = page ? `&page=${encodeURIComponent(page)}` : "";
  return `${base}/dashboard-gate?token=${perUserToken(userId)}&u=${encodeURIComponent(userId)}${pageQuery}`;
}
// ดึงชื่อโปรไฟล์ LINE ของ user 1:1 (คนละตัวกับ getGroupMemberName ด้านล่างซึ่งต้องมี groupId ด้วย)
// ใช้เทียบกับชื่อผู้โอนที่อ่านได้จากสลิป (ocrData.senderName) ตอนแจ้งผลใน MSG.verified/pendingReview ให้ผู้ใช้เห็นเองในแชทด้วย ไม่ต้องรอเช็คที่แอดมินอย่างเดียว
async function getLineDisplayName(userId) {
  try {
    const r = await fetch(`https://api.line.me/v2/bot/profile/${userId}`, { headers: { authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` } });
    if (!r.ok) return null;
    const profile = await r.json();
    return profile.displayName ?? null;
  } catch (error) { console.warn("LINE profile fetch failed:", error.message); return null; }
}
// เหมือน getLineDisplayName แต่คืนทั้งชื่อและรูปโปรไฟล์ ใช้แสดงที่หัวการ์ด "สรุป" ของ dashboard.html
// (แทนที่ชื่อบอทเดิม ให้ผู้ใช้เห็นว่ากำลังดูบัญชีของตัวเอง พร้อมแพ็กเกจที่ใช้อยู่)
async function getLineProfile(userId) {
  try {
    const r = await fetch(`https://api.line.me/v2/bot/profile/${userId}`, { headers: { authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` } });
    if (!r.ok) return null;
    const profile = await r.json();
    return { displayName: profile.displayName ?? null, pictureUrl: profile.pictureUrl ?? null };
  } catch (error) { console.warn("LINE profile fetch failed:", error.message); return null; }
}
// สรุปการใช้โทเค็น AI รายคน วันนี้/สัปดาห์นี้ เป็นข้อความ — ใช้ตอบคำสั่งแชท "แอดมิน" (หน้าเว็บแอดมินมีตารางแบบเต็มอยู่แล้วที่ /admin)
const TOKEN_SUMMARY_TOP_N = 15; // จำกัดจำนวนคนที่ดึงชื่อ LINE มาโชว์ กันข้อความยาวเกินไปและกัน rate limit ของ LINE profile API
async function buildTokenUsageSummaryText() {
  const [today, week] = await Promise.all([
    tokenUsageService.summarizeSince(startOfTodayBangkok()),
    tokenUsageService.summarizeSince(startOfWeekBangkok())
  ]);
  if (week.total <= 0) return "ยังไม่มีการใช้โทเค็น AI ในสัปดาห์นี้เลย";
  const todayByUser = new Map(today.rows.map((r) => [r.userId, r.tokens]));
  const top = week.rows.slice(0, TOKEN_SUMMARY_TOP_N);
  const lines = await Promise.all(top.map(async (row, i) => {
    const name = (await getLineDisplayName(row.userId).catch(() => null)) ?? `${row.userId.slice(0, 10)}...`;
    const todayTokens = todayByUser.get(row.userId) ?? 0;
    return `${i + 1}. ${name}\n   วันนี้: ${money(todayTokens)} | สัปดาห์นี้: ${money(row.tokens)}`;
  }));
  const moreCount = week.rows.length - top.length;
  const moreLine = moreCount > 0 ? `\n\n...และอีก ${moreCount} คน` : "";
  return `📊 สรุปการใช้โทเค็น AI\n\nรวมวันนี้: ${money(today.total)} โทเค็น\nรวมสัปดาห์นี้: ${money(week.total)} โทเค็น\n\nแยกรายคน (เรียงตามสัปดาห์นี้):\n${lines.join("\n")}${moreLine}`;
}
// ดึงชื่อสมาชิกกลุ่ม (ใช้แสดง "ใครจดอะไรบ้าง" ในกองกลาง) — ใช้ได้เฉพาะ userId ที่เคยส่งข้อความในกลุ่มนี้มาก่อน
// (ข้อจำกัดของ LINE: ดึงรายชื่อสมาชิกกลุ่มทั้งหมดล่วงหน้าไม่ได้ ต้องรู้ userId ก่อนถึงจะสอบถามโปรไฟล์ได้)
async function getGroupMemberName(groupId, userId) {
  try {
    const r = await fetch(`https://api.line.me/v2/bot/group/${groupId}/member/${userId}`, { headers: { authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` } });
    if (!r.ok) return null;
    const profile = await r.json();
    return profile.displayName ?? null;
  } catch (error) { console.warn("Group member profile fetch failed:", error.message); return null; }
}
// เรียกตอนไม่มีใครยืนยันเป็นเจ้าของกลุ่มทันเวลา หรือคนที่ยืนยันไม่ใช่ Premium
async function leaveGroup(groupId) {
  const r = await fetch(`https://api.line.me/v2/bot/group/${groupId}/leave`, { method: "POST", headers: { authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` } });
  if (!r.ok) throw new Error(`LINE leaveGroup: ${r.status}`);
}
function allowed(req) {
  const uid = req.query.u;
  if (!process.env.DASHBOARD_TOKEN || !uid) return false;
  const given = String(req.query.token ?? ""), expected = perUserToken(uid);
  if (given.length !== expected.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected)); } catch { return false; }
}
// จัดกลุ่ม transaction ทั้งหมดของ user ตามเดือน (key รูปแบบ YYYY-MM ตามเวลา Asia/Bangkok) เรียงใหม่ -> เก่า
// ใช้สำหรับ context ย้อนหลังของฟีเจอร์ Pro ใน askFinanceAi เท่านั้น
function groupTransactionsByMonth(transactions) {
  const byKey = new Map();
  for (const tx of transactions) {
    const p = parts(tx.createdAt);
    if (!p) continue;
    const key = `${p.year}-${p.month}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(tx);
  }
  return [...byKey.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
}
function monthLabel(key) { const [year, month] = key.split("-"); return `${month}/${year}`; }
async function askFinanceAi(user, question, isPremium = false, userId = null) {
  if (!ai || !process.env.OPENAI_MODEL) return null;
  try {
    const month = user.transactions.filter((tx) => sameMonth(tx.createdAt));
    const t = totals(month);
    const top = Object.entries(month.filter((tx) => tx.type === "expense").reduce((o, tx) => ({ ...o, [tx.category]: (o[tx.category] ?? 0) + tx.amount }), {})).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const budgetLines = Object.entries(user.budgets ?? {}).map(([category, amount]) => `${category}: งบ ${money(amount)} บาท`).join("\n") || "ยังไม่ได้ตั้งงบ";
    let context = `PRO_STATUS: ${isPremium ? "PREMIUM" : "FREE"}\n\nข้อมูลบัญชีเดือนนี้ของผู้ใช้คนนี้เท่านั้น (ห้ามอ้างอิงคนอื่น):\nรายรับ: ${money(t.income)} บาท\nรายจ่าย: ${money(t.expense)} บาท\nคงเหลือ: ${money(t.income - t.expense)} บาท\nหมวดที่ใช้จ่ายมากสุด: ${top.map(([category, value]) => `${category} ${money(value)} บาท`).join(", ") || "ยังไม่มีข้อมูล"}\nงบประมาณที่ตั้งไว้:\n${budgetLines}`;
    if (isPremium) {
      // Pro: แนบสรุปย้อนหลังทุกเดือนที่มีข้อมูลในระบบ (ไม่รวมเดือนนี้ที่แนบไปแล้วด้านบน) ให้โมเดลตอบคำถามข้ามเดือนได้
      const grouped = groupTransactionsByMonth(user.transactions).filter(([key]) => key !== `${parts().year}-${parts().month}`);
      const historyLines = grouped.map(([key, list]) => { const mt = totals(list); return `${monthLabel(key)}: รายรับ ${money(mt.income)} บาท รายจ่าย ${money(mt.expense)} บาท คงเหลือ ${money(mt.income - mt.expense)} บาท`; }).join("\n") || "ยังไม่มีข้อมูลเดือนก่อนหน้าในระบบ";
      context += `\n\nข้อมูลย้อนหลังรายเดือน (ใหม่ -> เก่า):\n${historyLines}`;
    }
    const completion = await ai.chat.completions.create({
      model: process.env.OPENAI_MODEL,
      temperature: 0.4,
      max_tokens: 120, // ลดจาก 200 — prompt ใหม่บังคับ "1-2 ประโยคสั้น ๆ" เข้มกว่าเดิม ตัด budget ช่วยกันโมเดลพูดยาวเกินและลดเวลาตอบ
      messages: [
        { role: "system", content: "คุณคือ \"ยายจันทร์\" ผู้ช่วยเรื่องเงิน กฎเหล็กที่ห้ามฝ่าฝืนเด็ดขาด:\n1) ตอบตรงคำถามที่ถามเท่านั้น ห้ามเบี่ยงประเด็น\n2) ห้ามเดา/แต่งตัวเลขเอง ใช้ได้เฉพาะตัวเลขที่มีอยู่จริงใน context ด้านล่างเท่านั้น\n3) ถ้า context มีบรรทัด \"PRO_STATUS: PREMIUM\" แปลว่าคนถามเป็น Pro จริง ห้ามพูดว่าเขาไม่ใช่ Pro หรือให้ไปสมัคร Pro เด็ดขาด ถ้ามีข้อมูลย้อนหลังใน context ให้ตอบตัวเลขนั้นตรง ๆ\n4) ถ้า context มีบรรทัด \"PRO_STATUS: FREE\" และคำถามถามถึงเดือนก่อน/ย้อนหลัง ให้ตอบสั้น ๆ ว่ามีให้แค่เดือนนี้ ชวนสมัคร Pro แบบสั้นประโยคเดียว\n\nโทนการพูด: กันเองแบบผู้ใหญ่ใจดีคุยกับคนสนิท ห้ามใช้ \"ครับ\", \"คะ\" เด็ดขาด ถ้าจะลงท้ายสุภาพใช้ \"ค่ะ\" เท่านั้น ปกติไม่ต้องลงท้ายด้วยคำสุภาพเลยก็ได้\n\nความยาว: ตอบ 1-2 ประโยคสั้น ๆ ตรงคำถามพอ ห้ามอธิบายเยิ่นเย้อ ห้ามพูดซ้ำคำถาม\n\nเนื้อหา: ให้คำปรึกษาการเงินส่วนบุคคลโดยอ้างอิงข้อมูลบัญชีที่ให้มา ห้ามแนะนำลงทุนเสี่ยงสูงหรือฟันธงกฎหมาย/ภาษี ให้แนะนำปรึกษาผู้เชี่ยวชาญแทน" },

        { role: "user", content: `${context}\n\nคำถามจากผู้ใช้: ${question}` }
      ]
    });
    if (completion.usage) tokenUsageService.record({ userId, feature: "ask", model: process.env.OPENAI_MODEL, usage: completion.usage }); // fire-and-forget เหมือน auditLog — ห้ามรอ/พังของจริง
    return completion.choices[0]?.message?.content?.trim() || null;
  } catch (error) { console.warn("AI answer failed:", error.message); return null; }
}
async function downloadLineImage(messageId) {
  const r = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, { headers: { authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` } });
  if (!r.ok) throw new Error(`LINE content: ${r.status}`);
  const buffer = Buffer.from(await r.arrayBuffer());
  // สกรีนช็อตจากมือถือ (โดยเฉพาะแชทที่มีข้อความยาว ๆ ติดมาด้วย) มักมีความละเอียดสูงมาก (>1080x2400)
  // ส่ง base64 ตรง ๆ แบบเดิมทำให้ payload ใหญ่เกินกว่าที่บาง VLM engine (เช่น self-hosted NVIDIA NIM) จะรับไหว
  // ผลคือได้ 500 เปล่า ๆ แทนที่จะ reject อย่างสุภาพ — ย่อขนาดให้พอเหมาะกับงานอ่านตัวเลข/ตัวหนังสือก่อนเสมอ
  const resized = await sharp(buffer)
    .rotate() // เคารพ EXIF orientation ของภาพจากมือถือ
    .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer();
  return { mime: "image/jpeg", base64: resized.toString("base64"), _rawBuffer: buffer };
}
// รูปย่อขนาดเล็กมาก (~500px, quality ต่ำ) สำหรับเก็บติดไปกับ transaction doc ใน Firestore เพื่อให้แอดมินดูสลิปจริงตอนตรวจสอบด้วยตา
// คนละตัวกับรูปที่ส่งให้ AI อ่าน (1600px/quality 82) — อันนั้นใหญ่เกินกว่าจะเก็บใน Firestore ได้ทุกครั้ง (limit 1MB ต่อ document รวมทุก field)
// ใช้เฉพาะตอนที่ AI อ่านชื่อผู้โอน/ผู้รับจากสลิปไม่ได้เท่านั้น (ดู lineHandlers.js handleSlipImage) เป็น fallback ให้แอดมินเช็คเอง ไม่ใช่ให้ AI อ่านซ้ำ
async function makeSlipThumbnail(rawBuffer) {
  try {
    const thumb = await sharp(rawBuffer)
      .rotate()
      .resize({ width: 500, height: 500, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 55 })
      .toBuffer();
    // เพดานกันเหนียว 350KB (ทางปฏิบัติแทบไม่ถึงด้วยขนาด/quality นี้ แต่ถ้าเป็นภาพซับซ้อนผิดปกติ ให้ข้ามไปเลยดีกว่าเก็บครึ่ง ๆ กลาง ๆ)
    if (thumb.length > 350_000) return null;
    return `data:image/jpeg;base64,${thumb.toString("base64")}`;
  } catch (error) { console.warn("Slip thumbnail generation failed:", error.message); return null; }
}
// เปลี่ยนมาใช้ NVIDIA NIM "nemotron-ocr-v2" (Image OCR NIM, /v1/ocr) แทน chat.completions ของ VLM ทั่วไป
// ต่างจากเดิม: ได้แค่ "ข้อความดิบ + ตำแหน่ง" ไม่เข้าใจว่าอันไหนคือชื่อร้าน/ยอดรวม — เดา merchant/amount เอาเองด้านล่าง
// (คนละ endpoint กับ readSlip ใน subscription/ocr.js แต่ใช้ logic คล้ายกัน)
const RECEIPT_OCR_ENDPOINT = process.env.NVIDIA_OCR_ENDPOINT || "https://ai.api.nvidia.com/v1/ocr";
const RECEIPT_TOTAL_LABEL_HINTS = ["รวมทั้งสิ้น", "รวมทั้งหมด", "รวมเงิน", "ยอดรวม", "รวม", "total", "grand total", "net total"];
const RECEIPT_SKIP_HINTS = ["ภาษีมูลค่าเพิ่ม", "vat", "ส่วนลด", "discount", "เงินทอน", "รับเงิน", "เปลี่ยน"];

async function readReceipt(mime, base64) {
  // ลองใหม่ได้ 1 ครั้งถ้าเจอ error 5xx/503 (service กำลังโหลด/คิวเต็มชั่วคราว) เหมือนพฤติกรรมเดิม
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(RECEIPT_OCR_ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(process.env.NVIDIA_API_KEY ? { authorization: `Bearer ${process.env.NVIDIA_API_KEY}` } : {})
        },
        body: JSON.stringify({ input: [{ type: "image_url", url: `data:${mime};base64,${base64}` }], merge_levels: ["sentence"] })
      });
      if (!res.ok) { const err = new Error(`Receipt OCR NIM: ${res.status}`); err.status = res.status; throw err; }
      const json = await res.json();
      const detections = json?.data?.[0]?.text_detections ?? [];
      const lines = detections
        .map((d) => {
          const points = d.bounding_box?.points ?? [];
          const avgY = points.length ? points.reduce((sum, p) => sum + p.y, 0) / points.length : 0;
          return { text: String(d.text_prediction?.text ?? "").trim(), y: avgY };
        })
        .filter((l) => l.text.length > 0)
        .sort((a, b) => a.y - b.y);
      if (!lines.length) return { error: "unreadable" };

      const lower = (t) => t.toLowerCase();
      const hasAny = (t, hints) => hints.some((h) => lower(t).includes(h));

      // ยอดรวม: หาเลขที่อยู่ติดกับป้าย "รวม/รวมทั้งสิ้น/total" (ข้ามบรรทัด VAT/ส่วนลด/เงินทอน) ถ้าไม่เจอ fallback เป็นเลขทศนิยม 2 ตำแหน่งตัวสุดท้ายในใบเสร็จ (มักเป็นยอดสุทธิ)
      let amount = null;
      for (let i = 0; i < lines.length; i++) {
        if (hasAny(lines[i].text, RECEIPT_SKIP_HINTS)) continue;
        if (hasAny(lines[i].text, RECEIPT_TOTAL_LABEL_HINTS)) {
          const cleaned = lines[i].text.replace(/,/g, "");
          const inline = cleaned.match(/(\d+(?:\.\d{1,2})?)/);
          const value = inline ? Number(inline[1]) : (lines[i + 1] ? Number(lines[i + 1].text.replace(/,/g, "").match(/(\d+(?:\.\d{1,2})?)/)?.[1]) : null);
          if (Number.isFinite(value) && value > 0) amount = value;
        }
      }
      if (!amount) {
        const candidates = lines.filter((l) => !hasAny(l.text, RECEIPT_SKIP_HINTS) && /\d+\.\d{2}\b/.test(l.text));
        const last = candidates[candidates.length - 1];
        if (last) { const m = last.text.replace(/,/g, "").match(/(\d+(?:\.\d{1,2})?)/); amount = m ? Number(m[1]) : null; }
      }
      if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) return { error: "unreadable" };

      // ชื่อร้าน: มักอยู่บรรทัดบนสุดของใบเสร็จ ข้ามบรรทัดที่ดูเป็นเลขที่ใบเสร็จ/วันที่/ที่อยู่ล้วน ๆ
      const merchantLine = lines.find((l) => l.text.length >= 2 && l.text.length <= 60 && !/^\d[\d\s\-.\/:]*$/.test(l.text));
      const merchant = (merchantLine?.text ?? "อื่น ๆ").slice(0, 120) || "อื่น ๆ";

      return { receipt: { merchant, amount } };
    } catch (error) {
      const status = error?.status;
      const isServerError = status === 503 || (typeof status === "number" && status >= 500);
      console.warn(`Receipt AI read failed (attempt ${attempt + 1}/2, status=${status ?? "n/a"}):`, error.message);
      if (attempt === 0 && isServerError) continue;
      return { error: "system" };
    }
  }
}
function inLastDays(date, days) { const value = date instanceof Date ? date : new Date(date); return !Number.isNaN(value.getTime()) && Date.now() - value.getTime() <= days * 86_400_000; }
async function pushWeeklySummaries() {
  const snap = await usersCol.get();
  for (const doc of snap.docs) {
    const uid = doc.id, user = { ...emptyUser(), ...doc.data() };
    if (applyRecurring(user)) await saveUser(uid, user);
    const week = (user.transactions ?? []).filter((tx) => inLastDays(tx.createdAt, 7));
    if (!week.length) continue; // don't nag users with nothing to report
    try { await push(uid, `${summary(week, "สัปดาห์นี้")}\n\n${advice(week)}\n\nพิมพ์ “สรุปเดือนนี้” หรือ “เว็บ” เพื่อดูรายละเอียดเพิ่มเติมได้เลยนะ`); }
    catch (error) { console.warn(`Weekly push failed for ${uid}:`, error.message); }
  }
}
// Every Sunday at 20:00 (Asia/Bangkok). Change the cron expression or set WEEKLY_SUMMARY_CRON in .env to adjust.
cron.schedule(process.env.WEEKLY_SUMMARY_CRON ?? "0 20 * * 0", () => { pushWeeklySummaries().catch((error) => console.error("Weekly summary job failed:", error.message)); }, { timezone: "Asia/Bangkok" });

// เตือนจดประจำวัน — ผู้ใช้ตั้งเวลาเองต่อคน (user.reminderTime, HH:mm ตามเวลาไทย) จากหน้าตั้งค่าเว็บ
// รันทุกนาทีแล้วเทียบ "นาฬิกาไทยตอนนี้" กับเวลาที่แต่ละคนตั้งไว้ ไม่ใช่ cron ตายตัวแบบสรุปรายสัปดาห์
// เพราะผู้ใช้แต่ละคนเลือกเวลาต่างกันได้ — ตรวจ dailyReminder===true เท่านั้น และข้ามคนที่จดรายการวันนี้ไปแล้ว (ไม่กวนซ้ำ)
// หมายเหตุ: ถ้าเซิร์ฟเวอร์ sleep อยู่พอดีในนาทีนั้น (เช่น host แบบ free-tier ที่ sleep เมื่อไม่มี traffic)
// การเตือนของนาทีนั้นจะไม่ยิง และจะไม่ยิงย้อนหลังให้เมื่อเซิร์ฟเวอร์ตื่นขึ้นมาอีกครั้ง
function bangkokHHMM(date = new Date()) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}
async function pushDailyReminders() {
  const nowHHMM = bangkokHHMM();
  const snap = await usersCol.get(); // กรองในหน่วยความจำแทน compound where ฝั่ง Firestore เพื่อไม่ต้องสร้าง composite index เพิ่ม (เข้าคู่กับ pushWeeklySummaries)
  for (const doc of snap.docs) {
    const uid = doc.id, user = { ...emptyUser(), ...doc.data() };
    if (!user.dailyReminder || (user.reminderTime ?? "20:00") !== nowHHMM) continue;
    if ((user.transactions ?? []).some((tx) => sameDay(tx.createdAt))) continue; // จดวันนี้ไปแล้ว ไม่ต้องเตือนซ้ำ
    const premium = await subscriptionService.isPremium(uid).catch(() => false);
    if (!premium) continue; // เตือนจดประจำวันเป็นฟีเจอร์ Premium — เผื่อสมัครหมดอายุไปแล้วแต่ค่ายังเปิดค้างอยู่ในโปรไฟล์
    try { await push(uid, "🔔 อย่าลืมจดรายรับรายจ่ายวันนี้นะคะ พิมพ์ เช่น “ค่าอาหาร 80” หรือ “เงินเดือน 15000” ได้เลย"); }
    catch (error) { console.warn(`Daily reminder push failed for ${uid}:`, error.message); }
  }
}
cron.schedule("* * * * *", () => { pushDailyReminders().catch((error) => console.error("Daily reminder job failed:", error.message)); }, { timezone: "Asia/Bangkok" });

const dashboard = await fs.readFile(path.join(__dirname, "dashboard.html"), "utf8");
const confirmMessagePage = await fs.readFile(path.join(__dirname, "confirm-message.html"), "utf8");
const proPage = await fs.readFile(path.join(__dirname, "pro.html"), "utf8");

app.get("/health", (_req, res) => res.json({ ok: true, app: "pa-nuan" }));

// หน้าคั่นก่อนเข้าแดชบอร์ด (interstitial) — ผู้ใช้ทั่วไปต้อง "ดูโฆษณา" ก่อนเข้าทุกครั้ง
// Premium ข้ามไปที่ /dashboard ตรงเลย ไม่ต้องผ่านหน้านี้
// หมายเหตุ: ช่อง #ad-slot เป็น placeholder เท่านั้น — ยังไม่ได้ต่อ ad network จริง (เช่น AdSense/Adsterra)
// ให้ใส่สคริปต์ของ network ที่เลือกไว้ในคอมเมนต์ที่ระบุไว้ด้านล่างทีหลัง
function adInterstitial({ nextUrl, waitSeconds }) {
  return String.raw`<!doctype html>
<html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>กำลังเข้าสู่แดชบอร์ด | ยายจันทร์</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Serif+Thai:wght@600;800&family=Noto+Sans+Thai:wght@400;600;700;800&display=swap">
<style>
:root{--paper:#F5F0E4;--card:#FFFDFA;--ink:#241E19;--ink-soft:#6F6456;--line:#E1D8C6;--wine:#7A2B3D;--wine-deep:#4E1A26;--gold:#A87C2E;--gold-deep:#7A5A1E;--gold-shine:#E4C170;--gold-soft:#F6ECD3;color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font-family:"Noto Sans Thai",system-ui,-apple-system,sans-serif;line-height:1.6;-webkit-font-smoothing:antialiased;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column}
.wrap{max-width:440px;margin:0 auto;width:100%;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;padding-bottom:env(safe-area-inset-bottom)}
.top{padding:16px 20px;display:flex;justify-content:space-between;align-items:center}
.brandmark{display:flex;align-items:center;gap:10px;font:800 18px "Noto Serif Thai",serif;color:var(--ink)}
.seal{width:36px;height:36px;display:grid;place-items:center;color:#fff;font:800 17px "Noto Serif Thai",serif;border-radius:50%;flex:none;background:radial-gradient(circle at 32% 28%,#8c3549,#7A2B3D 55%,#4E1A26 100%);box-shadow:inset 0 -3px 0 rgba(0,0,0,.18),inset 0 2px 2px rgba(255,255,255,.18),0 3px 8px -2px rgba(122,43,61,.5)}
.tag{font-size:12px;font-weight:700;padding:2px 10px;border-radius:99px;background:var(--gold-soft);color:var(--gold-deep)}
.ad-slot{flex:1;margin:0 16px;border-radius:17px;background:var(--card);border:1.5px dashed var(--gold);display:flex;align-items:center;justify-content:center;flex-direction:column;gap:8px;min-height:320px;padding:24px;text-align:center}
.ad-slot b{font:800 16px "Noto Serif Thai",serif;color:var(--wine)}
.ad-slot span{font-size:13px;color:var(--ink-soft)}
.timer{text-align:center;padding:18px 20px 10px;font-size:14px;color:var(--ink-soft);font-variant-numeric:tabular-nums}
.progress{margin:0 20px;height:4px;border-radius:99px;background:var(--line);overflow:hidden}
.progress i{display:block;height:100%;border-radius:99px;background:linear-gradient(90deg,var(--gold),var(--gold-shine));transform-origin:left;animation:fill ${waitSeconds}s linear both}
@keyframes fill{from{transform:scaleX(0)}to{transform:scaleX(1)}}
.actions{padding:18px 20px 28px;display:flex;flex-direction:column;gap:10px}
button{border:0;border-radius:11px;padding:13px 14px;min-height:48px;font:inherit;font-weight:700;font-size:15px;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:transform .14s cubic-bezier(.34,1.56,.64,1)}
button:active:not(:disabled){transform:scale(.97)}
button:disabled{cursor:not-allowed}
button:focus-visible{outline:2px solid var(--wine);outline-offset:3px}
.skip{background:var(--card);color:var(--ink-soft);border:1px solid var(--line)}
.skip.ready{background:var(--ink);color:#fff;border-color:var(--ink)}
.premium{color:#fff;background:linear-gradient(155deg,var(--wine) 0%,var(--wine-deep) 100%);box-shadow:0 3px 10px -3px rgba(122,43,61,.55),inset 0 -3px 0 var(--gold-shine)}
</style><body><div class="wrap">
<div class="top"><span class="brandmark"><i class="seal">จ</i>ยายจันทร์</span><span class="tag">โฆษณา</span></div>
<div class="ad-slot" id="adSlot"><b>พื้นที่โฆษณา</b><span>ตรงนี้จะแสดงโฆษณาจริงเมื่อเปิดใช้งาน</span></div>
<!-- TODO: ใส่สคริปต์ ad network จริงตรงนี้ (เช่น Google AdSense/Adsterra rewarded unit) แล้วยิง event ตอนดูจบไปแทนที่ setTimeout ด้านล่าง -->
<div class="timer" id="timer">รอ ${waitSeconds} วินาที เพื่อข้ามโฆษณา…</div>
<div class="progress" aria-hidden="true"><i></i></div>
<div class="actions">
<button class="skip" id="skipBtn" disabled>ข้ามโฆษณา</button>
<button class="premium" id="premiumBtn">สมัคร Premium เพื่อข้ามโฆษณาตลอดไป</button>
</div>
</div>
<script>
let remaining = ${waitSeconds};
const timerEl = document.getElementById('timer'), skipBtn = document.getElementById('skipBtn');
const tick = () => {
  remaining -= 1;
  if (remaining <= 0) {
    timerEl.textContent = 'ข้ามได้แล้ว';
    skipBtn.disabled = false; skipBtn.classList.add('ready');
    clearInterval(interval);
  } else {
    timerEl.textContent = 'รอ ' + remaining + ' วินาที เพื่อข้ามโฆษณา…';
  }
};
const interval = setInterval(tick, 1000);
skipBtn.onclick = () => { if (!skipBtn.disabled) location.href = ${JSON.stringify(nextUrl)}; };
document.getElementById('premiumBtn').onclick = () => { window.close(); };
</script>
</body></html>`;
}
app.get("/dashboard-gate", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u;
  const pageQuery = req.query.page ? `&page=${encodeURIComponent(req.query.page)}` : "";
  const query = `?token=${encodeURIComponent(req.query.token)}&u=${encodeURIComponent(uid)}${pageQuery}`;
  // uid อาจเป็นบัญชีส่วนตัว (userId) หรือกลุ่ม/ห้อง (groupId/roomId) — isPremium เช็คได้เฉพาะบัญชีส่วนตัว
  // ถ้าไม่ใช่ Premium ส่วนตัว ต้องเช็คต่อว่าเป็นกลุ่มที่ปลดล็อก Premium ไว้แล้วหรือเปล่า (เจ้าของกลุ่มเป็น Premium + ยืนยันแล้ว)
  // ไม่งั้นสมาชิกกลุ่ม Premium ทุกคนจะโดนโฆษณาอยู่ดีทั้งที่กลุ่มปลดล็อกแล้ว
  const premium = (await subscriptionService.isPremium(uid).catch(() => false)) || (await groupLinkService.isPremiumGroup(uid).catch(() => false));
  if (premium) return res.redirect(`/dashboard${query}`);
  const waitSeconds = Number(process.env.DASHBOARD_AD_WAIT_SECONDS) || 25;
  res.type("html").send(adInterstitial({ nextUrl: `/dashboard${query}`, waitSeconds }));
});
// --- LIFF redirect: ทำให้ปุ่ม Rich Menu "หมวด/งบ" และ "สรุป" เด้งเข้าเว็บได้ทันทีในคลิกเดียว ---
// Rich Menu เป็นภาพเดียวที่ทุกคนใช้ร่วมกัน ผูก URI คงที่ตัวเดียว จึงไม่รู้ userId ของคนที่กดโดยตรง
// (นี่คือเหตุผลที่เดิมต้องส่งเป็นข้อความให้บอทตอบการ์ดที่มีลิงก์ ให้ผู้ใช้กดอีกทีถึงจะรู้ userId)
// วิธีแก้ให้เหลือคลิกเดียวคือใช้ LIFF: หน้าเว็บนี้รันในตัวเปิดของแอป LINE เอง จึงดึง userId จาก LIFF SDK
// ฝั่ง client ได้อัตโนมัติโดยไม่ต้องพิมพ์/กดอะไรเพิ่ม แล้วส่ง userId มาที่ /liff-resolve เพื่อขอ token
// ที่เซ็นถูกต้องจาก server (ไม่ expose DASHBOARD_TOKEN ให้ client โดยตรง) ก่อน redirect เข้า /dashboard-gate จริง
//
// ต้องตั้งค่า LIFF_ID ใน .env (สร้างจาก LINE Developers Console > LIFF > Add > Endpoint URL ชี้มาที่
// PUBLIC_BASE_URL + /liff-redirect) — ดูขั้นตอนเต็มใน README
app.get("/liff-redirect", (req, res) => {
  const liffId = process.env.LIFF_ID;
  if (!liffId) return res.status(500).send("ยังไม่ได้ตั้งค่า LIFF_ID ใน .env — ดูวิธีตั้งค่าใน README");
  const page = String(req.query.page ?? "").slice(0, 40);
  res.type("html").send(`<!doctype html>
<html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>กำลังเปิด...</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Serif+Thai:wght@600;800&family=Noto+Sans+Thai:wght@400;600;700;800&display=swap">
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:24px;text-align:center;background:#F5F0E4;color:#241E19;font-family:"Noto Sans Thai",system-ui,-apple-system,sans-serif;line-height:1.6;-webkit-font-smoothing:antialiased}
.seal{width:52px;height:52px;font-size:24px;display:grid;place-items:center;color:#fff;font:800 24px "Noto Serif Thai",serif;border-radius:50%;flex:none;background:radial-gradient(circle at 32% 28%,#8c3549,#7A2B3D 55%,#4E1A26 100%);box-shadow:inset 0 -3px 0 rgba(0,0,0,.18),inset 0 2px 2px rgba(255,255,255,.18),0 3px 8px -2px rgba(122,43,61,.5);animation:turn 1.6s cubic-bezier(.22,1,.36,1) infinite}
@keyframes turn{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.seal{animation:none}}
</style></head>
<body>
<div class="seal" aria-hidden="true">จ</div>
<div role="status">กำลังเปิดแดชบอร์ด…</div>
<script src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
<script>
(async () => {
  try {
    await liff.init({ liffId: ${JSON.stringify(liffId)} });
    if (!liff.isLoggedIn()) { liff.login(); return; }
    const profile = await liff.getProfile();
    const r = await fetch('/liff-resolve?u=' + encodeURIComponent(profile.userId) + '&page=' + encodeURIComponent(${JSON.stringify(page)}));
    if (!r.ok) { document.body.textContent = 'เปิดไม่สำเร็จ กรุณาลองใหม่'; return; }
    const { url } = await r.json();
    location.replace(url);
  } catch (err) { document.body.textContent = 'เปิดไม่สำเร็จ: ' + (err?.message ?? 'unknown error'); }
})();
</script>
</body></html>`);
});
// server เท่านั้นที่รู้ DASHBOARD_TOKEN — endpoint นี้รับ userId ที่ LIFF ยืนยันมาแล้ว แล้วออก token ที่ perUserToken เซ็นให้ ณ ตอนนั้น
app.get("/liff-resolve", (req, res) => {
  const uid = String(req.query.u ?? "");
  if (!uid) return res.sendStatus(400);
  const url = dashboardEditUrl(uid, req.query.page || undefined);
  if (!url) return res.sendStatus(500);
  res.json({ url });
});
app.get("/dashboard", (req, res) => allowed(req) ? res.type("html").send(dashboard) : res.sendStatus(401));
app.get("/confirm-message", (req, res) => allowed(req) ? res.type("html").send(confirmMessagePage) : res.sendStatus(401));
app.get("/pro", (req, res) => allowed(req) ? res.type("html").send(proPage) : res.sendStatus(401));
function transactionInput(body) {
  const type = body?.type === "income" ? "income" : body?.type === "expense" ? "expense" : null;
  const description = String(body?.description ?? "").trim().slice(0, 120);
  const category = String(body?.category ?? "").trim().slice(0, 60);
  const amount = Number(body?.amount);
  const date = new Date(body?.createdAt);
  if (!type || !description || !category || !Number.isFinite(amount) || amount <= 0 || amount > 10_000_000 || Number.isNaN(date.getTime())) return null;
  return { type, description, category, amount, createdAt: date.toISOString() };
}
function recurringInput(body) {
  const type = body?.type === "income" ? "income" : body?.type === "expense" ? "expense" : null;
  const description = String(body?.description ?? "").trim().slice(0, 120), category = String(body?.category ?? "").trim().slice(0, 60), amount = Number(body?.amount), day = Number(body?.day);
  if (!type || !description || !category || !Number.isFinite(amount) || amount <= 0 || amount > 10_000_000 || !Number.isInteger(day) || day < 1 || day > 31) return null;
  return { type, description, category, amount, day };
}
// HH:mm ตามเวลาไทย เช่น "20:00" — ผู้ใช้ตั้งเองในหน้าตั้งค่า
function reminderInput(body) {
  const enabled = Boolean(body?.enabled);
  const time = String(body?.time ?? "20:00").trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  return { dailyReminder: enabled, reminderTime: time };
}
// ตั้งค่าการ์ด "จดสำเร็จ", การ์ดยืนยันสลิป/เลือกหมวด, และการ์ด "เว็บ" (ดู txFlexMessage/categoryPickerFlexMessage/dashboardFlexMessage/CONFIRM_MESSAGE_THEMES ด้านบน) — ฟีเจอร์ Premium ใช้ได้ทั้งกลุ่มและแชทส่วนตัว
function confirmMessagePrefsInput(body) {
  if (typeof body?.theme !== "undefined" && !(body.theme in CONFIRM_MESSAGE_THEMES)) return null;
  if (typeof body?.categoryTheme !== "undefined" && !(body.categoryTheme in CONFIRM_MESSAGE_THEMES)) return null;
  // จำกัดความยาวข้อความปุ่ม CTA กันคนพิมพ์ยาวเกินจนล้นปุ่มใน LINE (ปุ่ม Flex Message แถวเดียวจะเริ่มตัดคำ/ล้นถ้ายาวเกิน ~20 ตัวอักษร)
  const ctaLabel = typeof body?.dashboardCtaLabel === "string" ? body.dashboardCtaLabel.trim().slice(0, 20) : "";
  return {
    showBudgetBar: Boolean(body?.showBudgetBar),
    showAuthorName: Boolean(body?.showAuthorName),
    showEditButton: Boolean(body?.showEditButton),
    showDeleteButton: Boolean(body?.showDeleteButton),
    // ปุ่ม "ให้ยายเลือกให้" บนการ์ดเลือกหมวดหมู่ (ดู categoryPickerFlexMessage) — ปิดได้สำหรับคนที่อยากบังคับตัวเองเลือกหมวดทุกครั้ง ไม่ยอมให้ AI เดาแทน
    showAiPickButton: body?.showAiPickButton === undefined ? true : Boolean(body.showAiPickButton),
    theme: body?.theme in CONFIRM_MESSAGE_THEMES ? body.theme : "pink",
    categoryTheme: body?.categoryTheme in CONFIRM_MESSAGE_THEMES ? body.categoryTheme : "pink",
    dashboardShowSummary: body?.dashboardShowSummary === undefined ? true : Boolean(body.dashboardShowSummary),
    dashboardShowRatioBar: body?.dashboardShowRatioBar === undefined ? true : Boolean(body.dashboardShowRatioBar),
    dashboardShowTip: body?.dashboardShowTip === undefined ? true : Boolean(body.dashboardShowTip),
    dashboardCtaLabel: ctaLabel || "เปิดแดชบอร์ด"
  };
}
function applyRecurring(user) {
  user.recurring ??= [];
  const now = new Date(), key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  let changed = false;
  for (const recurring of user.recurring) {
    if (recurring.lastApplied === key) continue;
    const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate(), date = new Date(now.getFullYear(), now.getMonth(), Math.min(recurring.day, lastDay), 12);
    if (date > now) continue;
    user.transactions.push({ id: crypto.randomUUID(), type: recurring.type, description: recurring.description, category: recurring.category, amount: recurring.amount, createdAt: date.toISOString(), recurringId: recurring.id });
    recurring.lastApplied = key; changed = true;
  }
  return changed;
}
app.get("/api/transactions", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u, user = await getUser(uid), now = new Date();
  if (applyRecurring(user)) await saveUser(uid, user);
  res.json({ label: new Intl.DateTimeFormat("th-TH", { month: "long", year: "numeric", timeZone: "Asia/Bangkok" }).format(now), transactions: [...user.transactions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
});
app.get("/api/recurring", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const user = await getUser(req.query.u); res.json({ recurring: user.recurring ?? [] });
});
app.get("/api/budgets", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const user = await getUser(req.query.u); res.json({ budgets: user.budgets ?? {} });
});
app.put("/api/budgets/:category", express.json(), async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const category = String(req.params.category ?? "").trim().slice(0, 60), amount = Number(req.body?.amount);
  if (!category || !Number.isFinite(amount) || amount < 0 || amount > 10_000_000) return res.status(400).json({ error: "ข้อมูลงบประมาณไม่ถูกต้อง" });
  const uid = req.query.u, user = await getUser(uid); user.budgets ??= {}; user.budgets[category] = amount;
  await saveUser(uid, user); res.json({ category, amount });
});
// เตือนจดประจำวัน: ผู้ใช้ตั้งเปิด/ปิด และเวลาที่ต้องการเอง (HH:mm ตามเวลาไทย) — cron ทุกนาทีจะเช็คและ push ให้ (ดู pushDailyReminders)
app.get("/api/reminder", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const user = await getUser(req.query.u);
  res.json({ dailyReminder: Boolean(user.dailyReminder), reminderTime: user.reminderTime ?? "20:00" });
});
app.put("/api/reminder", express.json(), async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const input = reminderInput(req.body); if (!input) return res.status(400).json({ error: "เวลาที่ตั้งไม่ถูกต้อง" });
  const uid = req.query.u, user = await getUser(uid);
  // ฟีเจอร์ Premium: ผู้ใช้ฟรีเปิดใช้งานไม่ได้ (แต่ปิดได้เสมอ เผื่อเคยเปิดไว้ตอนยังเป็น Premium แล้วหมดอายุ)
  if (input.dailyReminder) {
    const premium = await subscriptionService.isPremium(uid).catch(() => false);
    if (!premium) return res.status(403).json({ error: "เตือนจดประจำวันเป็นฟีเจอร์ของสมาชิก Premium" });
  }
  user.dailyReminder = input.dailyReminder; user.reminderTime = input.reminderTime;
  await saveUser(uid, user); res.json(input);
});
// ปรับแต่งการ์ด "จดสำเร็จ" (แถบงบ/ชื่อผู้จด/ปุ่มแก้ไข/ปุ่มลบ/ธีมสี) — ฟีเจอร์ Premium ใช้ได้ทั้งแชทกลุ่มและแชทส่วนตัว 1:1
// (เดิมจำกัดแค่กลุ่มเพราะคิดว่าแชทส่วนตัวมีแค่เจ้าของคนเดียวเห็นการ์ด เลยไม่มีประโยชน์ — แต่ผู้ใช้ 1:1 ก็อยากปรับธีม/ซ่อนปุ่มเองได้เหมือนกัน
// ส่วน "ชื่อผู้จด" (showAuthorName) ไม่มีความหมายใน 1:1 เพราะมีคนจดคนเดียวอยู่แล้ว — คุมที่ฝั่ง UI (confirm-message.html) ไม่ต้องคุมที่ backend)
// isGroup ในผลลัพธ์ยังส่งกลับไปเผื่อ UI อยากรู้ (เช่น จะซ่อนตัวเลือก "ชื่อผู้จด" ถ้าไม่ใช่กลุ่ม)
async function resolveConfirmMessageAuth(uid) {
  const groupLink = await groupLinkService.getRaw(uid).catch(() => null);
  if (groupLink) {
    // Premium ผูกกับ ownerId ของกลุ่ม ไม่ใช่ groupId เอง (เหมือน /api/subscription และ /dashboard-gate ด้านบน)
    const premium = await groupLinkService.isPremiumGroup(uid).catch(() => false);
    return { isGroup: true, premium };
  }
  const premium = await subscriptionService.isPremium(uid).catch(() => false);
  return { isGroup: false, premium };
}
app.get("/api/confirm-message-prefs", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u;
  const { isGroup } = await resolveConfirmMessageAuth(uid);
  const user = await getUser(uid);
  res.json({ ...defaultConfirmMessagePrefs(), ...(user.confirmMessagePrefs ?? {}), isGroup });
});
app.put("/api/confirm-message-prefs", express.json(), async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u;
  const { isGroup, premium } = await resolveConfirmMessageAuth(uid);
  if (!premium) return res.status(403).json({ error: "ตั้งค่าข้อความยืนยันเป็นฟีเจอร์ของสมาชิก Premium" });
  const input = confirmMessagePrefsInput(req.body); if (!input) return res.status(400).json({ error: "ข้อมูลไม่ถูกต้อง" });
  const user = await getUser(uid); user.confirmMessagePrefs = input;
  await saveUser(uid, user); res.json({ ...input, isGroup });
});
app.post("/api/recurring", express.json(), async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const input = recurringInput(req.body); if (!input) return res.status(400).json({ error: "ข้อมูลรายการประจำไม่ถูกต้อง" });
  const uid = req.query.u, user = await getUser(uid), recurring = { id: crypto.randomUUID(), ...input }; user.recurring ??= []; user.recurring.push(recurring); await saveUser(uid, user); res.status(201).json({ recurring });
});
app.delete("/api/recurring/:id", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u, user = await getUser(uid); user.recurring ??= []; const index = user.recurring.findIndex((item) => item.id === req.params.id);
  if (index < 0) return res.sendStatus(404);
  const [recurring] = user.recurring.splice(index, 1); await saveUser(uid, user); res.json({ recurring });
});
app.post("/api/transactions", express.json(), async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const input = transactionInput(req.body);
  if (!input) return res.status(400).json({ error: "ข้อมูลรายการไม่ถูกต้อง" });
  const uid = req.query.u, user = await getUser(uid), transaction = { id: crypto.randomUUID(), ...input };
  user.transactions.push(transaction); await saveUser(uid, user); res.status(201).json({ transaction });
});
app.put("/api/transactions/:id", express.json(), async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const input = transactionInput(req.body), uid = req.query.u, user = await getUser(uid), index = user.transactions.findIndex((tx) => tx.id === req.params.id);
  if (!input) return res.status(400).json({ error: "ข้อมูลรายการไม่ถูกต้อง" });
  if (index < 0) return res.sendStatus(404);
  const transaction = { ...user.transactions[index], ...input }; user.transactions[index] = transaction;
  await saveUser(uid, user); res.json({ transaction });
});
app.delete("/api/transactions/:id", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u, user = await getUser(uid), index = user.transactions.findIndex((tx) => tx.id === req.params.id);
  if (index < 0) return res.sendStatus(404);
  const [transaction] = user.transactions.splice(index, 1); await saveUser(uid, user); res.json({ transaction });
});
app.get("/api/transactions/export", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const user = await getUser(req.query.u), quote = (value) => `"${String(value).replaceAll('"', '""')}"`;
  const csv = ["วันที่,ประเภท,รายการ,หมวดหมู่,จำนวนเงิน", ...user.transactions.map((tx) => [new Date(tx.createdAt).toLocaleString("th-TH", { timeZone: "Asia/Bangkok" }), tx.type === "income" ? "รายรับ" : "รายจ่าย", tx.description, tx.category, tx.amount].map(quote).join(","))].join("\n");
  res.set({ "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=pa-nuan-transactions.csv" }).send(`\uFEFF${csv}`);
});
// รายงาน PDF สรุปรายเดือน/รายปี — ฟีเจอร์ Premium เท่านั้น (ต่างจาก CSV export ด้านบนที่ใช้ได้ทุกคน)
// ต้องเช็คสิทธิ์ Premium แบบเดียวกับ /api/subscription ด้านล่าง (รองรับทั้ง userId เดี่ยวและ groupId ที่ผูกกับ ownerId)
// query params: period=month|year (default month), year=YYYY (default ปีปัจจุบัน), month=1-12 (จำเป็นถ้า period=month, default เดือนปัจจุบัน)
app.get("/api/reports/pdf", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u;
  const groupLink = await groupLinkService.getRaw(uid).catch(() => null);
  const statusUid = groupLink?.ownerId ?? uid;
  const isPremium = await subscriptionService.isPremium(statusUid).catch(() => false);
  if (!isPremium) return res.status(403).json({ error: "premium_required", message: "รายงาน PDF เป็นฟีเจอร์ Premium" });

  const period = req.query.period === "year" ? "year" : "month";
  const now = new Date();
  const year = Number(req.query.year) || now.getFullYear();
  const month = period === "month" ? (Number(req.query.month) || now.getMonth() + 1) : undefined;
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ error: "invalid_year" });
  if (period === "month" && (!Number.isInteger(month) || month < 1 || month > 12)) return res.status(400).json({ error: "invalid_month" });

  const user = await getUser(uid);
  const inRange = (tx) => {
    const d = new Date(tx.createdAt);
    if (Number.isNaN(d.getTime())) return false;
    return period === "year" ? d.getFullYear() === year : (d.getFullYear() === year && d.getMonth() + 1 === month);
  };
  const transactions = (user.transactions ?? []).filter(inRange);
  const isGroupChat = Boolean(groupLink);
  const ownerLabel = isGroupChat ? "กองกลางของกลุ่ม" : null; // ไม่ดึงชื่อผู้ใช้จริงมาโชว์ในรายงาน กันข้อมูลส่วนตัวรั่วถ้าไฟล์ถูกส่งต่อ

  try {
    const pdfBuffer = await generateReportPdf({ period, year, month, transactions, budgets: user.budgets ?? {}, ownerLabel });
    const filename = period === "year" ? `pa-nuan-report-${year}.pdf` : `pa-nuan-report-${year}-${String(month).padStart(2, "0")}.pdf`;
    res.set({ "content-type": "application/pdf", "content-disposition": `attachment; filename=${filename}` }).send(pdfBuffer);
  } catch (error) {
    console.error("PDF report generation failed:", error.message);
    // ข้อความ error นี้อาจมาจาก assertFontsReady() (ยังไม่ได้วางไฟล์ฟอนต์) หรือ pdfkit ล้มเหลวด้วยเหตุอื่น — log เต็มไว้ฝั่งเซิร์ฟเวอร์
    // แต่ตอบกลับ client แบบสั้น ๆ พอ ไม่ควรโชว์ path ไฟล์ภายในเซิร์ฟเวอร์ให้ client เห็นตรง ๆ
    res.status(500).json({ error: "pdf_generation_failed", message: "สร้างรายงาน PDF ไม่สำเร็จ กรุณาลองใหม่อีกครั้ง" });
  }
});
// สถานะสมาชิก Premium จริงจาก DB (ไม่เชื่อ client) — ใช้แสดงในหน้าตั้งค่าของ dashboard.html
app.get("/api/subscription", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u;
  // เดิมเช็คแค่ subscriptionService.getStatusView(uid) ทางเดียว ถ้า uid เป็น groupId (ไม่ใช่ userId ของคนจ่ายเงิน)
  // จะหา subscription doc ด้วย groupId ซึ่งไม่มีทางเจอ (Premium ผูกกับ ownerId ของกลุ่ม ไม่ใช่ groupId เอง)
  // -> fallback เป็น FREE เสมอ แม้เจ้าของกลุ่มจะเป็น Premium จริงก็ตาม (จุดเดียวกับที่ /dashboard บรรทัด ~822 เช็คถูกอยู่แล้ว
  // ผ่าน groupLinkService.isPremiumGroup แต่ endpoint นี้ลืมเช็คทางกลุ่มไปจุดเดียว ทำให้เข้าหน้าเว็บได้แต่ปุ่ม Premium กดไม่ติด)
  const groupLink = await groupLinkService.getRaw(uid).catch(() => null);
  const statusUid = groupLink?.ownerId ?? uid;
  const status = await subscriptionService.getStatusView(statusUid).catch(() => ({ plan: PLAN.FREE, active: false }));
  const lineOaLink = process.env.LINE_OA_BASIC_ID ? `https://line.me/R/ti/p/${encodeURIComponent(process.env.LINE_OA_BASIC_ID)}` : null;
  // isGroup: ให้หน้าเว็บรู้ว่า u นี้คือแชทกลุ่มไหม เพื่อโชว์/ซ่อนเมนู "ข้อความยืนยัน" (ฟีเจอร์เฉพาะกลุ่ม ดู /api/confirm-message-prefs)
  res.json({ ...status, lineOaLink, isGroup: Boolean(groupLink) });
});
// รายการหนี้ในกลุ่ม (เฉพาะ u ที่เป็น groupId/roomId เท่านั้น — แชทส่วนตัวไม่มีระบบหนี้) แสดงชื่อสมาชิกจริงประกอบให้เลย
// เรียงหนี้ค้าง (OPEN) ก่อน แล้วค่อยหนี้ที่เคลียร์แล้ว (CLEARED) ให้ผู้ใช้เห็นประวัติได้ด้วย ไม่ใช่แค่ยอดค้าง
app.get("/api/debts", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const groupId = req.query.u;
  const debts = await groupDebtService.listByGroup(groupId).catch(() => []);
  const uniqueUserIds = [...new Set(debts.flatMap((d) => [d.debtorId, d.creditorId]))];
  const names = Object.fromEntries(await Promise.all(uniqueUserIds.map(async (id) => [id, (await getGroupMemberName(groupId, id).catch(() => null)) ?? "สมาชิกกลุ่ม"])));
  const enriched = debts
    .map((d) => ({ ...d, debtorName: names[d.debtorId], creditorName: names[d.creditorId], createdAt: toDate(d.createdAt), dueDate: toDate(d.dueDate), clearedAt: toDate(d.clearedAt) }))
    .sort((a, b) => (a.status === b.status ? (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0) : a.status === "OPEN" ? -1 : 1));
  res.json({ debts: enriched });
});
// เคลียร์หนี้เฉพาะทาง LINE เท่านั้น ("/บอท เคลียร์หนี้ @ชื่อ") ไม่มี endpoint เคลียร์จากแดชบอร์ด
// เพราะลิงก์แดชบอร์ดของกลุ่มคีย์ด้วย groupId ตัวเดียว ไม่มีทางรู้ว่า "ใคร" ในกลุ่มเป็นคนเปิดดูอยู่จริง (ไม่มี session ต่อคน)
// ถ้าเปิด endpoint POST ให้ client ส่ง requestedByUserId มาเอง จะกลายเป็นให้ใครก็ได้ปลอมตัวเป็นเจ้าของหนี้แล้วเคลียร์หนี้คนอื่นได้ทันที
// สมัคร/ต่ออายุ Premium จากหน้าเว็บ — ใช้ paymentSessionService + qrService ตัวเดียวกับที่ฝั่ง LINE ใช้
// (ดู lineHandlers.js handleSubscribeCommand) เพื่อให้ session/QR ผูกกับ user เดียวกันไม่ว่าจะสมัครทางไหน
app.post("/api/premium/checkout", express.json(), async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u;
  // planKey มาจาก body เท่านั้น (ไม่ใช่ amount ตรง ๆ) แล้วให้ paymentSessionService แปลงเป็นราคา/ระยะเวลาเอง
  // เพื่อไม่ให้ client กำหนดยอดเงินได้เอง — createOrReuse จะ fallback เป็น MONTHLY ถ้าค่าที่ส่งมาไม่รู้จัก
  const requestedPlan = req.body?.plan === "YEARLY" ? "YEARLY" : "MONTHLY";
  const status = await subscriptionService.getStatusView(uid).catch(() => ({ plan: PLAN.FREE, active: false }));
  if (status.active) return res.json({ alreadyPremium: true, expiresAt: status.expiresAt });
  const { session } = await paymentSessionService.createOrReuse(uid, requestedPlan);
  const qr = qrService.generateForSession(session);
  if (!qr.available) return res.status(503).json({ error: "ยังไม่พร้อมรับชำระเงิน กรุณาติดต่อผู้ดูแลระบบ", note: qr.note });
  res.json({
    sessionId: session.id,
    referenceId: session.referenceId,
    plan: session.plan ?? requestedPlan,
    months: session.months ?? (requestedPlan === "YEARLY" ? 12 : 1),
    amount: session.amount,
    expiresAt: session.expiresAt,
    qrImageUrl: `/qr/${session.id}.png`
  });
});
// รับสลิป (base64) จากหน้าเว็บ แล้ววิ่งผ่าน OCR + verify path เดียวกับฝั่ง LINE (paymentTransactionService.submitAndVerify)
// จำกัดขนาด body ไว้ที่ 8mb พอสำหรับรูปสลิปถ่ายจากมือถือ (ไม่ใช้ multer เพราะ client ส่งเป็น JSON base64 ตรงไปตรงมา)
app.post("/api/premium/slip", express.json({ limit: "8mb" }), async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u;
  const { sessionId, mime, base64 } = req.body ?? {};
  if (!sessionId || !mime || !base64) return res.status(400).json({ error: "ข้อมูลสลิปไม่ครบ" });
  if (!/^image\/(png|jpe?g|webp)$/i.test(mime)) return res.status(400).json({ error: "รองรับเฉพาะไฟล์รูปภาพ (jpg/png/webp)" });

  const validation = await paymentSessionService.validateForUpload(sessionId, uid);
  if (!validation.ok) {
    const reasonMsg = {
      EXPIRED: "รายการชำระเงินหมดอายุแล้ว กรุณากดสมัครใหม่อีกครั้ง",
      USER_MISMATCH: "ไม่พบรายการชำระเงินนี้สำหรับบัญชีของคุณ",
      ALREADY_CONSUMED: "รายการนี้ถูกใช้ไปแล้ว กรุณากดสมัครใหม่หากต้องการสมัครอีกครั้ง",
      NOT_FOUND: "ไม่พบรายการชำระเงิน กรุณากดสมัครใหม่อีกครั้ง"
    }[validation.reason] ?? "ไม่พบรายการชำระเงิน กรุณากดสมัครใหม่อีกครั้ง";
    return res.status(409).json({ error: reasonMsg, reason: validation.reason });
  }

  let ocrData = null;
  try {
    // รูปจากมือถือที่อัปโหลดผ่านเว็บมักมีความละเอียดสูงมาก (ต่างจากฝั่ง LINE ที่ downloadLineImage() ย่อให้แล้วเสมอ)
    // ส่ง base64 ดิบตรง ๆ ให้ VLM ทำให้ payload ใหญ่เกินไปหรือถูกย่อคุณภาพต่ำฝั่ง provider เอง ส่งผลให้อ่านชื่อ/เลขอ้างอิงผิดบ่อย
    // ย่อขนาดให้เหมือนเส้นทาง LINE ก่อนเสมอ (1600px, quality 82) เพื่อให้ผลอ่านสม่ำเสมอกันทั้งสองช่องทาง
    const rawBuffer = Buffer.from(base64, "base64");
    const resized = await sharp(rawBuffer).rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
    const resizedBase64 = resized.toString("base64");
    ocrData = await readSlip(ai, visionModel, "image/jpeg", resizedBase64, {
      onUsage: ({ model, usage }) => tokenUsageService.record({ userId: uid, feature: "slip_ocr", model, usage })
    });
    // แนบรูปสลิปย่อขนาดเล็กติดไปกับ ocrData เหมือนฝั่ง LINE (lineHandlers.js handleSlipImage) — เดิม endpoint นี้ไม่เคยแนบเลย
    // ทำให้สลิปที่อัปโหลดผ่านเว็บ (หน้า Pro) ไม่มีรูปให้แอดมินเทียบตอนตรวจสอบ ต่างจากสลิปที่ส่งผ่านแชท LINE
    if (ocrData) ocrData.slipImageBase64 = await makeSlipThumbnail(rawBuffer);
  } catch (error) {
    console.error("Web slip OCR failed:", error.message);
    return res.status(502).json({ error: "ระบบประมวลผลภาพใช้เวลานานกว่าปกติ กรุณาลองใหม่อีกครั้ง" });
  }
  if (!ocrData) return res.status(422).json({ error: "อ่านข้อมูลจากสลิปนี้ไม่ได้ ลองถ่ายให้เห็นยอดเงินและเลขอ้างอิงชัด ๆ อีกครั้ง" });

  const result = await paymentTransactionService.submitAndVerify({ userId: uid, paymentSession: validation.session, ocrData });
  await paymentSessionService.consume(validation.session.id);
  if (result.outcome === TX_STATUS.VERIFIED) await richMenuService.switchTo(uid, "PREMIUM").catch(() => {});

  const messages = {
    [TX_STATUS.VERIFIED]: "ชำระเงินสำเร็จ 🎉 ตอนนี้คุณเป็นสมาชิก Premium แล้ว",
    [TX_STATUS.PENDING_REVIEW]: "ได้รับสลิปแล้ว ระบบกำลังตรวจสอบเพิ่มเติม เจ้าหน้าที่จะยืนยันให้เร็วที่สุด กรุณารอการแจ้งเตือนอีกครั้ง 🙏",
    [TX_STATUS.REJECTED]: "ไม่สามารถยืนยันการชำระเงินได้ กรุณาตรวจสอบสลิปและลองใหม่อีกครั้ง",
    [TX_STATUS.DUPLICATE]: "สลิปนี้ถูกใช้งานไปแล้ว"
  };
  res.json({ outcome: result.outcome, message: messages[result.outcome] ?? messages[TX_STATUS.REJECTED] });
});
app.get("/api/dashboard", async (req, res) => {
  if (!allowed(req)) return res.sendStatus(401);
  const uid = req.query.u;
  const user = await getUser(uid), current = user.transactions.filter((tx) => sameMonth(tx.createdAt)), t = totals(current);
  const categories = Object.entries(current.filter((tx) => tx.type === "expense").reduce((o, tx) => ({ ...o, [tx.category]: (o[tx.category] ?? 0) + tx.amount }), {})).map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount);
  const now = new Date(), history = Array.from({ length: 6 }, (_, index) => { const d = new Date(now.getFullYear(), now.getMonth() - (5 - index), 1), p = parts(d), total = totals(user.transactions.filter((tx) => sameMonth(tx.createdAt, p.year, p.month))); return { label: new Intl.DateTimeFormat("th-TH", { month: "short", timeZone: "Asia/Bangkok" }).format(d), ...total }; });
  // โปรไฟล์สำหรับหัวการ์ด "สรุป": แชทกลุ่มไม่ดึงชื่อ/รูปจริงมาโชว์ (กันข้อมูลส่วนตัวรั่วถ้ามีคนแอบดูหน้าจอ) ใช้ label กองกลางแทน
  // แชท 1:1 ดึงชื่อ+รูปโปรไฟล์ LINE จริงมาแสดงแทนชื่อบอทเดิม
  const groupLink = await groupLinkService.getRaw(uid).catch(() => null);
  const statusUid = groupLink?.ownerId ?? uid;
  const [profile, planStatus] = await Promise.all([
    groupLink ? Promise.resolve(null) : getLineProfile(uid),
    subscriptionService.getStatusView(statusUid).catch(() => ({ plan: PLAN.FREE, active: false }))
  ]);
  res.json({
    label: `ข้อมูลเดือน ${new Intl.DateTimeFormat("th-TH", { month: "long", year: "numeric", timeZone: "Asia/Bangkok" }).format(now)}`,
    income: t.income, expense: t.expense, balance: t.income - t.expense, categories, history,
    recent: [...user.transactions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 30).map((tx) => ({ ...tx, date: new Intl.DateTimeFormat("th-TH", { dateStyle: "short", timeZone: "Asia/Bangkok" }).format(new Date(tx.createdAt)) })),
    profile: {
      displayName: groupLink ? "กองกลางของกลุ่ม" : (profile?.displayName ?? null),
      pictureUrl: groupLink ? null : (profile?.pictureUrl ?? null),
      isGroup: Boolean(groupLink),
      plan: planStatus.plan ?? PLAN.FREE,
      active: Boolean(planStatus.active)
    }
  });
});
// เรนเดอร์ QR ของ payment session เป็นภาพ PNG จริง เพื่อให้ LINE Image Message ใช้ originalContentUrl/
// previewImageUrl ชี้มาที่นี่ได้ (LINE ต้องการ URL รูปภาพที่เข้าถึงได้จริง จะส่ง payload string ตรง ๆ ไม่ได้)
app.get("/qr/:sessionId.png", async (req, res) => {
  try {
    const session = await paymentSessionService.getById(req.params.sessionId);
    if (!session) return res.sendStatus(404);
    const qr = qrService.generateForSession(session);
    if (!qr.available) return res.sendStatus(404);
    res.set({ "content-type": "image/png", "cache-control": "no-store" });
    await QRCode.toFileStream(res, qr.payload, { type: "png", width: 500, margin: 2 });
  } catch (error) {
    console.error("QR image render failed:", error.message);
    res.sendStatus(500);
  }
});
app.post("/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  if (!signatureValid(req.body, req.get("x-line-signature"))) return res.sendStatus(401);
  res.sendStatus(200); const payload = JSON.parse(req.body.toString("utf8"));
  for (const event of payload.events ?? []) {
   try { // กันทั้งก้อน: ถ้า step ไหนใน event นี้ throw ไม่คาด (เช่น Firestore ล่มชั่วคราว) จะได้ไม่ทำให้ process ทั้งตัวตายไปด้วย (unhandled rejection)
         // ทำให้ event ถัดไป/ข้อความถัดไปยังตอบได้ปกติ และเห็น error จริงใน log แทนที่จะเงียบสนิทไม่มีอะไรขึ้นเลย
    // --- ผู้ใช้แอดบอทเป็นเพื่อนใหม่ (1-1 chat) — คนละ event กับ "join" (นั่นคือถูกเชิญเข้ากลุ่ม/ห้อง ดูด้านล่าง) ---
    if (event.type === "follow") {
      const uid = event.source?.userId;
      if (!uid) continue;
      try { await replyMessages(event.replyToken, [followWelcomeFlexMessage()]); }
      catch (error) { console.error("Follow welcome message failed:", error.message); }
      continue;
    }
    // --- บอทถูกเชิญเข้ากลุ่ม/ห้อง: เริ่มรอยืนยันเจ้าของ (spec: กลุ่มจดบัญชี) ---
    if (event.type === "join") {
      const groupId = event.source?.groupId ?? event.source?.roomId;
      if (!groupId) continue;
      try {
        await groupLinkService.startPending(groupId);
        await replyMessages(event.replyToken, [groupWelcomeFlexMessage()]);
      } catch (error) { console.error("Group join handling failed:", error.message); }
      continue;
    }
    // --- บอทถูกเตะ/ออกจากกลุ่มเอง: เคลียร์สถานะ link ทิ้ง ---
    if (event.type === "leave") {
      const groupId = event.source?.groupId ?? event.source?.roomId;
      if (!groupId) continue;
      try { await groupLinkService.removeLink(groupId); } catch (error) { console.error("Group leave cleanup failed:", error.message); }
      continue;
    }
    // --- ปุ่ม "รายรับ/รายจ่าย" หลังอ่านสลิป (ดู receiptConfirmFlexMessage) — ยังไม่เคยบันทึก tx จริงจนกว่าจะถึงตรงนี้ ---
    if (event.type === "postback") {
      const data = event.postback?.data ?? "";
      const params = new URLSearchParams(data);
      // --- ปุ่ม "จดเลย" บนการ์ด quickLogFlexMessage (ปุ่มจากคำสั่ง "จดรายการ" บน Rich Menu) ---
      // postback ไม่โผล่ข้อความในแชท ตอบกลับด้วยข้อความแนะนำวิธีพิมพ์ ให้ผู้ใช้พิมพ์เอง
      // (ไม่ใส่ quick reply แบบ action type "message" เพราะกดแล้วข้อความจะถูกส่งเข้าแชททันที เหมือนปุ่ม message เดิม
      // ขัดกับเจตนา "ครีน ไม่มีข้อความไปโผล่ก่อน" — ปล่อยให้ผู้ใช้พิมพ์เองในช่องแชทแทน)
      if (params.get("quicklog") === "1") {
        const pbSourceType = event.source?.type;
        const pbIsGroupChat = pbSourceType === "group" || pbSourceType === "room";
        const prefix = pbIsGroupChat ? "/บอท " : "";
        const example1 = `${prefix}ข้าวมันไก่ 50`;
        const example2 = `${prefix}เงินเดือน 20000`;
        const message = { type: "text", text: `พิมพ์บอกยายได้เลยค่ะ เช่น\n- ${example1}\n- ${example2}\n\nยายจะจดและจัดประเภทให้อัตโนมัติค่ะ` };
        try { await replyMessages(event.replyToken, [message]); } catch (error) { console.error("Could not reply", error.message); }
        continue;
      }
      // --- ปุ่มเลือกแผนสมัคร Premium (รายเดือน/รายปี) บนการ์ด planPickerFlexMessage ---
      if (params.has("pn_plan")) {
        const planKey = params.get("pn_plan") === "YEARLY" ? "YEARLY" : "MONTHLY";
        const pbSourceType = event.source?.type;
        const pbUserId = pbSourceType === "group" || pbSourceType === "room" ? null : event.source?.userId;
        const messages = [];
        if (!pbUserId) messages.push({ type: "text", text: "สมัคร Premium ทำได้เฉพาะแชทส่วนตัวกับยายจันทร์เท่านั้นนะ" });
        else {
          let result;
          try { result = await subLineHandlers.handlePlanSelected(pbUserId, planKey); }
          catch (error) { console.error("Plan selected postback failed", error.message); result = { text: "เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง" }; }
          if (result.qrImageUrl) messages.push(qrImageMessage(result.qrImageUrl));
          messages.push({ type: "text", text: result.text.slice(0, 4900) });
        }
        try { await replyMessages(event.replyToken, messages); } catch (error) { console.error("Could not reply", error.message); }
        continue;
      }
      // --- ปุ่ม "ลบ" บนการ์ดจดสำเร็จ (ดู txFlexMessage) — ลบรายการทันที ไม่ถามยืนยันซ้ำ ---
      if (params.has("delete_tx")) {
        const txId = params.get("delete_tx");
        const delUserId = params.get("u");
        let message;
        if (!txId || !delUserId) message = noticeFlexMessage("ข้อมูลรายการหมดอายุแล้ว", "info");
        else {
          try {
            const user = await getUser(delUserId);
            const index = (user.transactions ?? []).findIndex((t) => t.id === txId);
            if (index === -1) message = noticeFlexMessage("ไม่พบรายการนี้แล้ว อาจถูกลบไปก่อนหน้านี้", "info");
            else {
              const [removed] = user.transactions.splice(index, 1);
              await saveUser(delUserId, user);
              message = noticeFlexMessage(`ลบแล้ว: ${removed.description} ${money(removed.amount)} บาท`, "success");
            }
          } catch (error) { console.error("Delete tx postback failed", error.message); message = noticeFlexMessage("เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง", "error"); }
        }
        try { await replyMessages(event.replyToken, [message]); } catch (error) { console.error("Could not reply", error.message); }
        continue;
      }
      if (params.get("slip_type") === "income" || params.get("slip_type") === "expense") {
        const pbSourceType = event.source?.type;
        const pbIsGroupChat = pbSourceType === "group" || pbSourceType === "room";
        const pbUserId = pbIsGroupChat ? (event.source?.groupId ?? event.source?.roomId) : event.source?.userId;
        if (!pbUserId) continue;
        let message;
        try {
          const type = params.get("slip_type");
          const step = params.get("slip_step") ?? "save"; // เดิมไม่มี step, บันทึกทันที — เผื่อ postback เก่าที่ยังไม่มี slip_step ค้างอยู่ในมือถือผู้ใช้ ให้ default เป็น "save" (พฤติกรรมเดิม)
          const merchant = decodeURIComponent(params.get("m") ?? "อื่น ๆ").slice(0, 120) || "อื่น ๆ";
          const amount = Number(params.get("a"));
          const authorId = params.get("aid") ?? event.source?.userId ?? null;
          if (!Number.isFinite(amount) || amount <= 0) message = "ข้อมูลสลิปหมดอายุแล้ว ลองส่งรูปใหม่อีกครั้ง";
          else if (step === "category") {
            // ปุ่ม "รายจ่าย" ถูกกด -> ยังไม่บันทึก แสดงการ์ดเลือกหมวดหมู่ต่อก่อน (ดู categoryPickerFlexMessage)
            const pbUser = await getUser(pbUserId);
            message = categoryPickerFlexMessage(merchant, amount, { authorId, categoryTheme: pbUser.confirmMessagePrefs?.categoryTheme, showAiPickButton: pbUser.confirmMessagePrefs?.showAiPickButton });
          } else {
            const category = decodeURIComponent(params.get("c") ?? ""); // ว่างได้ถ้ากด "ให้ยายเลือกให้" หรือเป็นรายรับ (ไม่มี c เลย)
            const { user, tx } = await saveConfirmedSlipTx({ userId: pbUserId, type, merchant, amount, category, authorId, isGroupChat: pbIsGroupChat });
            // confirmMessagePrefs ใช้ได้ทั้งกลุ่มและแชทส่วนตัว (ฟีเจอร์ Premium) — ผู้ใช้ที่ไม่เคยตั้งค่าจะได้ default เดิมอยู่แล้ว (ดู defaultConfirmMessagePrefs)
            message = txFlexMessage(tx, { budget: budgetProgressFor(user, tx), dashboardUrl: dashboardEditUrl(pbUserId), userId: pbUserId, prefs: user.confirmMessagePrefs });
          }
        } catch (error) { console.error("Slip postback confirm failed", error.message); message = "เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง"; }
        try { await (typeof message === "string" ? reply(event.replyToken, message) : replyMessages(event.replyToken, [message])); } catch (error) { console.error("Could not reply", error.message); }
      }
      continue;
    }
    if (event.type !== "message") continue;
    const sourceType = event.source?.type; // "user" | "group" | "room"
    const isGroupChat = sourceType === "group" || sourceType === "room";
    // ในกลุ่ม/ห้อง: รายการทั้งหมดเข้ากองกลางเดียวกันที่คีย์ด้วย groupId/roomId
    // ผู้จดแต่ละคนแยกด้วย authorId (LINE userId ของคนที่พิมพ์จริง — ไม่ใช่ userId ของกลุ่ม)
    const userId = isGroupChat ? (event.source?.groupId ?? event.source?.roomId) : event.source?.userId;
    const authorId = event.source?.userId ?? null; // มีเฉพาะตอนอยู่ในกลุ่ม/ห้อง (1:1 ไม่ต้องใช้ค่านี้)
    if (!userId) continue;

    // --- ในกลุ่ม/ห้อง: ข้อความตัวอักษรต้องขึ้นต้นด้วย "/บอท" เสมอ ไม่งั้นเงียบสนิท ไม่อ่านไม่ตอบ (spec: กลุ่มจดบัญชี) ---
    // รูปภาพไม่ผ่านเงื่อนไขนี้ (แนบ prefix กับรูปพร้อมกันไม่ได้) — คุมด้วย groupLinkService.consumeReceiptWait แทน (ดูด้านล่าง)
    if (isGroupChat && event.message?.type === "text") {
      const original = event.message.text; // mention.mentionees[].index อ้างอิงตำแหน่งตัวอักษรใน text ต้นฉบับนี้เท่านั้น (ห้าม trim ก่อนคำนวณ offset)
      const trimmedOriginal = original.trim();
      const stripped = stripBotPrefix(trimmedOriginal);
      if (stripped === null) continue; // ไม่มี "/บอท" นำหน้า -> ไม่ทำอะไรเลย
      // offset = ตำแหน่งเริ่มต้นของเนื้อความที่เหลือ (stripped) เมื่อเทียบกับ original ต้นฉบับ
      // หา index ของ "stripped" ใน "original" ตรง ๆ (กันกรณีมี whitespace นำหน้า/ระหว่าง prefix กับเนื้อหาไม่เท่ากัน)
      const offset = original.indexOf(stripped, original.indexOf(BOT_PREFIX));
      event.message.text = stripped; // ตัด prefix ออก แล้วปล่อยให้ logic เดิมด้านล่างทำงานเหมือน 1:1
      if (event.message.mention?.mentionees?.length && offset >= 0) {
        event.message.mention = {
          mentionees: event.message.mention.mentionees
            .map((m) => ({ ...m, index: m.index - offset }))
            .filter((m) => m.index >= 0)
        };
      }
    }

    if (event.message?.type === "image" && isGroupChat) {
      // ในกลุ่ม รูปภาพจะถูกอ่านก็ต่อเมื่อ "เพิ่งพิมพ์ /บอท สลิป มาก่อน" เท่านั้น (consumeReceiptWait เช็คทั้งคนส่งและเวลา)
      // ไม่มีการสมัคร/จ่าย Premium ในกลุ่มเลย จึงไม่ต้องพึ่ง uploadSessionService/paymentSession แบบ 1:1
      let message;
      try {
        const waiting = await groupLinkService.consumeReceiptWait(userId, authorId);
        if (!waiting) { continue; } // ไม่มีใครสั่ง "/บอท สลิป" ไว้ก่อน (หรือหมดเวลาแล้ว) -> เพิกเฉยรูปนี้ทั้งหมด
        if (!ai || !visionModel) message = noticeFlexMessage("ยังไม่ได้ตั้งค่าโมเดล AI แบบอ่านรูปภาพ (ตั้งค่า OPENAI_VISION_MODEL หรือ OPENAI_MODEL ที่รองรับรูปภาพใน .env) ตอนนี้พิมพ์รายการแทนได้ก่อน เช่น /บอท กาแฟ 60", "info");
        else {
          // ไม่มี "..." กำลังพิมพ์ในกลุ่ม/ห้อง เพราะ LINE ไม่รองรับ loading animation นอกแชท 1:1 (ทำได้แค่แชทเดี่ยวเท่านั้น)
          // เลยตอบข้อความสั้น ๆ ผ่าน reply token ก่อนแทน (ใช้ได้แค่ครั้งเดียว) แล้วค่อย push ผลลัพธ์จริงตามหลัง
          try { await reply(event.replyToken, "รอยายอ่านรูปแป๊บนึงนะจ๊ะ 👀"); } catch (error) { console.error("Could not reply", error.message); }
          try {
            const { mime, base64 } = await downloadLineImage(event.message.id);
            const result = await readReceipt(mime, base64);
            if (result.error === "system") message = noticeFlexMessage("ตอนนี้ระบบอ่านภาพขัดข้องชั่วคราว ไม่เกี่ยวกับความชัดของรูปเลย ลองส่งรูปเดิมอีกครั้งใน 1-2 นาที หรือพิมพ์รายการเองแทนได้เลย เช่น /บอท กาแฟ 60", "error");
            else if (result.error === "unreadable") message = noticeFlexMessage("อ่านยอดเงินจากใบเสร็จนี้ไม่ได้ ลองถ่ายให้เห็นยอดรวมชัด ๆ อีกครั้ง หรือพิมพ์รายการเองแทนได้ เช่น /บอท กาแฟ 60", "error");
            // ธีมสีของกลุ่มผูกกับ confirmMessagePrefs ของตัวกลุ่มเอง (userId ที่นี่คือ groupId) เหมือนกับที่หน้า confirm-message ใช้ isGroup เช็ค
            else message = receiptConfirmFlexMessage(result.receipt, { authorId, theme: (await getUser(userId)).confirmMessagePrefs?.theme }); // ยังไม่บันทึก รอผู้ใช้กดยืนยันรายรับ/รายจ่ายก่อน (ดู postback handler)
          } catch (error) { console.error("Receipt read failed", error.message); message = noticeFlexMessage("ระบบประมวลผลภาพใช้เวลานานกว่าปกติ กรุณาลองใหม่อีกครั้ง", "error"); }
          try { await push(userId, message); } catch (error) { console.error("Could not push", error.message); }
          continue;
        }
      } catch (error) { console.error("Group image handling failed", error.message); message = noticeFlexMessage("ระบบประมวลผลภาพใช้เวลานานกว่าปกติ กรุณาลองใหม่อีกครั้ง", "error"); }
      try { await (typeof message === "string" ? reply(event.replyToken, message) : replyMessages(event.replyToken, [message])); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }
    if (event.message?.type === "image") {
      // 1:1 เดิม: รูปภาพอาจเป็น "สลิปการชำระเงิน Premium" (ถ้ามี upload_session ค้างรออยู่) หรือ "ใบเสร็จ" (ฟีเจอร์ Premium)
      // การตัดสินใจว่าเป็นแบบไหน และการตรวจสิทธิ์ Premium เกิดที่ backend เสมอ ไม่เชื่อ Rich Menu ที่ผู้ใช้กดมา (spec §16)
      // ทั้งสองเส้นทางเรียก AI อ่านรูป (readSlip/readReceipt) ซึ่งมักใช้เวลาหลายวินาที จึงโชว์ "..." ให้เห็นทันทีที่รู้ว่าเป็นรูปภาพ
      // ไม่ต้องรอผลว่าจะเป็นสลิปหรือใบเสร็จก่อน เพราะยิงแบบ fire-and-forget (ไม่ await) ไม่เสียเวลาจริง
      startLoadingAnimation(event.source?.userId);
      let message;
      try {
        const routing = await subLineHandlers.handleReceiptOrSlipImage(userId, () => downloadLineImage(event.message.id));
        if (routing.type === "slip") {
          message = routing.message;
        } else if (routing.type === "premium_denied") {
          message = routing.message;
        } else {
          // routing.type === "receipt" && routing.isPremium === true -> ฟีเจอร์เดิม: อ่านใบเสร็จบันทึกบัญชี
          if (!ai || !visionModel) message = noticeFlexMessage("ยังไม่ได้ตั้งค่าโมเดล AI แบบอ่านรูปภาพ (ตั้งค่า OPENAI_VISION_MODEL หรือ OPENAI_MODEL ที่รองรับรูปภาพใน .env) ตอนนี้พิมพ์รายการแทนได้ก่อน เช่น กาแฟ 60", "info");
          else {
            try {
              const { mime, base64 } = await downloadLineImage(event.message.id);
              const result = await readReceipt(mime, base64);
              if (result.error === "system") message = noticeFlexMessage("ตอนนี้ระบบอ่านภาพขัดข้องชั่วคราว ไม่เกี่ยวกับความชัดของรูปเลย ลองส่งรูปเดิมอีกครั้งใน 1-2 นาที หรือพิมพ์รายการเองแทนได้เลย เช่น กาแฟ 60", "error");
              else if (result.error === "unreadable") message = noticeFlexMessage("อ่านยอดเงินจากใบเสร็จนี้ไม่ได้ ลองถ่ายให้เห็นยอดรวมชัด ๆ อีกครั้ง หรือพิมพ์รายการเองแทนได้ เช่น กาแฟ 60", "error");
              else message = receiptConfirmFlexMessage(result.receipt, { theme: (await getUser(userId)).confirmMessagePrefs?.theme }); // ยังไม่บันทึก รอผู้ใช้กดยืนยันรายรับ/รายจ่ายก่อน (ดู postback handler)
            } catch (error) { console.error("Receipt read failed", error.message); message = noticeFlexMessage("ระบบประมวลผลภาพใช้เวลานานกว่าปกติ กรุณาลองใหม่อีกครั้ง", "error"); }
          }
        }
      } catch (error) { console.error("Image handling failed", error.message); message = noticeFlexMessage("ระบบประมวลผลภาพใช้เวลานานกว่าปกติ กรุณาลองใหม่อีกครั้ง", "error"); }
      try { await (typeof message === "string" ? reply(event.replyToken, message) : replyMessages(event.replyToken, [message])); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }
    if (event.message?.type !== "text") continue;
    const text = event.message.text.trim();

    // --- คำสั่งลับแอดมิน (เฉพาะแชทส่วนตัว 1:1 กับบอท): พิมพ์ "แอดมิน" -> บอทถามรหัสผ่าน -> ข้อความถัดไปคือรหัสผ่าน ---
    // รหัสผ่านชุดนี้เป็นรหัสร่วมตัวเดียว (ADMIN_CHAT_PASSWORD) คนละชุดกับ /admin เว็บ (username+password hash เฉพาะคน + signed cookie)
    // ใช้แค่กันคนทั่วไปเรียกดูสรุปโทเค็นผ่านแชทเฉย ๆ ไม่ใช่ auth หลักของระบบ Premium/Payment (ดู adminChatAuth.js)
    if (!isGroupChat && text === "แอดมิน") {
      try { await adminChatAuthService.startPending(userId); } catch (error) { console.error("Start admin pending failed", error.message); }
      try { await reply(event.replyToken, "กรุณาพิมพ์รหัสผ่านแอดมิน"); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }
    if (!isGroupChat && (await adminChatAuthService.isPending(userId).catch(() => false))) {
      try { await adminChatAuthService.consume(userId); } catch (error) { console.error("Consume admin pending failed", error.message); }
      let message;
      if (text === ADMIN_CHAT_PASSWORD) {
        await auditLog({ userId, eventType: AUDIT_EVENTS.ADMIN_CHAT_AUTH_SUCCEEDED });
        try { message = await buildTokenUsageSummaryText(); } catch (error) { console.error("Token usage summary failed", error.message); message = "เกิดข้อผิดพลาดตอนสรุปข้อมูล กรุณาลองใหม่อีกครั้ง"; }
      } else {
        await auditLog({ userId, eventType: AUDIT_EVENTS.ADMIN_CHAT_AUTH_FAILED });
        message = "รหัสผ่านไม่ถูกต้อง";
      }
      try { await reply(event.replyToken, message); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }

    // --- คำสั่งเฉพาะกลุ่ม: ยืนยันความเป็นเจ้าของ (spec: กลุ่มจดบัญชี) ---
    if (isGroupChat && text === "ยืนยันเจ้าของ") {
      let message;
      try {
        const result = await groupLinkService.confirmOwner(userId, authorId);
        if (result.ok) {
          message = noticeFlexMessage("ยืนยันสำเร็จ กลุ่มนี้ปลดล็อกฟีเจอร์ Premium แล้ว (ใช้ได้เฉพาะในกลุ่มนี้เท่านั้น)\n\nทุกคำสั่งต้องขึ้นต้นด้วย \"/บอท\" เสมอ เช่น \"/บอท กาแฟ 60\"", "success");
        } else if (result.reason === "NOT_PREMIUM") {
          message = noticeFlexMessage("บัญชีของคุณยังไม่ใช่ Premium ยายจันทร์ขอตัวออกจากกลุ่มนี้นะคะ 🙏\nถ้าอยากใช้งานฟีเจอร์นี้ ต้องสมัคร Premium แบบส่วนตัวกับยายจันทร์ก่อน (แชท 1:1 พิมพ์ \"สมัครพรีเมียม\")", "error");
          try { await replyMessages(event.replyToken, [message]); } catch (error) { console.error("Could not reply", error.message); }
          try { await leaveGroup(userId); await groupLinkService.markLeft(userId); } catch (error) { console.error("Leaving group after rejection failed:", error.message); }
          continue;
        } else if (result.reason === "EXPIRED") {
          message = noticeFlexMessage("หมดเวลายืนยันแล้ว ยายจันทร์ขอตัวออกจากกลุ่มนี้นะคะ 🙏 เชิญเข้ามาใหม่ได้เลยถ้าต้องการลองอีกครั้ง", "error");
          try { await replyMessages(event.replyToken, [message]); } catch (error) { console.error("Could not reply", error.message); }
          try { await leaveGroup(userId); await groupLinkService.markLeft(userId); } catch (error) { console.error("Leaving group after expiry failed:", error.message); }
          continue;
        } else {
          message = noticeFlexMessage("กลุ่มนี้ยืนยันเจ้าของไปแล้ว หรือไม่มีคำขอที่รอยืนยันอยู่", "info");
        }
      } catch (error) { console.error("Confirm owner failed", error.message); message = noticeFlexMessage("เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง", "error"); }
      try { await replyMessages(event.replyToken, [message]); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }

    // --- คำสั่งเฉพาะกลุ่ม: ตอบคำถาม "ยังอยากให้อยู่ต่อไหม" หลัง Premium ของเจ้าของกลุ่มหมดอายุ (ดู cron ด้านบนที่เรียก askReconfirm) ---
    // "/บอท ยืนยันต่อ" -> ต้องเป็น Premium จริง ณ ตอนนี้ ถึงจะกลับมาใช้ได้ (ไม่มี deadline ในการตอบ)
    // "/บอท ยืนยันต่อ ไม่" -> ปฏิเสธ บอทออกจากกลุ่มทันที
    if (isGroupChat && (text === "ยืนยันต่อ" || text === "ยืนยันต่อ ไม่")) {
      let message;
      try {
        if (text === "ยืนยันต่อ ไม่") {
          const result = await groupLinkService.declineReconfirm(userId, authorId);
          if (result.ok) {
            message = noticeFlexMessage("รับทราบค่ะ ยายจันทร์ขอตัวออกจากกลุ่มนี้นะคะ 🙏 ขอบคุณที่ใช้งานกันมานะคะ", "info");
            try { await replyMessages(event.replyToken, [message]); } catch (error) { console.error("Could not reply", error.message); }
            try { await leaveGroup(userId); await groupLinkService.markLeft(userId); } catch (error) { console.error("Leaving group after decline failed:", error.message); }
            continue;
          } else {
            message = noticeFlexMessage("ตอนนี้ไม่มีคำถามที่รอตอบอยู่ค่ะ", "info");
          }
        } else {
          const result = await groupLinkService.reconfirmOwner(userId, authorId);
          if (result.ok) {
            message = noticeFlexMessage("ยืนยันสำเร็จ ยายจันทร์อยู่ต่อและปลดล็อกฟีเจอร์ Premium ให้กลุ่มนี้แล้วค่ะ 🎉", "success");
          } else if (result.reason === "NOT_PREMIUM") {
            message = noticeFlexMessage("บัญชีของคุณยังไม่ใช่ Premium นะคะ ต้องสมัคร/ต่ออายุ Premium แบบ 1:1 กับยายจันทร์ก่อน (พิมพ์ \"สมัครพรีเมียม\") แล้วค่อยกลับมาพิมพ์ \"/บอท ยืนยันต่อ\" ในกลุ่มนี้อีกครั้ง", "error");
          } else {
            message = noticeFlexMessage("ตอนนี้ไม่มีคำถามที่รอตอบอยู่ค่ะ", "info");
          }
        }
      } catch (error) { console.error("Reconfirm failed", error.message); message = noticeFlexMessage("เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง", "error"); }
      try { await replyMessages(event.replyToken, [message]); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }

    // --- คำสั่งเฉพาะกลุ่ม: ระบบหนี้ระหว่างสมาชิก (spec: กลุ่มจดบัญชี) ---
    // รูปแบบ: "@ชื่อ ติดหนี้ 100 ค่าข้าว" หรือ "@ชื่อ ติดหนี้ 100 ค่าข้าว 5/9" (5/9 = วันครบกำหนดคืน, วัน/เดือน, ปีปัจจุบันเสมอ)
    // ต้องมี mention ของสมาชิกในกลุ่ม (ไม่ใช่ตัวบอทเอง) — LINE ส่ง mention.mentionees[].userId มาให้ใน webhook เมื่อมีการแท็ก
    // ฟีเจอร์นี้ใช้ได้ทั้งกลุ่ม Premium และไม่ Premium (เป็นแค่บันทึกความจำช่วยจำ ไม่ใช่ฟีเจอร์ Premium)
    if (isGroupChat && /ติดหนี้/.test(text)) {
      let message;
      try {
        const mentionees = (event.message.mention?.mentionees ?? []).filter((m) => m.type === "user" && m.userId);
        if (!mentionees.length) {
          message = noticeFlexMessage("ต้องแท็กคนที่ติดหนี้ด้วยนะคะ เช่น \"/บอท @ชื่อ ติดหนี้ 100 ค่าข้าว\"", "error");
        } else {
          const debtorId = mentionees[0].userId;
          if (debtorId === authorId) {
            message = noticeFlexMessage("แท็กตัวเองไม่ได้นะคะ ต้องเป็นคนอื่นที่ติดหนี้กับคุณ", "error");
          } else {
            // ตัดส่วนที่เป็น mention text ออกก่อน (เช่น "@ชื่อ ") แล้วค่อยหา "ติดหนี้ <จำนวนเงิน> <หมายเหตุ> [d/m]"
            const withoutMentions = mentionees.reduce((acc, m) => acc.slice(0, m.index) + " ".repeat(m.length) + acc.slice(m.index + m.length), text);
            const match = withoutMentions.match(/ติดหนี้\s*([0-9][0-9,]*(?:\.\d{1,2})?)\s*([^\n]*)/);
            const amount = match ? Number(match[1].replaceAll(",", "")) : NaN;
            if (!match || !Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) {
              message = noticeFlexMessage("รูปแบบไม่ถูกต้องนะคะ ลองพิมพ์แบบนี้: \"/บอท @ชื่อ ติดหนี้ 100 ค่าข้าว\" (ใส่วันครบกำหนดคืนต่อท้ายได้ เช่น \"...ค่าข้าว 5/9\")", "error");
            } else {
              let rest = (match[2] ?? "").trim();
              let dueDate = null;
              // จับวันที่ท้ายข้อความแบบ d/m (ปีปัจจุบัน) ถ้ามี — เช่น "5/9" หรือ "05/09"
              const dateMatch = rest.match(/(\d{1,2})\/(\d{1,2})\s*$/);
              if (dateMatch) {
                const day = Number(dateMatch[1]), month = Number(dateMatch[2]);
                const year = new Date().getFullYear();
                const candidate = new Date(year, month - 1, day, 12);
                if (day >= 1 && day <= 31 && month >= 1 && month <= 12 && candidate.getMonth() === month - 1) {
                  dueDate = candidate;
                  rest = rest.slice(0, dateMatch.index).trim();
                }
              }
              const debt = await groupDebtService.addDebt({ groupId: userId, creditorId: authorId, debtorId, amount, note: rest, dueDate });
              const [debtorName, creditorName] = await Promise.all([
                getGroupMemberName(userId, debtorId),
                getGroupMemberName(userId, authorId)
              ]);
              message = debtFlexMessage(debt, { debtorName: debtorName ?? "สมาชิกกลุ่ม", creditorName: creditorName ?? "คุณ" });
            }
          }
        }
      } catch (error) { console.error("Add debt failed", error.message); message = noticeFlexMessage("เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง", "error"); }
      try { await replyMessages(event.replyToken, [message]); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }

    // "/บอท เคลียร์หนี้ @ชื่อ 100" — เคลียร์หนี้ 1 รายการที่ยังเปิดอยู่ (OPEN) ระหว่างคนพิมพ์คำสั่ง (creditor) กับคนที่ถูกแท็ก (debtor)
    // เฉพาะคนที่เป็นคนกำหนดหนี้ (creditorId เดิม) เท่านั้นที่เคลียร์ได้ — ถ้ามีหลายรายการตรงกัน เคลียร์รายการเก่าสุดก่อน (FIFO)
    if (isGroupChat && text.startsWith("เคลียร์หนี้")) {
      let message;
      try {
        const mentionees = (event.message.mention?.mentionees ?? []).filter((m) => m.type === "user" && m.userId);
        if (!mentionees.length) {
          message = noticeFlexMessage("ต้องแท็กคนที่จะเคลียร์หนี้ด้วยนะคะ เช่น \"/บอท เคลียร์หนี้ @ชื่อ\"", "error");
        } else {
          const debtorId = mentionees[0].userId;
          const openDebts = (await groupDebtService.listOpenByGroup(userId))
            .filter((d) => d.debtorId === debtorId && d.creditorId === authorId)
            .sort((a, b) => (toDate(a.createdAt)?.getTime() ?? 0) - (toDate(b.createdAt)?.getTime() ?? 0));
          if (!openDebts.length) {
            message = noticeFlexMessage("ไม่พบหนี้ที่ยังค้างอยู่ ซึ่งคุณเป็นคนกำหนดไว้กับสมาชิกคนนี้", "info");
          } else {
            const target = openDebts[0];
            const result = await groupDebtService.clearDebt({ debtId: target.id, groupId: userId, requestedByUserId: authorId });
            if (result.ok) message = noticeFlexMessage(`เคลียร์หนี้ ${money(target.amount)} บาทแล้วค่ะ`, "success");
            else if (result.reason === "NOT_CREDITOR") message = noticeFlexMessage("เคลียร์ได้เฉพาะคนที่เป็นคนกำหนดหนี้รายการนั้นเท่านั้นนะคะ", "error");
            else message = noticeFlexMessage("ไม่พบรายการหนี้นี้แล้ว หรือเคลียร์ไปแล้ว", "info");
          }
        }
      } catch (error) { console.error("Clear debt failed", error.message); message = noticeFlexMessage("เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง", "error"); }
      try { await replyMessages(event.replyToken, [message]); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }

    // --- Premium subscription commands: เช็คก่อน finance parser เสมอ เพื่อไม่ให้ "สมัครพรีเมียม" ถูกตีความเป็นรายการบัญชี ---
    // ห้ามสมัคร/ต่ออายุ Premium จากในกลุ่มเด็ดขาด (spec: ต้องไปสมัครแบบ 1:1 เท่านั้น) — งดคำสั่งนี้ในกลุ่ม
    if (!isGroupChat && (text === "สมัครพรีเมียม" || text === "แปลงร่างเป็น Pro")) {
      let result;
      try { result = await subLineHandlers.handleSubscribeCommand(userId); }
      catch (error) { console.error("Subscribe command failed", error.message); result = { alreadyPremium: false, error: true }; }
      const messages = [];
      if (result.error) messages.push({ type: "text", text: "เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง" });
      else if (result.alreadyPremium) messages.push({ type: "text", text: result.text.slice(0, 4900) });
      // ยังไม่ active -> โชว์การ์ดเลือกแผน (รายเดือน/รายปี) ก่อน ยังไม่สร้าง session ตรงนี้ (สร้างตอนกดเลือกแผนจากปุ่ม ดู pn_plan postback ด้านล่าง)
      else messages.push(planPickerFlexMessage(PLAN_CATALOG));
      try { await replyMessages(event.replyToken, messages); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }
    if (isGroupChat && (text === "สมัครพรีเมียม" || text === "แปลงร่างเป็น Pro")) {
      try { await replyMessages(event.replyToken, [noticeFlexMessage("สมัคร Premium ทำได้เฉพาะแชทส่วนตัวกับยายจันทร์เท่านั้นนะ ไปคุย 1:1 แล้วพิมพ์ \"สมัครพรีเมียม\" ได้เลย\n\nพอสมัครเสร็จแล้ว เชิญยายจันทร์เข้ากลุ่มนี้ (หรือกลุ่มอื่น) แล้วพิมพ์ \"/บอท ยืนยันเจ้าของ\" เพื่อปลดล็อก Premium ให้ทั้งกลุ่มได้เลย", "info")]); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }
    if (!isGroupChat && text === "ส่งสลิป") {
      let message;
      try { message = await subLineHandlers.handleSendSlipCommand(userId); }
      catch (error) { console.error("Send-slip command failed", error.message); message = "เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง"; }
      try { await replyMessages(event.replyToken, [noticeFlexMessage(message, "info")]); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }
    // ในกลุ่ม "/บอท สลิป" ใช้แค่เพื่อ "รอรับรูปใบเสร็จ" มาจดรายจ่ายกองกลาง (ต้องเป็นกลุ่ม Premium อยู่แล้วเท่านั้น)
    // คนละเรื่องกับ "ส่งสลิป" แบบ 1:1 ที่ผูกกับ payment_session ตอนสมัคร Premium — ในกลุ่มไม่มี payment_session ให้ผูก
    // จึงใช้ groupLinkService.openReceiptWait/consumeReceiptWait แทน uploadSessionService โดยสิ้นเชิง
    if (isGroupChat && text === "สลิป") {
      let message, tone = "info";
      try {
        const isPremiumGroup = await groupLinkService.isPremiumGroup(userId);
        if (!isPremiumGroup) { message = "กลุ่มนี้ยังไม่ได้ปลดล็อก Premium นะ (ต้องมีสมาชิก Premium เป็นเจ้าของกลุ่ม)\nไปสมัคร Premium แบบ 1:1 กับยายจันทร์ก่อน แล้วเชิญเข้ากลุ่มพร้อมพิมพ์ \"/บอท ยืนยันเจ้าของ\""; tone = "error"; }
        else { await groupLinkService.openReceiptWait(userId, authorId); message = "กรุณาส่งรูปใบเสร็จตามมาได้เลย 🧾"; }
      } catch (error) { console.error("Group slip command failed", error.message); message = "เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง"; tone = "error"; }
      try { await replyMessages(event.replyToken, [noticeFlexMessage(message, tone)]); } catch (error) { console.error("Could not reply", error.message); }
      continue;
    }

    const user = await getUser(userId);
    if (applyRecurring(user)) await saveUser(userId, user);
    let message;
    const helpText = isGroupChat
      ? "📒 ยายจันทร์พร้อมจดบัญชีกองกลางให้กลุ่มนี้\n\nทุกคำสั่งต้องขึ้นต้นด้วย \"/บอท\" เสมอ เช่น:\n/บอท กาแฟ 60\n/บอท เงินเดือน 15000\n/บอท สลิป (แล้วส่งรูปใบเสร็จตาม — ต้องมีสมาชิก Premium เป็นเจ้าของกลุ่มนี้ก่อน)\n/บอท สรุปวันนี้ | /บอท สรุปเดือนนี้ | /บอท ลบล่าสุด | /บอท เว็บ\n\nสมัคร Premium ต้องไปแชท 1:1 กับยายจันทร์เท่านั้น"
      : "📒 ยายจันทร์พร้อมจดบัญชีของคุณ (ข้อมูลของแต่ละคนแยกกันเป็นส่วนตัว)\n\nพิมพ์: กาแฟ 60\nรายรับ: เงินเดือน 15000\nถ่ายรูปใบเสร็จส่งมาได้เลย (ฟีเจอร์ Premium) ยายจันทร์จะอ่านยอดกับร้านค้าให้อัตโนมัติ\nคำสั่ง: สรุปวันนี้ | สรุปเดือนนี้ | ลบล่าสุด | เว็บ | สมัครพรีเมียม\nทุกวันอาทิตย์ยายจันทร์จะสรุปสัปดาห์ให้อัตโนมัติด้วย\n\nหรือถามยายจันทร์ได้เลย เช่น \"เดือนนี้ใช้เงินไปกับอะไรมากสุด\" ยายจันทร์เน้นตอบเรื่องการเงินเป็นหลัก แต่คุยเรื่องอื่นได้ด้วยนะ";
    // ปุ่ม "จดรายรับ/รายจ่าย" บน Rich Menu ส่งคำนี้มา — ตอบเป็นการ์ด Flex สวย ๆ พร้อมปุ่ม "จดเลย"
    // ปุ่ม "จดเลย" ใช้ action type "postback" (ดู "quicklog" handler ในบล็อก postback ด้านบนของไฟล์นี้)
    // กดแล้วไม่มีข้อความอะไรโผล่ในแชทฝั่งผู้ใช้ก่อน บอทตอบข้อความแนะนำกลับมาทันที ให้ผู้ใช้พิมพ์เอง
    // (ดู quickLogFlexMessage ด้านบน) ทำให้ฝั่งแชทของผู้ใช้ดูสะอาด ไม่มีคำว่า "จดเลย" ไปค้างอยู่ในประวัติแชท
    if (text === "จดรายการ") message = quickLogFlexMessage({ isGroupChat });
    else if (["เริ่ม", "ช่วยเหลือ", "help"].includes(text.toLowerCase())) message = helpText;
    else if (text === "สรุปวันนี้") message = summary(user.transactions.filter((tx) => sameDay(tx.createdAt)), "วันนี้");
    else if (text === "สรุปเดือนนี้") { const month = user.transactions.filter((tx) => sameMonth(tx.createdAt)); message = `${summary(month, "เดือนนี้")}\n\n${advice(month)}`; }
    else if (text === "ลบล่าสุด") { const tx = user.transactions.pop(); if (tx) { await saveUser(userId, user); message = noticeFlexMessage(`ลบแล้ว: ${tx.description} ${money(tx.amount)} บาท`, "success"); } else message = noticeFlexMessage("ยังไม่มีรายการให้ลบ", "info"); }
    else if (text === "เว็บ" || text === "สรุป") message = dashboardFlexMessage(user, { isGroupChat, dashboardUrl: dashboardEditUrl(userId) });
    // --- ปุ่ม Rich Menu: เปิดหน้าต่าง ๆ ของ dashboard ตรง ๆ ผ่าน deep-link (?page=) ---
    // "วิเคราะห์" ตอบผลวิเคราะห์จริงในแชททันที (ดู spendingAnalysis ด้านบน) แนบท้ายด้วยการ์ดเปิดเว็บดูกราฟแบบเต็ม ๆ
    else if (text === "วิเคราะห์") { const month = user.transactions.filter((tx) => sameMonth(tx.createdAt)); message = [noticeFlexMessage(spendingAnalysis(month), "info"), dashboardFlexMessage(user, { isGroupChat, dashboardUrl: dashboardEditUrl(userId, "analysis") })]; }
    else if (text === "หมวด/งบ") message = dashboardFlexMessage(user, { isGroupChat, dashboardUrl: dashboardEditUrl(userId, "budgets") });
    else if (text === "รายการ") message = dashboardFlexMessage(user, { isGroupChat, dashboardUrl: dashboardEditUrl(userId, "transactions") });
    else if (text === "ตั้งค่า") message = dashboardFlexMessage(user, { isGroupChat, dashboardUrl: dashboardEditUrl(userId, "settings") });
    // --- ปุ่ม "ประกาศ" บน Rich Menu: ยังไม่มีฟีเจอร์ข่าวสาร/ประกาศแยกต่างหาก ชี้ไปหน้าช่วยเหลือไปพลางก่อน ---
    else if (text === "ประกาศ") message = helpText;
    else {
      let tx = parse(text);
      if (tx) {
        const ambiguous = tx._typeAmbiguous; delete tx._typeAmbiguous;
        tx = await enrichWithAi(tx, text, ambiguous, userId);
        if (isGroupChat) tx = { ...tx, authorId, authorName: await getGroupMemberName(userId, authorId) };
        user.transactions.push(tx); await saveUser(userId, user);
        // confirmMessagePrefs ใช้ได้ทั้งกลุ่มและแชทส่วนตัว (ฟีเจอร์ Premium) — ผู้ใช้ที่ไม่เคยตั้งค่าจะได้ default เดิมอยู่แล้ว (ดู defaultConfirmMessagePrefs)
        message = txFlexMessage(tx, { budget: budgetProgressFor(user, tx), dashboardUrl: dashboardEditUrl(userId), userId, prefs: user.confirmMessagePrefs });
      }
      else {
        // isPremium เช็คได้เฉพาะบัญชีส่วนตัว ส่วนแชทกลุ่มเช็คผ่าน isPremiumGroup (เจ้าของกลุ่มต้องเป็น Premium) — เช่นเดียวกับจุดเช็คสิทธิ์ Premium อื่น ๆ ในไฟล์นี้
        const askerIsPremium = (await subscriptionService.isPremium(userId).catch(() => false)) || (isGroupChat && await groupLinkService.isPremiumGroup(userId).catch(() => false));
        const aiAnswer = await askFinanceAi(user, text, askerIsPremium, userId);
        message = aiAnswer ?? (isGroupChat ? "พิมพ์ได้เลย เช่น /บอท กาแฟ 60 หรือ /บอท เงินเดือน 15000\nพิมพ์ /บอท ช่วยเหลือ เพื่อดูคำสั่ง" : "พิมพ์ได้เลย เช่น กาแฟ 60 หรือ เงินเดือน 15000\nพิมพ์ ช่วยเหลือ เพื่อดูคำสั่ง");
      }
    }
    try {
      if (typeof message === "string") await reply(event.replyToken, message);
      else if (Array.isArray(message)) await replyMessages(event.replyToken, message); // เช่น ปุ่ม "วิเคราะห์" ที่ตอบ 2 การ์ดต่อกัน (ผลวิเคราะห์ + ปุ่มเปิดเว็บ)
      else await replyMessages(event.replyToken, [message]);
    } catch (error) { console.error("Could not reply", error.message); }
   } catch (error) {
     // ตัวดักสุดท้ายของทั้ง event — ต้อง log ให้เห็นชัดเจนเสมอ เพื่อจะได้รู้ว่าทำไมบอทไม่ตอบ
     console.error("Webhook event handling crashed:", error);
   }
  }
});
app.listen(Number(process.env.PORT ?? 3000), () => console.log(`Ta Phin listening on ${process.env.PORT ?? 3000}`));
