---
title: "Portfolio Monte Carlo simulation: volatility drag and correlated risk"
description: "A browser tool that runs correlated Monte Carlo paths for a stock portfolio, and what its default example shows about volatility drag and risk."
date: 2026-12-07
updated: 2026-12-07
publish: true
product: grepawk
keyword: portfolio Monte Carlo simulation
tags: [finance, monte-carlo, simulation, risk]
hero: fan-charts-historical-vs-conservative.jpg
ogImage: og-card.jpg
image_alt: "Share card with the post title and the conservative-drift fan chart of the default example portfolio, whose median slowly falls below the starting value"
heroAlt: "Two fan charts of the default example portfolio over 10 years: with historical drift the median climbs steeply, with 7.5% conservative drift the median slowly falls below the starting value"
properNouns: [Monte, Carlo, GBM, VaR, CVaR, SPCX, NBIS, Brownian, Tesseract]
---
[Portfolio motion](https://grepawk.com/motion/) is a portfolio Monte Carlo simulation that runs in your browser. It fits each stock's drift, volatility and correlations from daily prices, then simulates thousands of correlated paths for the whole portfolio. This post uses the page's default example portfolio to explain two ideas: volatility drag, and why risk concentrates in a few holdings. It is a learning tool, not investment advice.

## How the portfolio Monte Carlo simulation works

Each stock follows geometric Brownian motion (GBM): its log price changes by a constant drift plus a random shock each day. Shocks across stocks are tied together with the estimated correlation matrix, so the stocks tend to fall together. Cash grows at the risk-free rate, and the portfolio is buy-and-hold with no rebalancing.

Drift and volatility come from daily adjusted closes from Yahoo Finance. The price history is cached daily, and the estimates are made in your browser. The paths run in Web Workers, so the page stays responsive. You can pick 5,000, 10,000 or 20,000 paths and set the seed, so the same settings always give the same result.

## What you can change

- **Horizon:** 1 to 10 years.
- **Drift scenario:** historical (each stock's own estimate), conservative (7.5% a year for every stock, keeping the estimated volatilities and correlations), or custom per stock.
- **Holdings:** dollar sliders for each position, plus paths and seed.
- **Run:** inputs do not re-run the simulation on their own. You press Run simulation.

For one chosen horizon the page reports the percentile table, the chance of ending below the starting value, the chance of doubling, 95% VaR and CVaR, and the median and 95th percentile of the worst peak-to-trough drawdown. It also shows a fan chart, a histogram of terminal values, a correlation heatmap and each holding's share of portfolio variance.

You can add your own stocks (up to 20 tickers) by entering shares or a dollar value, or by pasting or uploading CSV. Your portfolio stays in your browser, in local storage and in the share link. The site keeps only an anonymous daily price cache per ticker.

## The default example portfolio

The example holds about $55.6k across SPCX, NBIS, META, PLTR, TSLA, NVDA, GOOG and $8.1k of cash. Its estimated volatility is 47.3% a year. The numbers below come from the live page with its default seed (20,000 paths, prices through 2026-12-04). They will drift a little as the price data updates.

| Holding | Weight | Estimated drift | Volatility | History |
| --- | --- | --- | --- | --- |
| SPCX | 33.2% | −10.1% | 78.9% | 0.5 years |
| NBIS | 17.1% | 142.4% | 114.3% | 2.1 years |
| META | 9.4% | 24.1% | 46.0% | 5.0 years |
| PLTR | 7.9% | 66.4% | 66.1% | 5.0 years |
| TSLA | 6.6% | 20.9% | 59.6% | 5.0 years |
| NVDA | 6.1% | 43.6% | 53.3% | 5.0 years |
| GOOG | 5.1% | 18.5% | 32.8% | 5.0 years |
| Cash | 14.6% | 4.2% | 0% | |

## Historical drift can mislead

With historical drift, the 1-year median is $72,903 and the chance of doubling is 23.6%. That looks good, but it leans on NBIS: its 142.4% a year drift comes from only 2.1 years of prices, and the page shows a standard error of about ±79 points on it. SPCX has about six months of history, with a standard error of ±114 points. Short histories give drift estimates that say little about the future.

Stretch the same scenario to 10 years and the median reaches $24.3M. That number is an artifact of compounding a short, extreme estimate, and it is a good reason to switch scenarios before trusting a long horizon.

![Fan charts of the default example portfolio over 10 years: on the left historical drift with a median that climbs steeply, on the right 7.5% conservative drift with a median that slowly falls](fan-charts-historical-vs-conservative.jpg)

## Volatility drag

The conservative scenario sets every stock's expected return to 7.5% a year. You might expect the portfolio to grow. Instead the 10-year median is $37,795, below the $55,551 start.

The reason is volatility drag. Expected return and typical outcome are different things. For a lognormal process the median grows at the log drift, which is the expected return minus half the variance: median growth = μ − σ²/2. With portfolio volatility near 47.3%, σ²/2 is about 11.2 percentage points a year, which is more than the 7.5% drift. The median drifts down while a few lucky paths pull the mean up. At 10 years the conservative mean is $112,777 against a median of $37,795.

![Diagram of volatility drag: median growth equals mu minus sigma squared over 2, with the default portfolio's start value of $55,551, a 1-year historical median of $72,903, and a 10-year conservative median of $37,795](volatility-drag.jpg)

The terminal value histogram shows the same thing. The distribution is skewed, the peak sits left of the starting value, and a long right tail carries the mean.

![Histogram of 10-year terminal portfolio values under conservative drift, peaking near $20k to $30k with a long tail to the right and a dashed line at the $55,551 start](terminal-histogram-10y-conservative.jpg)

At 10 years under conservative drift, the page reports a 65.6% chance of ending below the start, a 16.2% chance of doubling, and a median maximum drawdown of 76.5%.

## Risk is concentrated

SPCX and NBIS are 50.3% of the portfolio's value but 78.9% of its variance (47.2% and 31.7%). Cash, at 14.6% of value, adds none. Small, calmer holdings like GOOG add little risk even at their weights.

![Bar chart of each holding's share of value and share of variance: SPCX 33.2% and 47.2%, NBIS 17.1% and 31.7%, with the other holdings and cash far smaller](risk-contribution.jpg)

Correlation makes this worse. The pairwise correlations of daily returns run from 0.23 to 0.53, so a bad month for one holding tends to be a bad month for the others. The heatmap shows them all. The shortest overlap, SPCX with NBIS, is only 121 days, so those correlations are rough estimates too.

![Correlation heatmap of daily log returns for SPCX, NBIS, META, PLTR, TSLA, NVDA and GOOG, with values between 0.23 and 0.53](correlation-heatmap.jpg)

## Downside numbers

For a 1-year horizon, the 95% value at risk (VaR) is the loss that 5% of paths exceed, and CVaR is the average loss in those worst paths.

| 1 year | Historical drift | Conservative drift |
| --- | --- | --- |
| Median value | $72,903 | $51,231 |
| P(loss) | 29.8% | 57.2% |
| 95% VaR | $20,944 | $28,004 |
| 95% CVaR | $25,296 | $31,065 |
| 95th percentile max drawdown | 56.1% | 60.7% |

The conservative case has a higher chance of loss and a larger VaR, because the optimistic drift estimates are gone while the volatility and correlations stay the same.

## Import a portfolio from a screenshot

The portfolio editor has an "Import from screenshot" button and an info button beside it that opens a short guide. Press the button and choose an image of a holdings list, or paste a screenshot with Ctrl/Cmd+V or drag it onto the editor. Text recognition runs in your browser with Tesseract.js, which is served from the same site. The image is read on your device. In my test the browser made no upload request during the import; it only downloaded the OCR library and its language data. Lines like "Cash" or "U S Dollar" become the cash amount.

The rows it finds are filled into the editor, not run. You check and fix them, then press "Load & simulate" or Run. I tried it on a synthetic holdings table I made myself, with AAPL, MSFT, VOO, JNJ, KO and $3,000 of cash. The page reported "Found 5 holdings + cash $3,000" and put all five rows and the cash into the editor correctly.

![Portfolio editor after importing a synthetic holdings screenshot: rows for AAPL 25, MSFT 12, VOO 15, JNJ 30 and KO 40 shares, cash 3000, and the message "Found 5 holdings + cash $3,000. Check and fix the rows, then press Load & simulate."](screenshot-import-editor.jpg)

## An animated explainer of Brownian motion

The page has a section called "How it works: Brownian motion in 90 seconds" with an animated explainer. It is 84 seconds long, 1920x1080, about 2.8 MB, and has burned-in captions and no audio. It goes from a coin-flip random walk to Brownian motion, then geometric Brownian motion, a fan of simulated paths, and volatility drag: the median grows at μ − σ²/2, shown for a portfolio with about 47% volatility. The same video plays here:

```video
src: portfolio-motion-brownian-explainer.mp4
poster: brownian-explainer-poster.jpg
title: How it works: Brownian motion in 90 seconds
caption: From a coin-flip random walk to Brownian motion, geometric Brownian motion, a fan of simulated paths and volatility drag.
duration: PT1M24S
```

## Limits of the model

GBM assumes normal shocks, constant volatility and constant correlation. Real daily returns have fatter tails, and correlations tend to rise in a sell-off, so extreme moves are more likely than the charts show. The model ignores deposits, withdrawals, taxes, fees, lock-up expiries and company news. Treat the output as a way to see how volatility, drift choice and correlation interact, not as a forecast.

This is educational, and it is not investment advice. Try the portfolio Monte Carlo simulation at [grepawk.com/motion](https://grepawk.com/motion/), change the drift scenario and the weights, and watch how the median and the risk contributions move. For another post on simulation and data, see [how Linux RAG works](https://grepawk.com/blog/how-linux-rag-works).
