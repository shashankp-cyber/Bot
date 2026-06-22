# Saathi WhatsApp Templates — Meta Business Manager Submission

These are the **3 templates** that must be submitted in Meta Business Manager →
WhatsApp Manager → Message Templates **before going live**.

## Why templates?

After 24 hours of no inbound message from a driver, Meta ONLY allows pre-approved
template messages — no free-form text. Our daily check-in + weekly summary
fall into this "service window expired" bucket and **must** be templates.

## Templates included

1. **`saathi_onboarding`** — first contact (when a new number is added or the
   driver opts back in after `STOP`).
   - Hindi: [saathi_onboarding_hi.json](./saathi_onboarding_hi.json)
   - Kannada: [saathi_onboarding_kn.json](./saathi_onboarding_kn.json)

2. **`saathi_daily_checkin`** — morning nudge sent at the driver's typical
   shift-start hour (default 08:00 IST).
   - Hindi: [saathi_daily_checkin_hi.json](./saathi_daily_checkin_hi.json)

3. **`saathi_weekly_summary`** — Sunday 18:30 IST report with earnings, expenses,
   net.
   - Hindi: [saathi_weekly_summary_hi.json](./saathi_weekly_summary_hi.json)
   - Variables: `{{1}}` earnings, `{{2}}` expenses, `{{3}}` net

## How to submit

1. Open [Meta Business Manager](https://business.facebook.com/wa/manage/message-templates/) →
   the saathi WABA (`1876466269728598`).
2. Click **Create Template**.
3. Pick category **UTILITY** (NOT marketing — drivers will report).
4. Pick the language and paste the BODY text from the JSON.
5. For `saathi_weekly_summary`, add the 3 example variable values.
6. Submit. Meta usually approves utility templates in < 1 hour.

## Kannada queue

The Kannada versions of `saathi_daily_checkin` and `saathi_weekly_summary` are
**pending native-speaker review** of [docs/persona-kn.md](../persona-kn.md).
Do **not** submit until reviewed (Task #22).
