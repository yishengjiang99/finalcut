# FinalCap steering packet — Monday, December 28, 2026

**Period covered:** Monday Dec 21 – Sunday Dec 27, 2026 (Pacific), the 7 most
recent complete days before Dec 28. Today (Dec 28) is a partial day and is
excluded, per the canonical funnel rule. Data pulled Dec 28, 2026. All
telemetry is filtered to FinalCap only (`app = 'finalcap'`); the telemetry
table is shared with other apps and unfiltered reads are never used.
Telemetry window bounds (PT midnights, epoch seconds): 1797840000 –
1798444800, compared with FROM_UNIXTIME.

## 1. FinalCap funnel (canonical, session-based)

| Stage | Sessions | Conversion |
|---|---|---|
| Sessions (any event) | 19 | — |
| App open | 19 | 100% of sessions |
| Editor open | 14 | 73.7% of sessions |
| Edit start | 12 | 85.7% of editor opens |
| Edit success | 11 | 91.7% of edit starts |
| Export start | 3 | — |
| Export success | 3 | 100% of export starts |

The funnel nests cleanly this week — the first time in recent packets.
`edit_success` (11) sits below `edit_start` (12) and `editor_open` (14),
unlike the Dec 14–20 window, where the old 1.3 build fired `edit_success`
in 63 sessions against 17 edit starts on the Dec 16 spike day. This week's
edit-success sessions are spread across the week (Dec 21: 3, Dec 22: 1,
Dec 23: 2, Dec 24: 1, Dec 25: 1, Dec 26: 2, Dec 27: 1) and are mostly on
1.6, with single sessions on 1.7 and 1.1. Edit errors: 2 sessions. Export
fail: 0 sessions.

Revenue stages, same window (distinct sessions): paywall view 15 → plan
select 2 → purchase start 2 → purchase cancelled 1 → **purchase success
1 session (1 event)**. Telemetry paywall→purchase is 6.7% (1/15) — and
this week, for the first time, a sales ledger corroborates a paid
purchase (see §2). Trial starts: **0** (zero by design — FinalCap has no
trial product; flag loudly if ever nonzero). Restore taps: 1 session.
Paywall triggers: 15 sessions.

Daily sessions in the window: Dec 21: 4, Dec 22: 1, Dec 23: 4, Dec 24: 4,
Dec 25: 1, Dec 26: 4, Dec 27: 1 — a flat ~2.7 sessions/day, with no spike
day this week.

Like-for-like vs the previous packet's window (Dec 14 – Dec 20): sessions
87 → 19 (−78%, but the prior week was dominated by the one-day Dec 16
1.3-build spike, 54 of its 87 sessions; excluding that day the prior week
ran ~5.5/day vs ~2.7/day now); app opens 86 → 19; editor opens 20 → 14;
edit starts 17 → 12; edit successes 63 → 11 (prior figure was the anomaly
— not comparable); export starts 5 → 3; export successes 5 → 3; paywall
views 77 → 15; plan selects 4 → 2; purchase starts 4 → 2; purchase
cancelled 2 → 1; purchase success 3 → 1 telemetry sessions (the prior
week's 3 were uncorroborated/sandbox; this week's 1 is corroborated as
paid — see §2).

What moved: the funnel is comparable again (stages nest), and paid
conversion moved from zero to one — the first paid purchase in any sales
ledger in this packet series. What did not move: volume is low (19
sessions for the week) and exports fell back to 3.

Registered users (FinalCap DB `users`): **1,032 total** (was 1,017),
**14** created in the window (was 78). Users flagged with a subscription:
**8** (was 7) — the one new flagged user is user 1019, created Dec 22,
the buyer in §2. A flag in the users table is not a sales ledger on its
own, but this week it coincides with the server-verified transaction
below.

## 2. Purchases — three ledgers, kept separate

### App Store (ledger of record for iOS sales)
**3 server-verified transactions in the window — 1 apparent paid purchase
and 2 sandbox renewals.** All three are Pro Monthly
(`com.ragnus.w2.subscription.monthly`):

- **Dec 22 05:59:20 UTC — apparent PAID purchase.** Transaction
  380002692161788 (original transaction the same), user 1019 (account
  created Dec 22 05:58:59 UTC, flagged subscribed), expiring
  **2027-01-22 05:59:16** — a full month later. The transaction ID is not
  in Apple's 2000… sandbox range and the expiry is a real monthly term,
  unlike every prior window's renewals. It coincides to the second with
  the window's one telemetry `purchase_success` (Dec 22 05:59:20 UTC,
  iOS 1.6 build 66, same product). Read together, this is the first paid
  FinalCap purchase recorded in this packet series.
- Dec 22 00:53:34 UTC and Dec 26 00:15:15 UTC — two renewals for user 7
  (the Oct 24 subscriber) on original transaction 2000001274458607, each
  expiring ~1 day after creation, transaction IDs in the 2000… sandbox
  range: the accelerated-renewal signature of the sandbox subscription,
  **not sales**. `apple_transactions` now holds 16 rows all-time.

The App Store Connect sales mirror (`asc_sales_mirror`, app 6815060815)
does **not yet corroborate** the paid purchase: rows in the window
(through Dec 26; last sync Dec 28 11:26 UTC, status ok) are only
free-download (1F, 9 units) and free-subscription (7F, 6 units) rows, all
at $0.00 proceeds, and Dec 27 is not yet in the mirror. The Dec 22 paid
row is either still subject to Apple's posting lag or lands in a later
mirror period. App Store Connect's own posted figures remain the system
of record; the server-verified transaction above is what this run can
show, labeled as such.

### Stripe (web sales ledger)
**No completed FinalCap web purchase is recorded for the window.**
`product_entitlements` has 0 FinalCap rows created in the window. Its
only rows are two Stripe-sourced `compose` entitlements (Pro Yearly,
active, Oct 31; Pro Monthly, trialing, created Dec 23) — GBK Compose, not
FinalCap sales. This line rests on the app's own records
(`product_entitlements`, source='stripe'); a direct read of the Stripe
account was not performed for this packet.

### Telemetry (event counts — not a sales ledger)
**1 `purchase_success` session (1 event)** in the window — Dec 22
05:59:20 UTC, iOS 1.6 build 66, product
`com.ragnus.w2.subscription.monthly` — coinciding to the second with the
apparent paid transaction in the App Store ledger above, and **0**
`trial_start` events. Telemetry counts events the app emitted, not money.
It is shown only to corroborate the funnel and is never added to either
sales ledger.

Admin-panel cross-check: not available this run. The funnel data loads
behind the authenticated admin session, which this run does not have.
The DB reads above are the same source the panel reads.

## 3. Apple Search Ads state — read-only, LIVE read Dec 28, 2026

**Live read this run** (signed in to Apple Ads Advanced, GrepAwk LLC
account 26742290, saved Apple ID login, no verification code required;
read-only — nothing created, edited, paused, or unpaused):

- All four campaigns show Status "Running"; no campaign or ad group is
  on hold, and there are no new notifications.
- **Packet window (Dec 21–27, 2026, as shown by Apple's date filter):**
  Brand $0.00 / 0 impressions / 0 taps / 0 installs; Category **$16.17 /
  70 / 9 / 3**; Competitors **$37.15 / 967 / 29 / 3**; Discovery
  **$21.88 / 2,381 / 28 / 4**. **Totals: $75.20 spend, 3,418 impressions,
  66 taps, 10 installs.**
- **Cumulative since launch (Dec 18–28, 2026, as shown; Dec 28 is a
  partial day):** Brand $0.00 / 0 / 0 / 0; Category $23.17 / 91 / 12 / 5;
  Competitors $55.43 / 1,402 / 45 / 5; Discovery $33.94 / 3,441 / 43 / 6.
  **Totals: $112.54 spend, 4,934 impressions, 100 taps, 16 installs**
  (reporting is not real-time and may lag ~3 hours, per Apple's on-page
  caveat; reporting timezone UTC).
- **Attributed purchases: not shown.** The campaigns report offers no
  purchases/conversions metric (checked the column editor) — that is
  "not displayed", not a confirmed zero. The sales ledgers in §2 show
  one apparent paid purchase in the window; whether Apple Search Ads
  drove it is not established by any source this run read.
- Cost per install: $75.20 / 10 = **$7.52/install** in the window;
  $112.54 / 16 = **$7.03/install** cumulative. Brand has still spent $0
  and delivered 0 impressions after a full serving week — no brand
  demand captured yet.
- The Meta route stays parked (it needs a SKAdNetwork build that was
  never built); Meta ads state was not checked.

## 4. Verdict: KEEP — first paid purchase landed, still insufficient data

The math, on this week's own numbers:

- Spend is live at the decided **$20/day**. Actual: **$75.20 in the
  window** and **$112.54 cumulative** through Dec 28 — under the
  $20/day pace ($140 would be a full week at pace).
- Install CPA is $7.52 (window) / $7.03 (cumulative). That is an
  *install* cost, not a purchase CPA: month-1 break-even needs
  **purchase CPA ≤ $8.49** net and the 6-month ceiling is **~$51 per
  purchase**. One apparent paid purchase landed in the window, but no
  source attributes it to ASA, so ASA purchase CPA is still not
  computable. If it were ASA-driven, cumulative CPA would be
  $112.54 / 1 = $112.54 — above the $51 ceiling — and window CPA would
  be $75.20 / 1 = $75.20, also above it; on one purchase, neither figure
  judges anything.
- The **$200 zero-purchase tripwire has NOT been hit** on either leg:
  cumulative spend is $112.54 of the $200, and the zero-purchase
  condition no longer holds — a paid purchase is recorded in the App
  Store server-verified ledger. (If no further purchase lands, the
  spend leg alone reaches $200 in roughly 4–5 more days at full pace,
  but the tripwire as written is $200 *with zero purchases*.)
- At $7.52/install, an install→purchase rate of ≥14.8% would clear the
  $51 6-month ceiling (7.52 / 51); ≥88.6% would be needed for month-1
  $8.49 payback, which is not the bar. The window's crude ratio — 1
  purchase against 10 ASA installs, attribution unconfirmed — is 10%,
  below the 14.8% line but on a sample far too small to read.
- Sample is still below the plan's own judging rule (~50 installs per
  campaign): the best campaign has 4 installs in the window, 6
  cumulative.

So: the streak of zero-paid weeks is broken — one real-looking $9.99/mo
purchase, server-verified, with a full-month expiry — and ASA is serving
at a $7.03–$7.52 cost per install, which leaves mathematical room *if*
installs convert at roughly 15% or better. Nothing yet shows whether
ASA caused the purchase, and one purchase cannot carry a keep/kill call
on purchase economics. **Keep the $20/day running, change nothing.**

**Revisit triggers** (any one changes next week's verdict):
1. The ASC sales mirror posts (or fails to post) the Dec 22 paid row —
   confirmation or contradiction of the first paid purchase from the
   ledger of record.
2. More paid purchases land (or none do) as cumulative spend approaches
   and passes $200 — with purchases on the board the tripwire no longer
   applies as written, and the verdict shifts to measured purchase CPA
   vs the ~$51 ceiling.
3. Any campaign reaches ~50 installs — per-campaign keep/kill becomes
   judgeable instead of anecdotal.
4. Brand still shows 0 impressions after a second full serving week —
   the brand-defense campaign is capturing nothing and its $2/day is
   better moved or the terms revisited at the weekly review (no mid-week
   changes).
5. Volume stays at ~19 sessions/week — at that base, even a healthy
   conversion rate produces purchases too slowly to judge ASA quickly;
   the judging horizon, not the budget, becomes the question.
