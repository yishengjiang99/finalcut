# FinalCap steering packet — Monday, November 30, 2026

**Period covered:** Monday Nov 23 – Sunday Nov 29, 2026 (Pacific), the 7 most
recent complete days before Nov 30. Today (Nov 30) is a partial day and is
excluded, per the canonical funnel rule. Data pulled Nov 30, 2026. All
telemetry is filtered to FinalCap only (`app = 'finalcap'`); the telemetry
table is shared with other apps and unfiltered reads are never used.
Telemetry window bounds (PT midnights, epoch seconds): 1795420800 –
1796025600, compared with FROM_UNIXTIME.

## 1. FinalCap funnel (canonical, session-based)

| Stage | Sessions | Conversion |
|---|---|---|
| Sessions (any event) | 30 | — |
| App open | 30 | 100% of sessions |
| Editor open | 10 | 33.3% of sessions; 33.3% of app opens |
| Edit start | 12 | 120% of editor opens — see note |
| Edit success | 11 | 91.7% of edit starts |
| Export start | 3 | 27.3% of edit successes |
| Export success | 3 | 100% of export starts |

Revenue stages, same window (distinct sessions): paywall view 23 → plan
select 2 → purchase start 2 → purchase cancelled 2 → **purchase success
0**. Paywall→purchase **0% (0/23)**; sessions→purchase **0% (0/30)**. Trial
starts: **0** (zero by design — FinalCap has no trial product; flag loudly
if ever nonzero). Edit errors: 2 sessions. Restore taps: 4 sessions.
Paywall triggers: 27 sessions.

Note on edit start > editor open: 12 sessions emitted `edit_start` against
10 with `editor_open` inside the window — 2 sessions recorded a start
without an editor open in-window (likely sessions spanning the window
boundary, or an instrumentation quirk). Counts are reported exactly as
returned.

Daily sessions in the window: Nov 23: 2, Nov 24: 3, Nov 25: 15, Nov 26: 2,
Nov 27: 4, Nov 28: 2, Nov 29: 2. Paywall views by day: Nov 23: 0, Nov 24: 2,
Nov 25: 11, Nov 26: 2, Nov 27: 4, Nov 28: 2, Nov 29: 2. Half the week's
sessions (15/30) and nearly half its paywall views (11/23) landed on a
single day, Nov 25.

Like-for-like vs the previous packet's window (Nov 16 – Nov 22): sessions
17 → 30 (+76%); app opens 16 → 30; editor opens 9 → 10; edit starts
8 → 12; edit successes 8 → 11; export starts 6 → 3; export successes
6 → 3; paywall views 8 → 23 (+188%); plan selects 0 → 2; purchase starts
0 → 2; purchase cancelled 0 → 2; purchase success 0 → 0.

What moved: volume and paywall pressure both recovered sharply after last
week's collapse, and the revenue funnel moved again for the first time in
two weeks — 2 sessions selected a plan and started a purchase. Both
cancelled. Exports halved (6 → 3) despite more sessions and more edit
successes, and editor-open share fell back to 33.3% of sessions (from
52.9%). The headline is unchanged where it matters: zero purchases for a
fourth straight week, and the only all-time App Store subscription (see
§2) reached its recorded expiry on Nov 24 with no renewal recorded.

Registered users (FinalCap DB `users`): **874 total** (was 840), **33**
created in the window (was 30), 5 flagged with a subscription (was 4).
The subscription-flag count rose by one with no matching new row in
`apple_transactions` or `product_entitlements` this week; neither sales
ledger corroborates a new purchase, so the flag change is reported as-is
and not counted as a sale anywhere below. (This is the second straight
week the flag has risen by one with no ledger corroboration.)

## 2. Purchases — three ledgers, kept separate

### App Store (ledger of record for iOS sales)
**0 purchases in the window.** The server-verified `apple_transactions`
table still holds exactly **one row all-time**: Pro Monthly
(`com.ragnus.w2.subscription.monthly`), created Oct 24 20:32:38, expires
Nov 24 21:10:34. No transaction was created Nov 23 – Nov 29 — in
particular, **no renewal was recorded when that subscription expired on
Nov 24**. On the server-verified records, FinalCap's only-ever paying
iOS subscriber has now lapsed.

The App Store Connect sales mirror (`asc_sales_mirror`, app 6815060815)
agrees: in the window, 7 units of free downloads (1F) and 19 units of
free-subscription type (7F), all at $0.00 proceeds. **Zero paid
subscription rows.** The 7F units spiked on Nov 27 (16 of the week's 19
that day, 8 of them US) — the day FinalCap 1.4 went live — but they are
$0 units, not sales, and they still sit oddly against the plan's "no
trial" product fact; the ASC check on the free-subscription units flagged
three packets ago is still open. The mirror's last successful sync was
Nov 30 11:27:39 UTC (status ok) and its rows run through Nov 28 only;
Nov 29 is still subject to Apple's posting lag, so a Nov 29 sale could
still appear. App Store Connect's own posted figures remain the system
of record.

### Stripe (web sales ledger)
**No completed FinalCap web purchase is recorded for the window.** The
only Stripe-sourced entitlement in FinalCap's DB remains a GBK Compose
Pro Yearly (created Oct 31, outside the window) — not a FinalCap sale.
As in prior packets, this line rests on the app's own records
(`product_entitlements`, source='stripe': 0 rows in the window); a direct
read of the Stripe account was not performed for this packet. A
completed web purchase does not appear in app telemetry, so telemetry
can never prove a Stripe negative on its own.

### Telemetry (event counts — not a sales ledger)
**0** `purchase_success` events and **0** `trial_start` events in the
window — and 0 all-time for `app = 'finalcap'`. Telemetry counts events
the app emitted, not money. It is shown only to corroborate the funnel
and is never added to either sales ledger. (Purchase starts/cancels did
fire this week — 2 sessions each — so the revenue-stage events around a
purchase are emitting; `purchase_success` itself has still never fired.)

**Instrumentation gap (still open):** FinalCap's iOS app has never
emitted a `purchase_success` event to the shared telemetry table, even
though the Oct 24 monthly purchase exists in `apple_transactions`. If a
purchase ever succeeds in-app, the funnel's revenue stage will not see
it. Before any ad spend, verify `purchase_success` fires on a real
purchase (sandbox or the next live one) — otherwise ASA ROI cannot be
measured in the funnel and must be read from ASC alone.

Admin-panel cross-check: not available this run. The funnel data loads
behind the authenticated admin session, which this run does not have.
The DB reads above are the same source the panel reads.

## 3. Apple Search Ads state — read-only (Nov 30, 2026)

- **Apple Ads Advanced account: does not exist yet** (as recorded; no new
  account recorded since last week's packet). Account creation + payment
  at ads.apple.com is the user's step; nothing spends until then.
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
  **0 purchases this week at $0 of ad spend**, with paywall→purchase at
  **0% (0/23)** and 30 sessions/week.
- Month-1 break-even needs CPA ≤ **$8.49** net. At $140/week that requires
  **~16.5 purchases/week** — against an organic baseline of zero, on
  23 paywall views/week.
- The 6-month ceiling CPA is **~$51**. At $140/week that still requires
  **~2.7 purchases/week** — against an organic baseline of zero.
- The **$200 zero-purchase tripwire** would be hit after **10 days** at
  $20/day with no purchase.
- This is the fourth straight week with zero purchases in every ledger.
  This week is the strongest "not yet" yet: paywall views nearly tripled
  (8 → 23), purchase intent reappeared (2 starts), and both starts still
  cancelled — the paywall is now demonstrably being seen and acted on,
  and it still converts at 0%. The one all-time subscriber also lapsed
  on Nov 24 with no renewal recorded, so the installed paying base on
  server-verified records is now zero. One purchase is worth $9.99/mo
  gross — $8.49 net at the 15% Small Business rate. There is no trial
  funnel for spend to amplify (trial starts 0 by design).

Two separate gates block a launch, and both must clear: (1) the Apple Ads
account does not exist yet — that is the user's step at ads.apple.com,
followed by campaigns built to spec and read back, activated only on his
go word; (2) on the numbers, a $20/day launch into a 0%-converting paywall
cannot pencil out even once the account exists. Launching now would spend
the $200 tripwire re-learning what the funnel already shows — this time
with 23 paywall views of evidence instead of 8.

**Revisit triggers** (any one reopens the question at a future weekly
review):
1. The Apple Ads account exists and the four campaigns are built to spec
   and read back.
2. Paywall→purchase conversion reaches 10%+ over a complete week, or the
   first organic purchase lands in any sales ledger (at 23 paywall
   views/week, a 10% conversion pace would be ~2.3 purchases/week — close
   to the ~2.7/week the 6-month CPA ceiling requires).
3. The `purchase_success` telemetry gap is closed, so ASA ROI is
   measurable in the funnel, not only in ASC.
4. The purchase-start → cancel pattern breaks: starts converting instead
   of cancelling 2-for-2 (a sessions-only or paywall-only recovery
   without conversion does not reopen the question).

Until then, spend stays at $0 and nothing launches.
