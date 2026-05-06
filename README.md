# news-scout

> Daily security/devops/hosting news digest, sent to your inbox via Resend.
> Secrets stay encrypted in the repo via [sealed-env](https://github.com/davidalmeidac/sealed-env).

A small Node script + GitHub Actions cron that pulls the latest stories
from a curated set of RSS feeds, scores them by relevance to a
developer-infrastructure audience, and emails the top 5 every weekday
morning.

Built so you never miss a CVE worth writing about — without doomscrolling
ten different security feeds yourself.

## What it does

```
Every weekday at 17:00 UTC (= 12:00 Bogotá / 14:00 Buenos Aires)
       │
       ▼
GitHub Actions runs scripts/news-scout.mjs
       │
       ├── Decrypts .env.sealed using SEALED_ENV_KEY (the only CI secret)
       ├── Fetches 5 RSS feeds in parallel
       ├── Filters to last 48h
       ├── Scores by keyword relevance (CVE, RCE, kubernetes, …)
       ├── Dedups same-story-different-outlet
       └── Sends top 5 via Resend → your inbox
```

Run time: ~5 seconds. Cost: $0 (GitHub Actions free tier + Resend free tier).

## Setup

### 1. Clone & install

```bash
git clone https://github.com/Zentryx-Network/news-scout.git
cd news-scout
npm install
```

### 2. Initialize the seal vault

```bash
npx sealed-env init
```

This generates a master key and writes it to `.env.local` (gitignored).
Keep that file safe — losing it means you have to re-seal from scratch
with new secrets.

### 3. Create your `.env`

```bash
cp .env.example .env
# Edit .env and set:
#   RESEND_API_KEY=re_xxx
#   NEWS_SCOUT_TO=you@example.com
#   NEWS_SCOUT_FROM=...   (optional)
```

### 4. Encrypt it

```bash
npx sealed-env encrypt .env
```

This produces `.env.sealed`. **Commit that file** — it's safe in the
repo. Delete `.env` afterwards (or keep it locally only; it's already
in `.gitignore`).

### 5. Push & wire up GitHub

```bash
git add .env.sealed package.json package-lock.json
git commit -m "Seal secrets with sealed-env"
git push
```

Then in **Repo Settings → Secrets and variables → Actions**, add ONE secret:

| Name | Value |
|---|---|
| `SEALED_ENV_KEY` | The master key from `.env.local` (just the value, no quotes) |

That's the *only* secret CI needs — your Resend key, recipient and
sender all live encrypted inside `.env.sealed`.

### 6. Test

Go to **Actions → News Scout → Run workflow**, check **dry_run = true**,
then Run.

You should see logs like:

```
▸ Fetching 5 feeds...
  ✓ The Hacker News: 50 items
  …
▸ Top 5: [list]
▸ Dry run — not sending.
```

If those look right, run again *without* dry-run to send a real email.
From then on the cron handles it Mon-Fri at 17:00 UTC.

## Why sealed-env

Storing N secrets as N GitHub Actions Secrets works, but:

- **Adding a recipient or rotating a key means clicking through GitHub UI.** Slow, error-prone.
- **Secret values aren't versioned** — you can't see who changed `NEWS_SCOUT_TO` last month.
- **Across stacks** (Node + Spring Boot, in our case) you'd duplicate the same secrets in two places.

`sealed-env` flips it: the encrypted bundle lives in git (versioned,
reviewable, diffable), and only one master key sits in CI. Same
`.env.sealed` works in Node (`import 'sealed-env/config'`) and in
Spring Boot (`sealed-env-spring-boot-starter`) — we use both at
Zentryx for exactly this reason.

## Local development

```bash
# Run with sealed secrets (uses .env.local for the master key)
npm run dry          # print to stdout, no email
npm start            # send for real
```

If you change a secret:

```bash
# Edit .env locally
npm run seal:encrypt   # re-encrypts .env → .env.sealed
git add .env.sealed && git commit
```

## Tuning

Open `scripts/news-scout.mjs` and adjust:

- **`FEEDS`** — add or remove RSS sources. Anything that returns valid
  RSS 2.0 or Atom will work; the parser is lenient.
- **`KEYWORDS`** — the relevance dictionary. Higher number = more
  weight in the score. Negative numbers demote topics you want to
  filter out.
- **`TOP_N`** — number of items in each digest (default 5).

After editing, push to main — the next cron run picks up your changes
automatically.

## License

MIT. See [LICENSE](./LICENSE).

---

Built by [Zentryx Network](https://zentryxnet.lat). Powered by
[sealed-env](https://github.com/davidalmeidac/sealed-env).
