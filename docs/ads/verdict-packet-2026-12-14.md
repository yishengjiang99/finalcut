# FinalCap steering packet — Monday, December 14, 2026

**Period covered:** Monday Dec 7 – Sunday Dec 13, 2026 (Pacific), the 7 most
recent complete days before Dec 14. Today (Dec 14) is a partial day and is
excluded, per the canonical funnel rule. Data pulled Dec 14, 2026. All
telemetry is filtered to FinalCap only (`app = 'finalcap'`); the telemetry
table is shared with other apps and unfiltered reads are never used.
Telemetry window bounds (PT midnights, epoch seconds): 1796630400 –
1797235200, compared with FROM_UNIXTIME.

## 1. FinalCap funnel (canonical, session-based)

| Stage | Sessions | Conversion |
|---|---|---|
| Sessions (any event) | 35 | — |
| App open | 35 | 100% of sessions |
| Editor open | 8 | 22.9% of sessions |
| Edit start | 8 | 100% of editor opens |
| Edit success | 27 | ⚠️ see note — not a nested stage this week |
| Export start | 3 | — |
| Export success | 2 | 66.7% of export starts |

⚠️ **Funnel anomaly, flagged plainly:** `edit_success` fired in 27 distinct
sessions (87 events) while `editor_open` and `edit_start` each fired in only
8 sessions. That cannot be a 337% edit-start→edit-success conversion; the
stages did not nest this week. The excess is concentrated on two days —
Dec 9 (9 edit-success sessions vs 2 editor opens) and Dec 12 (11 edit-success
sessions vs 0 editor opens) — which are also the week's two 12-session days.
On the other five days the stages nest normally. Read this as an
event-semantics / instrumentation change (edit_success now emitting from a
path that does not pass editor_open/edit_start), not as editing volume
tripling. Until that is reconciled, edit_success is not usable as a funnel
conversion stage. Edit errors: 1 session. Export fail: 1 session.

Revenue stages, same window (distinct sessions): paywall view 26 → plan
select 2 → purchase start 2 → purchase cancelled 2 → **purchase success
0**. Paywall→purchase **0% (0/26)**. Sessions→purchase 0% (0/35). Trial
starts: **0** (zero by design — FinalCap has no trial product; flag loudly
if ever nonzero). Restore taps: 2 sessions. Paywall triggers: 26 sessions.

Daily sessions in the window: Dec 7: 5, Dec 8: 2, Dec 9: 12, Dec 10: 1,
Dec 11: 2, Dec 12: 12, Dec 13: 1. Two spike days (Dec 9 and Dec 12) account
for 24 of the week's 35 sessions.

Like-for-like vs the previous packet's window (Nov 30 – Dec 6): sessions
24 → 35 (+46%); app opens 24 → 35; editor opens 11 → 8; edit starts 9 → 8;
edit successes 8 → 27 (anomaly above — not comparable); export starts 5 → 3;
export successes 5 → 2; paywall views 20 → 26; plan selects 4 → 2; purchase
starts 4 → 2; purchase cancelled 3 → 2; purchase success 1 → 0 (last week's
one was sandbox — see §2).

What moved: volume rose (24 → 35 sessions) and paywall reach rose
(20 → 26 views), but purchase intent fell back (starts 4 → 2, plan selects
4 → 2, both starts cancelled) and exports fell (5 → 2 successes, plus the
week's first export-fail session). What did not move: paid conversion —
zero again in every sales ledger (sixth straight week at zero paid).

Registered users (FinalCap DB `users`): **939 total** (was 899), **40**
created in the window (was 25). Users flagged with a subscription: **6**
(was 5) — one flagged user was created in the window (Dec 12). A flag in
the users table is not a sales ledger: no paid purchase corresponding to
it appears in §2, so it is not counted as a sale.

## 2. Purchases — three ledgers, kept separate

### App Store (ledger of record for iOS sales)
**5 server-verified transactions in the window — all sandbox renewals,
$0 real revenue.** All five are Pro Monthly
(`com.ragnus.w2.subscription.monthly`), all for the same user (user_id 7,
the Oct 24 subscriber), all sharing the one original transaction
2000001274458607 from the Dec 2 sandbox/TestFlight purchase, created
Dec 8 05:24:48, Dec 8 23:52:49, Dec 10 05:00:47, Dec 11 16:50:05, and
Dec 13 23:18:31 UTC, each expiring ~1 day after the previous — the
accelerated-renewal signature of a sandbox subscription, with transaction
IDs in Apple's 2000… sandbox range. These are renewals of one sandbox
subscription, **not five sales and not one paid sale**.
`apple_transactions` now holds 11 rows all-time (one further sandbox
renewal landed Dec 14, outside this window).

The App Store Connect sales mirror (`asc_sales_mirror`, app 6815060815)
confirms: in the window (rows through Dec 12; last sync Dec 14 11:32 UTC,
status ok), only free-download (1F) and free-subscription (7F) units, all
at $0.00 proceeds. **Zero paid subscription rows.** Dec 13 is not yet in
the mirror and remains subject to Apple's posting lag. App Store
Connect's own posted figures remain the system of record.

### Stripe (web sales ledger)
**No completed FinalCap web purchase is recorded for the window.** The
only Stripe-sourced entitlement in FinalCap's DB remains a GBK Compose
Pro Yearly (created Oct 31, outside the window) — not a FinalCap sale.
`product_entitlements` has 0 rows of any source created in the window.
This line rests on the app's own records (`product_entitlements`,
source='stripe': 0 rows in the window); a direct read of the Stripe
account was not performed for this packet.

### Telemetry (event counts — not a sales ledger)
**0** `purchase_success` events in the window and **0** `trial_start`
events. Last week's first-ever purchase_success (Dec 2, sandbox) did not
repeat. Telemetry counts events the app emitted, not money. It is shown
only to corroborate the funnel and is never added to either sales ledger.

Admin-panel cross-check: not available this run. The funnel data loads
behind the authenticated admin session, which this run does not have.
The DB reads above are the same source the panel reads.

## 3. Apple Search Ads state — read-only (Dec 14, 2026)

- **Apple Ads Advanced account: does not exist yet** (as recorded; no new
  account recorded since last week's packet). Account creation + payment
  at ads.apple.com is the user's step; nothing spends until then. The
  paste-ready campaign spec was delivered Dec 3, 2026 (Brand $2/day,
  Category $10/day, Competitors $5/day, Discovery $3/day, US only) and is
  activated only on his go.
- **Campaigns: none created.** Brand / Category exact / Competitors exact /
  Discovery exist only as a plan
  (`~/workspace/finalcap-v101/apple-search-ads-plan.md`).
- **Spend / installs / purchases: $0 / none.** The decision log
  (`ads-decision-log.md`) does not exist yet — it starts the day spend
  starts.
- Nothing was created, edited, paused, or unpaused in preparing this
  packet. The Meta route stays parked (it needs a SKAdNetwork build that
  was never built); Meta ads state was not checked.

## 4. Verdict: STAY DARK

The math, on this week's own numbers:

- A launch at the decided **$20/day = $140/week**. The funnel produced
  **0 paid purchases this week at $0 of ad spend**; the only App Store
  ledger activity is sandbox renewal of a TestFlight subscription. Paid
  paywall→purchase is **0% (0/26)**; 35 sessions/week.
- Month-1 break-even needs CPA ≤ **$8.49** net. At $140/week that requires
  **~16.5 purchases/week** — against an organic paid baseline of zero, on
  26 paywall views/week.
- The 6-month ceiling CPA is **~$51**. At $140/week that still requires
  **~2.7 purchases/week** — against an organic paid baseline of zero.
- The **$200 zero-purchase tripwire** would be hit after **10 days** at
  $20/day with no purchase.
- This is the sixth straight week with zero paid purchases in every
  sales ledger. One real purchase is worth $9.99/mo gross — $8.49 net at
  the 15% Small Business rate. There is no trial funnel for spend to
  amplify (trial starts 0 by design).

This week moved the wrong way on the numbers that matter for a launch:
sessions and paywall views rose, but purchase starts halved (4 → 2) and
both cancelled, exports fell, and the one telemetry stage that grew —
edit_success — did so in a way that breaks the funnel's nesting and needs
an instrumentation look before it can be trusted as a stage. None of that
is a reason to buy traffic into this paywall.

Two gates still block a launch: (1) the Apple Ads account does not exist
yet — the user's step at ads.apple.com, followed by campaigns built to
spec and read back, activated only on his go word; (2) on the numbers, a
$20/day launch into a paywall with zero paid conversions cannot pencil
out even once the account exists.

**Revisit triggers** (any one reopens the question at a future weekly
review):
1. The Apple Ads account exists and the four campaigns are built to spec
   and read back.
2. The first organic **paid** purchase lands in any sales ledger (a
   sandbox/TestFlight transaction does not count), or paid
   paywall→purchase reaches 10%+ over a complete week (at 26 paywall
   views/week, ~2.6 purchases/week — essentially the ~2.7/week the
   6-month CPA ceiling requires).
3. The `edit_success` nesting anomaly is explained or fixed, so the core
   funnel stages are comparable again week to week.
4. Purchase starts stop cancelling out (this week: 2 starts, 2 cancelled,
   0 successes).

Until then, spend stays at $0 and nothing launches.
