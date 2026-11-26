// orbi bridge — back-end
// Servidor Node puro (sem dependências). Serve o front-end e a API.
// Rodar:  node backend/server.js   →  http://localhost:3000

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const FRONTEND_DIR = path.join(__dirname, "..");
const DB_FILE = path.join(__dirname, "data.json");

// ---------- configuração (edite aqui para o seu projeto) ----------
const CONFIG = {
  brand: "orbi bridge",
  token: "ZRO",
  destChain: "Zero Chain",
  tokenPriceUsd: 3.9,           // usado no contador de volume
  manualFeePct: 0.3,            // taxa do bridge manual
  autoFeePct: 0.5,              // taxa do auto-bridge (só quando completa)
  networkFee: { amount: 0.00042, coin: "ETH" },
  launchDate: "2026-11-30",
  sourceChains: [
    { id: "ethereum", name: "Ethereum",  gas: "ETH",  gasShare: 0.0011, deposit: 0.004 },
    { id: "arbitrum", name: "Arbitrum",  gas: "ETH",  gasShare: 0.0003, deposit: 0.0012 },
    { id: "optimism", name: "Optimism",  gas: "ETH",  gasShare: 0.0003, deposit: 0.0012 },
    { id: "base",     name: "Base",      gas: "ETH",  gasShare: 0.0003, deposit: 0.0012 },
    { id: "bnb",      name: "BNB Chain", gas: "BNB",  gasShare: 0.0009, deposit: 0.006 },
    { id: "polygon",  name: "Polygon",   gas: "POL",  gasShare: 0.02,   deposit: 3 },
    { id: "avalanche",name: "Avalanche", gas: "AVAX", gasShare: 0.004,  deposit: 0.05 },
  ],
  telegramUrl: "https://t.me/seu_bot?start=bridge",
  explorerUrl: "#",
  // fonte do feed ao vivo repassado em /api/feed (proxy resolve o CORS quando hospedado com Node)
  feedSource: "https://scan.layerzero-api.com/v1/messages/wallet/0x1ced7D571059A30Db0FC9aDC40346D2a1CE55B31",
};

// ---------- "banco de dados" em arquivo JSON ----------
function loadDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); }
  catch { return { bridges: [], autoSignups: [], notify: [] }; }
}
function saveDb(db) { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }
let db = loadDb();
let feedCache = { data: null, at: 0 };

// ---------- helpers ----------
const isAddress = (a) => typeof a === "string" && /^0x[a-fA-F0-9]{40}$/.test(a);
const round = (n, d = 6) => Math.round(n * 10 ** d) / 10 ** d;

function quote(amount, feePct) {
  const fee = round(amount * (feePct / 100));
  return { amount, fee, receive: round(amount - fee), networkFee: CONFIG.networkFee };
}

function stats() {
  const total = db.bridges.filter((b) => b.status !== "failed")
    .reduce((s, b) => s + b.amount, 0);
  return { bridged: round(total, 4), volumeUsd: round(total * CONFIG.tokenPriceUsd, 2), count: db.bridges.length };
}

function send(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 1e5) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); } });
  });
}

// Simula a progressão de status de um bridge (pending → inflight → delivered)
function currentStatus(b) {
  const age = (Date.now() - b.createdAt) / 1000;
  if (age < 20) return "pending";
  if (age < 60) return "inflight";
  return "delivered";
}

// ---------- rotas da API ----------
async function api(req, res, url) {
  const p = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,DELETE",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
  }

  if (p === "/api/config" && req.method === "GET") return send(res, 200, CONFIG);
  if (p === "/api/stats" && req.method === "GET") return send(res, 200, stats());

  // proxy do feed ao vivo do outro bridge (resolve o CORS: o back-end busca e repassa)
  if (p === "/api/feed" && req.method === "GET") {
    try {
      if (feedCache.data && Date.now() - feedCache.at < 8000) return send(res, 200, feedCache.data);
      const r = await fetch(CONFIG.feedSource, { headers: { accept: "application/json" } });
      if (!r.ok) throw new Error("status " + r.status);
      const data = await r.json();
      feedCache = { data, at: Date.now() };
      return send(res, 200, data);
    } catch (e) {
      if (feedCache.data) return send(res, 200, feedCache.data); // devolve o último cache se a fonte cair
      return send(res, 502, { error: "feed indisponível: " + e.message });
    }
  }

  if (p === "/api/quote" && req.method === "GET") {
    const amount = Number(url.searchParams.get("amount"));
    const mode = url.searchParams.get("mode") === "auto" ? "auto" : "manual";
    if (!(amount > 0)) return send(res, 400, { error: "valor inválido" });
    return send(res, 200, quote(amount, mode === "auto" ? CONFIG.autoFeePct : CONFIG.manualFeePct));
  }

  // lista pública de bridges
  if (p === "/api/bridges" && req.method === "GET") {
    const list = db.bridges.slice(-50).reverse().map((b) => ({ ...b, status: currentStatus(b) }));
    return send(res, 200, list);
  }

  // registra um bridge manual
  if (p === "/api/bridges" && req.method === "POST") {
    const { address, amount, chain = "ethereum", acknowledged } = await readBody(req);
    if (!isAddress(address)) return send(res, 400, { error: "endereço inválido" });
    if (!(Number(amount) > 0)) return send(res, 400, { error: "valor inválido" });
    if (!acknowledged) return send(res, 400, { error: "confirme o aviso antes de continuar" });
    const q = quote(Number(amount), CONFIG.manualFeePct);
    const bridge = {
      id: "0x" + crypto.randomBytes(16).toString("hex"),
      sender: address, chain, amount: q.amount, receive: q.receive, fee: q.fee,
      auto: false, createdAt: Date.now(),
    };
    db.bridges.push(bridge); saveDb(db);
    return send(res, 201, { ...bridge, status: currentStatus(bridge) });
  }

  // checar status de qualquer bridge (id ou endereço)
  if (p.startsWith("/api/status/") && req.method === "GET") {
    const q = decodeURIComponent(p.split("/").pop()).toLowerCase();
    const found = db.bridges.filter((b) => b.id.toLowerCase() === q || b.sender.toLowerCase() === q);
    if (!found.length) return send(res, 404, { error: "nenhum bridge encontrado" });
    return send(res, 200, found.map((b) => ({ ...b, status: currentStatus(b) })));
  }

  // auto-bridge: inscrição (uma chain por vez)
  if (p === "/api/auto" && req.method === "POST") {
    const { address, chain, maxGwei } = await readBody(req);
    if (!isAddress(address)) return send(res, 400, { error: "endereço inválido" });
    const c = CONFIG.sourceChains.find((x) => x.id === chain);
    if (!c) return send(res, 400, { error: "chain inválida" });
    const exists = db.autoSignups.find((s) => s.address.toLowerCase() === address.toLowerCase() && s.chain === chain && s.active);
    if (exists) return send(res, 409, { error: `já inscrito na ${c.name}` });
    const signup = { address, chain, maxGwei: Number(maxGwei) || 30, deposit: c.deposit, active: true, createdAt: Date.now() };
    db.autoSignups.push(signup); saveDb(db);
    return send(res, 201, signup);
  }

  if (p === "/api/auto" && req.method === "GET") {
    const address = (url.searchParams.get("address") || "").toLowerCase();
    return send(res, 200, db.autoSignups.filter((s) => s.address.toLowerCase() === address && s.active));
  }

  // auto-bridge: cancelar e sacar depósito
  if (p === "/api/auto" && req.method === "DELETE") {
    const { address, chain } = await readBody(req);
    const s = db.autoSignups.find((x) => x.address.toLowerCase() === String(address).toLowerCase() && x.chain === chain && x.active);
    if (!s) return send(res, 404, { error: "inscrição não encontrada" });
    s.active = false; s.cancelledAt = Date.now(); saveDb(db);
    return send(res, 200, { ok: true, refunded: s.deposit });
  }

  return send(res, 404, { error: "rota não encontrada" });
}

// ---------- arquivos estáticos ----------
const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

function serveStatic(req, res, url) {
  let file = path.normalize(path.join(FRONTEND_DIR, url.pathname === "/" ? "index.html" : url.pathname));
  if (!file.startsWith(FRONTEND_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith("/api/")) return api(req, res, url).catch((e) => send(res, 500, { error: e.message }));
  serveStatic(req, res, url);
}).listen(PORT, () => console.log(`${CONFIG.brand} rodando em http://localhost:${PORT}`));
