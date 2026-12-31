# Security policy

## Reporting a vulnerability

Report a vulnerability privately through GitHub: open the Security tab of this repository and choose "Report a vulnerability" (https://github.com/mdws-org/everybadge/security/advisories/new). Do not open a public issue for a security problem.

A report must name the URL or file, the steps that show the problem, and what an attacker gains.

## Scope

In scope:

- the static shell in `public/` as served at everybadge.org, www.everybadge.org and the Netlify mirror, including the CSP and the other headers in `public/_headers`;
- `worker.js`, the Cloudflare Worker that rewrites the head of `/event/<id>` pages;
- the IPFS copy of the site that `scripts/build-ipfs.py` builds (ipfs.everybadge.org and the DNSLink name).

Out of scope: the content of the archive (event names, descriptions and artwork are POAP's data, kept as published), the third-party IPFS gateways named in the CSP, and the Arweave and Internet Archive copies.

The site has no accounts, no cookies, no forms that send data to a server and no analytics.

## Checks that run in CI

- `.github/workflows/checks.yml`, on every push to `main` and every pull request: gitleaks over the pushed commits, `tools/check-measure.mjs` (line length and body size of the prose) and `scripts/css-touch-lint.py`.
- `.github/workflows/scorecard.yml`: OpenSSF Scorecard, weekly and on every push to `main`, with results published to the Scorecard API and uploaded to code scanning.
- Dependabot (`.github/dependabot.yml`): weekly update pull requests for the npm tool dependency in `tools/` and for the GitHub Actions in the workflows, each held until the release is 7 days old.
- CodeQL code scanning, configured in the repository settings.

## Known, accepted risks

No dependency of this repository has a published advisory without a fixed release (osv-scanner over `tools/package-lock.json`, 2026-12-31).
