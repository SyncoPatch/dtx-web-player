# CORS relay (Cloudflare Worker)

Some song hosts — MediaFire, Dropbox, Backblaze B2 (Jumprocks), archive.org,
FC2 blogs, Uploader — don't send CORS headers, so a web page can't download
from them directly. This tiny Cloudflare Worker fetches those files on the
app's behalf and adds the CORS headers. It's **optional**: Google Drive,
OneDrive, MEGA and GitHub downloads work without it.

The relay is locked down:

- **Origins:** only the site (`https://syncopatch.github.io`) and `localhost` /
  `127.0.0.1` (any port) may call it. Override with the `ALLOWED_ORIGINS`
  variable (comma-separated) for a fork.
- **Hosts:** only an allowlist of song hosts (see `ALLOWED_HOSTS` in
  `worker.js`), `http`/`https` only, no IP addresses or credentials in URLs,
  and every redirect is re-checked against the allowlist.
- Bodies are streamed through, never buffered.

Endpoints:

| Request | Result |
| --- | --- |
| `GET /resolve?url=<MediaFire or Dropbox file link>` | `{ "url": "<direct file URL>", "direct": true }` |
| `GET` / `HEAD /proxy?url=<file URL>` | the file (forwards `Range`, returns 206 for ranges) |

The free Workers plan (100,000 requests/day) is plenty for personal use.

## Deploy — GitHub Actions (automatic)

[`.github/workflows/deploy-relay.yml`](../../.github/workflows/deploy-relay.yml)
automatically deploys `worker.js` using [`wrangler.toml`](wrangler.toml)
whenever `tools/cors-relay/**` changes on `main` (or on manual **Run workflow**):

1. Create a free Cloudflare account at <https://dash.cloudflare.com/> (no credit
   card required) and open **Workers & Pages** once so Cloudflare creates your
   `*.workers.dev` subdomain.
2. Copy your **Account ID** (from the right sidebar of **Workers & Pages**).
3. Go to **My Profile → API Tokens → Create Token → Edit Cloudflare Workers**
   template, select your account, and create the token.
4. In your GitHub repo (**Settings → Secrets and variables → Actions**), add:
   - `CLOUDFLARE_API_TOKEN` — the API token from step 3
   - `CLOUDFLARE_ACCOUNT_ID` — your Account ID from step 2
   - `CATALOG_RELAY_URL` — `https://dtx-relay.<your-subdomain>.workers.dev`
5. Run **Actions → Deploy CORS relay → Run workflow** once (or merge to `main`),
   then re-run **Deploy to GitHub Pages** / **PR Preview** so
   `catalog-config.json` picks up `CATALOG_RELAY_URL`.

## Deploy — dashboard (no tools needed)

1. Sign in at <https://dash.cloudflare.com/> (a free account is fine).
2. **Workers & Pages → Create → Create Worker**. Name it e.g. `dtx-relay`,
   then **Deploy**.
3. **Edit code**, replace everything with the contents of
   [`worker.js`](worker.js), and **Deploy** again.
4. Optional, for a fork hosted elsewhere: **Settings → Variables and
   Secrets → Add** a plain-text variable `ALLOWED_ORIGINS`, e.g.
   `https://yourname.github.io,http://localhost`.
5. Copy the Worker's URL, e.g. `https://dtx-relay.<you>.workers.dev`.

## Deploy — wrangler

```sh
cd tools/cors-relay
npx wrangler login
npx wrangler deploy worker.js --name dtx-relay --compatibility-date 2026-01-01
# optional:
npx wrangler secret put ALLOWED_ORIGINS   # or set it as a plain variable in the dashboard
```

## Use it in the app

Either:

- **For everyone using your deployment:** add a repository secret
  `CATALOG_RELAY_URL` (Settings → Secrets and variables → Actions) with the
  Worker URL. The deploy and preview workflows write it into
  `catalog-config.json` as `relayUrl`, and the app shows “Using site relay”.
- **Just for you:** open **Catalog → Sources… → CORS relay**, paste the
  Worker URL and **Save** (“Using custom relay”). Stored in this browser only.

Once a relay is set, catalog entries on those hosts become downloadable
immediately (no catalog refresh needed), and **Import URL** accepts
MediaFire / Dropbox / archive.org / Backblaze links too.

## Check it

```sh
curl -i -H 'Origin: http://localhost' \
  'https://dtx-relay.<you>.workers.dev/proxy?url=https://archive.org/download/<item>/<file>.zip' -r 0-15
```

You should see `206 Partial Content` and `Access-Control-Allow-Origin: http://localhost`.
