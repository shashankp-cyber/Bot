
/**
 * Saathi (Chalak-sathi) WhatsApp Webhook
 *
 * Dedicated route for the Saathi consumer driver bot. Lives apart from the
 * fleet-operator webhook (server/routes/whatsapp.ts) because:
 *   - Meta Cloud API uses HMAC-SHA256 (X-Hub-Signature-256), not Gupshup's scheme
 *   - Saathi traffic must be routed to saathiBotService (not handleInboundMessage)
 *   - Different rate-limit, cost-cap, and persona logic
 *
 * Routes:
 *   GET  /api/webhooks/meta        — Meta verification handshake (hub.challenge)
 *   POST /api/webhooks/meta        — Inbound messages + status updates
 *
 * Env required:
 *   META_WHATSAPP_VERIFY_TOKEN     — for handshake (also stored in
 *                                    whatsapp_org_configs.app_name)
 *
 * The actual app secret + system user token live in whatsapp_org_configs row
 * for slug='saathi'. We look them up per-request via msg.to (phone_number_id).
 */
import { Router, type Request, type Response } from "express";
import { db } from "../db";
import { and, eq } from "drizzle-orm";
import { whatsappOrgConfigs as configsTable } from "@shared/schema";
import {
  parseMetaCloudWebhook,
  verifyMetaSignature,
  type InboundMessage,
  type StatusUpdate,
} from "../services/whatsappService";
import { handleSaathiInboundMessage } from "../services/saathiBotService";

const router = Router();

// ============================================
// GET handshake — Meta hits this once on URL verify
// ============================================
router.get("/webhooks/meta", (req: Request, res: Response) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  const expected = process.env.META_WHATSAPP_VERIFY_TOKEN;

  if (mode === "subscribe" && typeof token === "string" && token === expected && challenge) {
    console.log("[Saathi Webhook] Verification handshake OK");
    return res.status(200).send(String(challenge));
  }

  console.warn("[Saathi Webhook] Verification handshake FAILED", {
    mode,
    tokenMatches: token === expected,
    hasChallenge: Boolean(challenge),
  });
  return res.status(403).send("forbidden");
});

// ============================================
// POST — inbound messages + delivery status
// ============================================
router.post("/webhooks/meta", async (req: Request & { rawBody?: Buffer }, res: Response) => {
  // Always ACK fast — Meta retries aggressively on non-200
  res.status(200).json({ status: "ok" });

  try {
    const body = req.body;
    const signature = req.header("x-hub-signature-256") || req.header("X-Hub-Signature-256") || "";
    const rawBody = req.rawBody ? req.rawBody.toString("utf8") : JSON.stringify(body);

    // Parse first so we can find the right config (signature secret is per-WABA)
    const parsed = parseMetaCloudWebhook(body);
    if (!parsed) {
      console.warn("[Saathi Webhook] Could not parse payload:", JSON.stringify(body).substring(0, 500));
      return;
    }

    // For inbound: msg.to = phone_number_id. For status: lookup by messageId is harder,
    // so for now we use the saathi config (single tenant on this route).
    const phoneNumberId = "to" in parsed ? parsed.to : undefined;

    const [config] = await db
      .select()
      .from(configsTable)
      .where(
        and(
          eq(configsTable.provider, "meta_cloud"),
          eq(configsTable.isActive, true),
          ...(phoneNumberId ? [eq(configsTable.phoneNumberId, phoneNumberId)] : []),
        ),
      )
      .limit(1);

    if (!config) {
      console.warn("[Saathi Webhook] No active meta_cloud config for phone_number_id=", phoneNumberId);
      return;
    }

    // Verify HMAC signature using App Secret stored in webhookSecret column
    const appSecret = config.webhookSecret || "";
    if (appSecret && signature) {
      const ok = verifyMetaSignature(rawBody, signature, appSecret);
      if (!ok) {
        console.error("[Saathi Webhook] Signature verification FAILED — dropping payload");
        return;
      }
    } else if (process.env.NODE_ENV === "production") {
      // In prod, missing signature is a hard fail
      console.error("[Saathi Webhook] Missing signature or app_secret in prod — dropping");
      return;
    }

    // Dispatch
    if ("status" in parsed) {
      await handleSaathiStatusUpdate(parsed);
    } else {
      await handleSaathiInboundMessage(parsed as InboundMessage, config.organizationId);
    }
  } catch (err) {
    // Never throw out of webhook — Meta will retry forever
    console.error("[Saathi Webhook] Processing error:", err);
  }
});

// ============================================
// Status handler (skeleton — Wk 1 will persist to coach_messages)
// ============================================
async function handleSaathiStatusUpdate(update: StatusUpdate) {
  console.log(
    `[Saathi Webhook] status messageId=${update.messageId} status=${update.status}`,
  );
}

export default router;
