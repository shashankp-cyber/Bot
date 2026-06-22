# Saathi — Privacy Promise

> Saathi is the WhatsApp surface of the existing Zeroleap/Chalak Khata AI Coach.
> This document is the **single source of truth** for what Saathi will and will not do
> with driver data. Both surfaces (in-app + WhatsApp) follow it.

---

## The promise — in one line

**"Aapka data aapka hai. Hum kisi ko nahi dete."**
**"ನಿನ್ನ data ನಿಂಗೆ ಸೇರಿದ್ದು. ನಾವು ಯಾರಿಗೂ ಕೊಡಲ್ಲ."**
**"Your data is yours. We never sell it."**

---

## What we collect

When a driver uses Saathi (WhatsApp) or the Chalak Khata app, we store:

1. **Identity:** name, phone number, preferred language, city.
2. **Trips & earnings:** what the driver tells/sends us — text, voice notes, screenshots from Uber/Ola/Rapido/etc.
3. **Expenses:** fuel/toll/maintenance/food etc. — receipts (photos) + amounts.
4. **Vehicle docs:** RC, license, insurance — only if driver uploads them for renewal reminders.
5. **Conversation history:** WhatsApp messages with Saathi (for context, summaries, learning the driver's shift pattern).
6. **Derived facts:** memory items (driver's dream, family context, work pattern) — distilled from the above.

We do **not** collect: location/GPS in real-time, contacts, photos beyond what driver explicitly sends, microphone audio beyond voice notes the driver records and sends.

---

## What we do with it

### YES — these are the only uses ✅

1. **Show the driver their own data** in the app and on WhatsApp.
2. **AI features** the driver asked for: extract trip from screenshot, transcribe voice note, generate daily summary, answer questions in driver's language.
3. **Cost-of-AI billing** — count usage events on `ai_usage_events` to enforce free-tier limits / charge subscribers.
4. **Service messages** — RC expiry reminder, daily check-in, end-of-day summary (driver can mute these any time).
5. **Sharing with the driver's own fleet (only if driver works for one):**
   - If a driver belongs to a `fleet_operator` org, that org sees the trips/expenses they log.
   - This is the **same as today's fleet feature** — Saathi does not change it.
   - WhatsApp-only drivers (the Saathi pseudo-org) are **not visible to any fleet**.
6. **Aggregate, fully-anonymous analytics** — e.g. "average daily earnings of cab drivers in Bangalore" — only released in aggregate (≥ 100 drivers per bucket), never individual.

### NO — we never do these ❌

1. **No sale of raw or identified data.** Not to fleets, lenders, advertisers, OEMs, insurers — anyone.
2. **No lead-gen / cross-sell without explicit opt-in.** If we ever surface a third-party offer (loan, insurance, fuel card), the driver sees a clear in-product consent screen with the exact data being shared and the recipient. Default is OFF.
3. **No reading of driver chats by humans** except: (a) the driver themselves, (b) on-call engineer debugging a reported issue (must be logged + 30-day retention on the access log), (c) law-enforcement order via legal counsel.
4. **No training of public models on driver content.** OpenAI API calls use the standard zero-data-retention policy where available; we do not opt in to model training.
5. **No location tracking.** Saathi never asks for live GPS.

---

## Driver controls

Available on both surfaces:

| Driver wants to… | How |
|---|---|
| See everything we have on them | App: Settings → Export my data. WhatsApp: send `/export` — we email/upload a JSON + PDF summary within 48h. |
| Pause Saathi (no proactive messages) | WhatsApp: send `/mute` — Saathi only replies when driver writes first. `/unmute` to resume. |
| Delete one item | App: long-press trip/expense → Delete. WhatsApp: reply to the confirmation message with `/delete`. |
| Delete everything | WhatsApp: send `/delete-all`. We confirm once, then hard-delete within 7 days (regulatory retention period for transaction records). |
| Switch language | WhatsApp: send `/language hi` / `/language kn` / `/language en`. |
| Stop fleet sharing (if applicable) | App: Settings → Privacy → Stop sharing with my fleet. (Note: fleet may end employment if this is required for the job.) |

---

## Data retention

| Data | Retention |
|---|---|
| Active driver's trips, expenses, messages | Indefinite (driver's own ledger). Driver can delete any time. |
| AI usage events (cost ledger) | 24 months for billing reconciliation, then aggregated. |
| Driver chooses `/delete-all` | Hard delete within 7 days. Anonymous aggregates retained. |
| Driver inactive 24 months & no subscription | We email/WhatsApp 30-day notice, then delete. |
| Server access logs | 90 days. |

---

## Surface parity

What's true on the app is true on WhatsApp:

- Same driver_id → same ledger → same memory.
- Driver who logs an expense on WhatsApp sees it in the app instantly.
- Driver who deletes via app sees it gone on WhatsApp.
- One subscription covers both surfaces.

The Saathi pseudo-org (`slug: 'saathi'`) only owns the WhatsApp Business config.
WhatsApp-only drivers do **not** belong to it as members.

---

## Hindi / Kannada translations

### Hindi
> **आपका data आपका है। हम किसी को नहीं देते।**
> Saathi बस आपका हिसाब रखने में मदद करता है। Fleet, bank, company — किसी को आपकी जानकारी नहीं बेचते। आप कभी भी `/delete-all` भेज सकते हो — सब साफ़ हो जाएगा।

### Kannada (DRAFT — needs reviewer)
> **ನಿನ್ನ data ನಿಂಗೆ ಸೇರಿದ್ದು. ನಾವು ಯಾರಿಗೂ ಕೊಡಲ್ಲ.**
> Saathi ನಿನಗೆ ಲೆಕ್ಕ ಇಡೋಕೆ ಸಹಾಯ ಮಾಡ್ತಾನೆ ಅಷ್ಟೇ. Fleet, bank, company — ಯಾರಿಗೂ ನಿನ್ನ ಮಾಹಿತಿ ಮಾರೋದಿಲ್ಲ. ನೀನು ಯಾವಾಗ ಬೇಕಾದರೂ `/delete-all` ಕಳುಹಿಸಬಹುದು — ಎಲ್ಲಾ delete ಆಗುತ್ತೆ.

---

## When this changes

This file is the contract. If we ever change it:

1. New version bump + dated changelog at bottom.
2. In-product notice to every driver — both app and WhatsApp — with a 30-day window before the change is effective.
3. Driver who disagrees can `/delete-all` with no friction.

---

## Changelog

- **v0.1 — TBD (Wk 0 of dual-track):** First version. Locked at Saathi v0 launch.
