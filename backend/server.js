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
  tokenPriceUsd: 1.08,          // usado no contador de volume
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
  // chave do painel admin. DEIXE pelo env ADMIN_KEY (não comite segredo). Vazio = admin desativado.
  adminKey: process.env.ADMIN_KEY || "",
};

// redes EVM com chainId (usado pelo painel para os endereços de token por rede)
const CHAINS = [
  { id: "ethereum", name: "Ethereum",  cid: 1,     gas: "ETH"  },
  { id: "arbitrum", name: "Arbitrum",  cid: 42161, gas: "ETH"  },
  { id: "optimism", name: "Optimism",  cid: 10,    gas: "ETH"  },
  { id: "base",     name: "Base",      cid: 8453,  gas: "ETH"  },
  { id: "bnb",      name: "BNB Chain", cid: 56,    gas: "BNB"  },
  { id: "polygon",  name: "Polygon",   cid: 137,   gas: "POL"  },
  { id: "avalanche",name: "Avalanche", cid: 43114, gas: "AVAX" },
];

// configurações editáveis pelo painel admin (persistidas no db.settings)
function defaultSettings() {
  const tokens = {}; CHAINS.forEach((c) => (tokens[c.cid] = { sym: "ZRO", addr: "", dec: 18 }));
  return {
    operatorAddress: "",   // carteira de recebimento (exibida ao usuário antes de assinar)
    minZro: 5,             // mínimo por operação
    manualFeePct: 0.3,     // taxa %
    tokenPriceUsd: 1.08,   // preço usado no contador de volume
    launchDate: "2026-11-30",
    destChain: "Zero Chain",
    enabled: true,         // false = depósitos pausados
    tokens,
  };
}
const isAddr = (a) => /^0x[a-fA-F0-9]{40}$/.test(a || "");

// ---------- "banco de dados" em arquivo JSON ----------
function loadDb() {
  try {
    const d = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    d.operations = d.operations || [];
    d.settings = Object.assign(defaultSettings(), d.settings || {});
    return d;
  } catch { return { operations: [], settings: defaultSettings() }; }
}
function saveDb(db) { const tmp = DB_FILE + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(db, null, 2)); fs.renameSync(tmp, DB_FILE); }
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
  const total = (db.operations || []).reduce((s, o) => s + (Number(o.amount) || 0), 0);
  const price = (db.settings && db.settings.tokenPriceUsd) || CONFIG.tokenPriceUsd;
  return { bridged: round(total, 4), volumeUsd: round(total * price, 2), count: (db.operations || []).length };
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
      "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE",
      "Access-Control-Allow-Headers": "Content-Type, x-admin-key",
    });
    return res.end();
  }

  const st = db.settings;

  // config pública que o front lê (inclui a carteira de recebimento, que é mostrada ao usuário)
  if (p === "/api/config" && req.method === "GET") {
    return send(res, 200, {
      brand: CONFIG.brand, token: CONFIG.token, destChain: st.destChain,
      tokenPriceUsd: st.tokenPriceUsd, manualFeePct: st.manualFeePct, minZro: st.minZro,
      launchDate: st.launchDate, operatorAddress: st.operatorAddress, enabled: st.enabled,
      tokens: st.tokens, chains: CHAINS,
    });
  }
  if (p === "/api/stats" && req.method === "GET") return send(res, 200, stats());

  // ---------- operações (depósitos reais, com tx hash verificável) ----------
  const shortA = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
  const isAdmin = () => CONFIG.adminKey && req.headers["x-admin-key"] === CONFIG.adminKey;

  // ler/gravar as configurações (carteira de recebimento, tokens, taxa, mínimo, pausa) — SÓ admin
  if (p === "/api/settings" && req.method === "GET") {
    if (!isAdmin()) return send(res, 403, { error: "admin key necessária" });
    return send(res, 200, Object.assign({}, st, { chains: CHAINS }));
  }
  if (p === "/api/settings" && req.method === "PUT") {
    if (!isAdmin()) return send(res, 403, { error: "admin key necessária" });
    const body = await readBody(req);
    if (body.operatorAddress != null) {
      if (body.operatorAddress && !isAddr(body.operatorAddress)) return send(res, 400, { error: "carteira de recebimento inválida" });
      st.operatorAddress = body.operatorAddress;
    }
    if (body.minZro != null && Number(body.minZro) > 0) st.minZro = Number(body.minZro);
    if (body.manualFeePct != null && Number(body.manualFeePct) >= 0) st.manualFeePct = Number(body.manualFeePct);
    if (body.tokenPriceUsd != null && Number(body.tokenPriceUsd) > 0) st.tokenPriceUsd = Number(body.tokenPriceUsd);
    if (body.launchDate != null) st.launchDate = String(body.launchDate).slice(0, 10);
    if (typeof body.enabled === "boolean") st.enabled = body.enabled;
    if (body.tokens && typeof body.tokens === "object") {
      for (const cid of Object.keys(st.tokens)) {
        const t = body.tokens[cid]; if (!t) continue;
        if (t.addr != null) {
          if (t.addr && !isAddr(t.addr)) return send(res, 400, { error: `endereço de token inválido na rede ${cid}` });
          st.tokens[cid].addr = t.addr;
        }
        if (t.dec != null && Number(t.dec) >= 0) st.tokens[cid].dec = Number(t.dec);
      }
    }
    saveDb(db);
    return send(res, 200, Object.assign({}, st, { chains: CHAINS }));
  }

  // registra um depósito que o usuário acabou de assinar
  if (p === "/api/operations" && req.method === "POST") {
    const { txHash, from, chain, token, amount, to } = await readBody(req);
    if (!/^0x[a-fA-F0-9]{64}$/.test(txHash || "")) return send(res, 400, { error: "txHash inválido" });
    if (!isAddress(from)) return send(res, 400, { error: "endereço de origem inválido" });
    if (!(Number(amount) >= st.minZro)) return send(res, 400, { error: `mínimo ${st.minZro} ZRO` });
    if (db.operations.find((o) => o.txHash.toLowerCase() === txHash.toLowerCase()))
      return send(res, 200, { ok: true, duplicate: true });
    const op = {
      id: txHash, txHash, from, sender: shortA(from), chain: chain || "ethereum",
      token: "ZRO", amount: Number(amount), to: to || st.operatorAddress,
      destChain: st.destChain, status: "received", createdAt: Date.now(),
    };
    db.operations.push(op); saveDb(db);
    return send(res, 201, op);
  }

  // lista pública (campos limitados; o tx hash já é público na blockchain)
  if (p === "/api/operations/public" && req.method === "GET") {
    const list = db.operations.slice(-50).reverse().map((o) => ({
      sender: o.sender, chain: o.chain, amount: o.amount, status: o.status, txHash: o.txHash, createdAt: o.createdAt,
    }));
    return send(res, 200, list);
  }

  // lista completa — SÓ admin
  if (p === "/api/operations" && req.method === "GET") {
    if (!isAdmin()) return send(res, 403, { error: "admin key necessária (header x-admin-key)" });
    return send(res, 200, db.operations.slice().reverse());
  }

  // operador marca uma operação como processada/enviada — SÓ admin
  if (p.startsWith("/api/operations/") && p.endsWith("/fulfill") && req.method === "POST") {
    if (!isAdmin()) return send(res, 403, { error: "admin key necessária" });
    const id = decodeURIComponent(p.split("/")[3]);
    const op = db.operations.find((o) => o.id === id || o.txHash === id);
    if (!op) return send(res, 404, { error: "operação não encontrada" });
    const { status, payoutTxHash, dest, note } = await readBody(req);
    op.status = ["received", "processing", "sent"].includes(status) ? status : "sent";
    if (payoutTxHash) op.payoutTxHash = payoutTxHash;
    if (dest) op.dest = dest;
    if (note != null) op.note = String(note).slice(0, 300);
    op.updatedAt = Date.now();
    saveDb(db);
    return send(res, 200, op);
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
