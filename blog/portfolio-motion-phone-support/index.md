---
title: "Portfolio motion on a phone: a dense simulator that stays easy to use"
description: "How the Portfolio motion simulator behaves on a phone: nothing runs until you press Run, inputs stay readable, and the explainer video loads only on play."
date: 2026-12-09
publish: true
product: grepawk
keyword: phone
tags: [design, mobile, simulation]
hero: phone-three-views.jpg
heroAlt: "Three phone-width screenshots of Portfolio motion: the Run button with the prompt that nothing has been simulated yet, the results with metric cards and the fan chart, and the explainer video with controls below it and the captions written out"
properNouns: [Monte, Carlo, GBM, CSV, Safari, iPhone, Brownian]
---
[Portfolio motion](https://grepawk.com/motion/) is a Monte Carlo simulator for stock portfolios. It packs a portfolio editor, sliders, charts and tables into one page, which is a lot for a phone screen. This short post covers how the page behaves on a phone. For how the simulator itself works, see [the full explanation of the portfolio Monte Carlo simulation](https://grepawk.com/blog/portfolio-monte-carlo-volatility-drag). It is a learning tool, not investment advice.

![Three phone-width screenshots of Portfolio motion: the Run button above a prompt saying nothing has been simulated yet, the results with metric cards and the fan chart, and the explainer video with its controls below and the captions written out](phone-three-views.jpg)

The screenshots in this post come from headless Chromium with an iPhone-sized viewport (390 by 844).

## Nothing runs until you press Run

When the page opens, the results area shows a prompt: "Nothing has been simulated yet. Set the horizon, drift, and holdings, then press Run simulation. Enter works too." No simulation runs on load, so you can set up the portfolio first.

Once a run finishes, the horizon slider only changes which part of that finished run is shown. Moving it from 1 year to 10 years updated the metric cards from a 1-year median of $72,903 to a 10-year median of $24.3M, without starting a new run. If you change an input that affects the simulation, such as the seed, a note appears: "Inputs changed, press Run simulation to update these results."

While a run is going, the inputs are disabled. In my test 73 of the 74 form controls on the page were disabled during the run, and all were enabled again when it finished.

![Phone-width screenshot of Portfolio motion showing the Run simulation button above a dashed Results box that says nothing has been simulated yet](phone-press-run-prompt.jpg)

## Results on a phone

The metric cards sit two to a row, and the fan chart and histogram fit the width of the screen. The parameters table keeps all nine of its columns (Holding, Shares, Value, Weight, History, Hist. μ, SE of μ, Scenario μ, σ). On a 390 px wide screen the table is 552 px wide inside a 332 px container, and it scrolls sideways. A note under the table says so.

![Phone-width screenshot of the simulation results: four metric cards in two columns and the fan chart of portfolio value over 10 years](phone-results.jpg)

## Readable inputs and comfortable tap targets

Every text field, number field, dropdown and slider on the page has a computed font size of 16 px. That is the size at which iPhone Safari does not zoom in when a field gets focus.

The info button next to "Import from screenshot", the Reset link and the remove buttons on the portfolio rows each measure 44 by 44 px, a comfortable size for a thumb.

Ticker suggestions open upward when there is not enough room below the field, and the list scrolls when it does not fit. In a short viewport of 390 by 300 px, the suggestion list opened above the ticker field and was capped so its contents could scroll.

The header is compact on phones: 57 px tall, and not sticky, so it scrolls away and leaves the screen for the content. On tablet and desktop widths it is 91 px tall and stays pinned.

## The explainer video on a phone

The explainer video does not download when the page opens. The page shows a poster image with a "Play explainer" button, and the video file loads only when you press play. I measured the page load at about 192 KB of transferred data, with no request for the video. After pressing play, the 2.8 MB video file was requested. So waiting to load it saves about 2.8 MB on page load.

The player uses its own controls, placed in a bar below the video instead of on top of it. The burned-in captions stay visible. On a phone the video spans the full width of the screen, and the captions are also written out as a numbered list below the player.

![Phone-width screenshot of the explainer video playing, with a Pause button, a seek bar and the time below the video, and a numbered list of captions underneath](phone-video-controls.jpg)

## Pasting CSV keeps your cash

"Use CSV rows" replaces the stock rows in the editor. If the CSV has no cash line, your Cash value stays as it was, and the page says "Cash was left unchanged." If the CSV has a cash line, that value replaces it. In my test, a CSV with only stock rows kept a cash value of 2500, and a CSV with "Cash,777" changed it to 777.

## Try it

Open [Portfolio motion](https://grepawk.com/motion/) on your phone, set up a portfolio and press Run. The default is labeled "Sample portfolio". For the model, the drift scenarios and volatility drag, read [the portfolio Monte Carlo simulation post](https://grepawk.com/blog/portfolio-monte-carlo-volatility-drag).
