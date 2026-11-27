# Deploy the Node version (site + admin panel)

The static GitHub Pages site can't run the admin panel or store settings — it has no server.
To manage the receiving wallet and operations from the web, deploy the Node version. Render's free tier is the quickest.

## Render (free, ~3 minutes)

1. Go to https://render.com and sign up / log in (you can use your GitHub account).
2. Click **New +** → **Blueprint**.
3. Connect GitHub if asked, then pick the **vizorGamer/orbi-bridge** repo and click **Apply**.
   (Render reads `render.yaml` and sets everything up automatically.)
4. When prompted for the **ADMIN_KEY** environment variable, type a long, random secret
   (this is your admin password — keep it safe). Confirm.
5. Wait for the first deploy to finish. Render gives you a URL like
   `https://orbi-bridge.onrender.com`.
6. Your live site is that URL. The admin panel is `https://orbi-bridge.onrender.com/admin.html`.
   Open it, enter your ADMIN_KEY, set the receiving wallet and the ZRO token addresses, and save.

### Alternative: no render.yaml / manual setup
New + → **Web Service** → connect the repo → set:
- Build command: `npm install`
- Start command: `node backend/server.js`
- Add an environment variable `ADMIN_KEY` = your secret.

## Railway (alternative)

1. https://railway.app → **New Project** → **Deploy from GitHub repo** → pick the repo.
2. Railway auto-detects Node and runs `npm start`.
3. In the service's **Variables**, add `ADMIN_KEY` = your secret.
4. Under **Settings → Networking**, generate a public domain. That URL is your site; `/admin.html` is the panel.

## Important notes

- **Use the Render/Railway URL as your real site** (that's where the wallet config and admin panel work).
  The GitHub Pages URL stays static — fine as a preview, but it can't manage settings.
- **Data persistence:** on the free tiers the filesystem is **ephemeral** — the `backend/data.json`
  ledger can be reset on redeploys or restarts. The on-chain tx hashes are always the real source of truth
  (verifiable on the explorer), and each visitor also keeps a local copy, but for a durable server-side ledger
  add a persistent disk (Render paid) or move storage to a database later.
- **Free tier sleeps:** the service spins down after inactivity, so the first visit after a pause can take
  ~30–50 seconds to wake. Paid tiers stay always-on.
- Keep `ADMIN_KEY` secret and only ever serve the admin panel over HTTPS (Render/Railway give you HTTPS by default).
