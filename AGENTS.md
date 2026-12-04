# FinalCap (finalcut repo)

Web editor (Vite + React, `src/`), Node API (`server.js`, `src/server/`), iOS app (`ios/`, Swift),
public blog posts (`blog/<slug>/index.md`).

- Every push to `main` deploys grepawk.com (`.github/workflows/deploy-grepawk.yml`). Keep
  `npm run build` passing.
- Before pushing, run the vitest files you touched (`npx vitest --run <file>`); CI runs the full
  `npm test` on PRs.
- Never commit, print or log secrets or `.env` values.
