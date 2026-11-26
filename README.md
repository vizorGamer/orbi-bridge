# orbi bridge

Bridge ZRO → Zero Chain across EVM networks (Ethereum, Arbitrum, Optimism, Base, BNB Chain, Polygon, Avalanche).

**Live site:** served by GitHub Pages from `index.html` at the repo root.

## What's real vs demo
- **Real:** connect wallet (multi-wallet via EIP-6963), read balance, live gas per network, switch/add networks.
- **Live feed:** the "bridges through orbi" box reads this address's LayerZero messages from the LayerZero Scan API and shows source → destination, status and time.
- **Demo:** the on-chain bridge transaction is not wired to a live contract. Wire it to an audited contract before any real use.

## Two ways to run
- **Static (GitHub Pages):** just `index.html`. The live feed works only if the LayerZero Scan API allows cross-origin requests (CORS) from the browser; otherwise it falls back to demo rows.
- **Node (for a guaranteed live feed):** `node backend/server.js` → http://localhost:3000. The backend proxies the feed at `/api/feed`, which avoids the CORS limitation. Edit the `CONFIG` object at the top of `backend/server.js` to change token, chains, fees or the feed source.
