// index.js
const crypto = require("crypto");
const express = require("express");
const { createClient } = require("@supabase/supabase-js");
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  EmbedBuilder,
} = require("discord.js");

const { loadCogs, getAllCommandBuilders, dispatchInteraction } = require("./cogs");

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = String(process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(
  /\/+$/,
  ""
);
const DISCORD_TOKEN = String(process.env.DISCORD_TOKEN || "").trim();
const CLIENT_ID = String(process.env.CLIENT_ID || "").trim();
const DISCORD_CLIENT_SECRET = String(process.env.DISCORD_CLIENT_SECRET || "").trim();
const OWNER_DISCORD_ID = String(
  process.env.OWNER_DISCORD_ID || process.env.ADMIN_DISCORD_ID || ""
).trim();
const API_SECRET = String(process.env.API_SECRET || "").trim();
const SUPABASE_URL = String(process.env.SUPABASE_URL || "").trim();
const SUPABASE_SERVICE_KEY = String(process.env.SUPABASE_SERVICE_KEY || "").trim();
const STORAGE_BUCKET = String(process.env.SUPABASE_STORAGE_BUCKET || "assets").trim() || "assets";
const PRODUCTS_URL =
  String(process.env.PRODUCTS_URL || "").trim() ||
  "https://raw.githubusercontent.com/chrisy1011112/Green-Assets-Licence/main/products.json";
const DOWNLOAD_TTL_HOURS = Math.max(1, Number(process.env.DOWNLOAD_TTL_HOURS || 24) || 24);
const SESSION_COOKIE_NAME = "ga_session";
const OAUTH_STATE_COOKIE = "ga_oauth_state";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

const DEFAULT_STORE_ID = "st_green_assets_hub";
const DEFAULT_PRODUCTS = [
  { id: "Chat-tag", name: "Chat-tag", category: "System", active: true, owners: [] },
  { id: "Cadbury Fingers", name: "Cadbury Fingers", category: "Retail Prop", active: true, owners: [] },
  { id: "Matchmakers", name: "Matchmakers", category: "Retail Prop", active: true, owners: [] },
  { id: "Pringles", name: "Pringles", category: "Retail Prop", active: true, owners: [] },
  { id: "Weetabix", name: "Weetabix", category: "Retail Prop", active: true, owners: [] },
  { id: "McVitie's Jaffa Cakes", name: "McVitie's Jaffa Cakes", category: "Retail Prop", active: true, owners: [] },
  { id: "Mr Kipling Cherry Bakewells", name: "Mr Kipling Cherry Bakewells", category: "Retail Prop", active: true, owners: [] },
  { id: "Mr Kipling French Fancies", name: "Mr Kipling French Fancies", category: "Retail Prop", active: true, owners: [] },
  { id: "Maltesers", name: "Maltesers", category: "Retail Prop", active: true, owners: [] },
];

let client = null;
let supabase = null;
let discordReady = false;
let commands = [];
const pendingErrorAlerts = [];

// ---------- Error Alerts ----------
function formatErrorReason(err) {
  if (!err) return "Unknown error";
  if (typeof err === "string") return err;
  const msg = err.message || String(err);
  const stack = err.stack ? `\n\`\`\`\n${String(err.stack).slice(0, 900)}\n\`\`\`` : "";
  return `${msg}${stack}`;
}

async function sendOwnerErrorDm(contextLabel, err) {
  const reasonText = formatErrorReason(err);
  console.error(`[ErrorAlert:${contextLabel}]`, reasonText);
  if (!OWNER_DISCORD_ID) return;

  const embed = new EmbedBuilder()
    .setTitle("System Failure Alert")
    .setDescription(`**Context:** \`${contextLabel}\`\n**Reason:** ${reasonText.slice(0, 1800)}`)
    .setColor(0xef4444)
    .setTimestamp()
    .setFooter({ text: "Green Assets Licence System" });

  if (!client || !discordReady) {
    if (pendingErrorAlerts.length < 25) pendingErrorAlerts.push(embed);
    return;
  }

  try {
    const ownerUser = await client.users.fetch(OWNER_DISCORD_ID);
    await ownerUser.send({ embeds: [embed] });
  } catch (dmErr) {
    console.error("[ErrorAlert] Failed to DM owner:", dmErr?.message || dmErr);
  }
}

async function flushPendingErrorAlerts() {
  if (!OWNER_DISCORD_ID || !client || !discordReady || pendingErrorAlerts.length === 0) return;
  try {
    const ownerUser = await client.users.fetch(OWNER_DISCORD_ID);
    while (pendingErrorAlerts.length > 0) {
      const nextEmbed = pendingErrorAlerts.shift();
      await ownerUser.send({ embeds: [nextEmbed] }).catch(() => {});
    }
  } catch (err) {
    console.error("[ErrorAlert] Flush failed:", err?.message || err);
  }
}

process.on("unhandledRejection", (reason) => sendOwnerErrorDm("unhandledRejection", reason));
process.on("uncaughtException", (err) => sendOwnerErrorDm("uncaughtException", err));

// ---------- Startup checks ----------
if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error(
    "[Startup] Cannot initialize Supabase client without SUPABASE_URL and SUPABASE_SERVICE_KEY."
  );
  process.exit(1);
}

supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
const app = express();
app.use(express.json());

client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages],
});
client.on("error", (err) => sendOwnerErrorDm("discordClientError", err));

// ---------- Cookie & Session Helpers ----------
function parseCookies(req) {
  const header = req.headers?.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch (_e) {
        out[key] = val;
      }
    }
  }
  return out;
}

function getSigningSecret() {
  return API_SECRET || DISCORD_CLIENT_SECRET || SUPABASE_SERVICE_KEY;
}

function signToken(payloadObj) {
  const body = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const sig = crypto.createHmac("sha256", getSigningSecret()).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = crypto.createHmac("sha256", getSigningSecret()).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch (_e) {
    return null;
  }
}

function setSessionCookie(res, sessionPayload) {
  const token = signToken({
    ...sessionPayload,
    exp: Date.now() + SESSION_TTL_SECONDS * 1000,
  });
  const isSecure = BASE_URL.startsWith("https://");
  const flags = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (isSecure) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));
}

function clearSessionCookie(res) {
  const isSecure = BASE_URL.startsWith("https://");
  const flags = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (isSecure) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));
}

function getDashboardSession(req) {
  const cookies = parseCookies(req);
  const parsed = verifyToken(cookies[SESSION_COOKIE_NAME]);
  if (!parsed || !parsed.discord_user_id) return null;
  return parsed;
}

function requireDashboardSession(req, res, next) {
  const session = getDashboardSession(req);
  if (!session) {
    return res.status(401).json({
      ok: false,
      detail: "Discord authentication required.",
      loginUrl: "/auth/discord",
    });
  }
  req.dashboardSession = session;
  return next();
}

// ---------- Supabase Dashboard Helpers ----------
async function fetchSupabaseDashboardState() {
  const { data: prodRows, error: prodErr } = await supabase
    .from("products")
    .select("product_id, store_id, name, category, active, description, updated_at")
    .order("name", { ascending: true });

  if (prodErr) {
    const { data: fallbackRows, error: fbErr } = await supabase
      .from("products")
      .select("product_id, store_id, name, description, updated_at")
      .order("name", { ascending: true });
    if (fbErr) throw fbErr;

    const { data: licRows, error: licErr } = await supabase
      .from("licenses")
      .select("product_id, roblox_user_id");
    if (licErr) throw licErr;

    return buildDashboardProducts(fallbackRows || [], licRows || [], false);
  }

  const { data: licRows, error: licErr } = await supabase
    .from("licenses")
    .select("product_id, roblox_user_id");
  if (licErr) throw licErr;

  return buildDashboardProducts(prodRows || [], licRows || [], true);
}

function buildDashboardProducts(prodRows, licRows, hasExtendedCols) {
  const ownersByProduct = new Map();
  for (const row of licRows) {
    const pid = String(row.product_id || "").trim();
    const uid = String(row.roblox_user_id ?? "").trim();
    if (!pid || !uid) continue;
    if (!ownersByProduct.has(pid)) ownersByProduct.set(pid, new Set());
    ownersByProduct.get(pid).add(uid);
  }

  const products = prodRows.map((row) => {
    const id = String(row.product_id || "").trim();
    const name = String(row.name || id).trim();
    const category =
      hasExtendedCols && row.category
        ? String(row.category)
        : name === "Chat-tag"
        ? "System"
        : "Retail Prop";
    const active = hasExtendedCols && typeof row.active === "boolean" ? row.active : true;
    const owners = Array.from(ownersByProduct.get(id) || []);
    return { id, name, category, active, owners };
  });

  return {
    storeId: DEFAULT_STORE_ID,
    products,
  };
}

async function upsertSupabaseProduct({ id, name, category, active }) {
  const fullPayload = {
    product_id: id,
    store_id: DEFAULT_STORE_ID,
    name,
    category,
    active: active !== false,
    updated_at: new Date().toISOString(),
  };

  const { error } = await supabase
    .from("products")
    .upsert(fullPayload, { onConflict: "product_id" });

  if (!error) return;

  const minimalPayload = {
    product_id: id,
    name,
    updated_at: new Date().toISOString(),
  };
  const { error: fbErr } = await supabase
    .from("products")
    .upsert(minimalPayload, { onConflict: "product_id" });
  if (fbErr) throw fbErr;
}

// ---------- Dashboard HTML ----------
const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Green Assets — Product & License Dashboard</title>
  <style>
    :root {
      --bg: #0b0f14;
      --panel: #121821;
      --panel-2: #18212e;
      --border: #253244;
      --text: #e6edf3;
      --muted: #8b9bb0;
      --accent: #22c55e;
      --accent-dim: rgba(34, 197, 94, 0.14);
      --danger: #ef4444;
      --danger-dim: rgba(239, 68, 68, 0.14);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
    }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding: 18px 24px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .dot {
      width: 11px; height: 11px; border-radius: 50%;
      background: var(--accent); box-shadow: 0 0 10px var(--accent);
    }
    .brand h1 { margin: 0; font-size: 18px; }
    .brand p { margin: 2px 0 0; font-size: 12px; color: var(--muted); }
    .api-bar, .toolbar, .row-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    input, select, button, a.btn {
      font-family: inherit; font-size: 13px; border-radius: 8px;
      border: 1px solid var(--border); background: var(--panel-2);
      color: var(--text); padding: 8px 12px; text-decoration: none;
    }
    button, a.btn { cursor: pointer; font-weight: 600; display: inline-block; }
    .btn-primary { background: var(--accent); color: #06210f; border-color: var(--accent); }
    .btn-danger { background: var(--danger-dim); color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); }
    .btn-ghost { background: transparent; }
    main {
      max-width: 1200px; margin: 24px auto; padding: 0 20px 48px;
      display: grid; gap: 20px;
    }
    .auth-banner {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px;
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 18px;
    }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    .stat-label { font-size: 12px; color: var(--muted); }
    .stat-value { font-size: 24px; font-weight: 700; margin-top: 6px; }
    .grid-2 { display: grid; grid-template-columns: 1.4fr 1fr; gap: 18px; }
    @media (max-width: 900px) { .grid-2 { grid-template-columns: 1fr; } }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); vertical-align: middle; }
    th { color: var(--muted); font-weight: 600; font-size: 12px; }
    .badge { display: inline-block; padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .badge-ok { background: var(--accent-dim); color: #86efac; }
    .badge-off { background: var(--danger-dim); color: #fca5a5; }
    .form-stack { display: grid; gap: 10px; }
    .status-msg { font-size: 12px; color: var(--muted); margin-top: 8px; min-height: 16px; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="dot" id="healthDot"></div>
      <div>
        <h1>Green Assets Dashboard</h1>
        <p>Store: <strong id="storeLabel">st_green_assets_hub</strong> • Backend: <strong>Supabase</strong></p>
      </div>
    </div>
    <div class="api-bar">
      <input id="apiUrlInput" type="text" style="width: 250px;" value="" placeholder="API Base URL (blank = same origin)" />
      <button class="btn-ghost" onclick="loadDashboardState()">Sync Supabase</button>
      <button class="btn-ghost" onclick="pingApi()">Check API</button>
      <button class="btn-ghost" onclick="exportJson()">Export JSON</button>
      <button class="btn-danger" onclick="resetDefaults()">Seed Defaults</button>
    </div>
  </header>

  <main>
    <section class="auth-banner" id="authBanner">
      <div>
        <strong id="authTitle">Checking Discord session...</strong>
        <div style="font-size: 12px; color: var(--muted);" id="authSub">Dashboard API routes require a valid Discord session cookie.</div>
      </div>
      <div class="row-actions" id="authActions">
        <a class="btn btn-primary" href="/auth/discord">Login with Discord</a>
      </div>
    </section>

    <section class="stats">
      <div class="card"><div class="stat-label">Total Products</div><div class="stat-value" id="statProducts">0</div></div>
      <div class="card"><div class="stat-label">Active Products</div><div class="stat-value" id="statActive">0</div></div>
      <div class="card"><div class="stat-label">Licensed Users</div><div class="stat-value" id="statUsers">0</div></div>
      <div class="card"><div class="stat-label">API Status</div><div class="stat-value" id="statApi" style="font-size: 16px; margin-top: 10px;">Checking...</div></div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="toolbar">
          <input id="searchInput" type="text" placeholder="Search products..." oninput="renderProducts()" style="width: 220px;" />
          <select id="categoryFilter" onchange="renderProducts()">
            <option value="ALL">All Categories</option>
            <option value="System">System</option>
            <option value="Retail Prop">Retail Prop</option>
            <option value="Airport Prop">Airport Prop</option>
          </select>
        </div>
        <table>
          <thead>
            <tr>
              <th>Product</th>
              <th>Category</th>
              <th>Status</th>
              <th>Owners</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody id="productTableBody"></tbody>
        </table>
      </div>

      <div class="card">
        <h2 style="margin: 0 0 12px; font-size: 15px;">Add / Update Product</h2>
        <form class="form-stack" onsubmit="saveProduct(event)">
          <input id="prodName" type="text" placeholder="Product Name (e.g. Chat-tag)" required />
          <input id="prodId" type="text" placeholder="Product ID (e.g. Chat-tag)" required />
          <select id="prodCategory">
            <option value="System">System</option>
            <option value="Retail Prop">Retail Prop</option>
            <option value="Airport Prop">Airport Prop</option>
          </select>
          <button class="btn-primary" type="submit">Save Product</button>
        </form>

        <hr style="border: 0; border-top: 1px solid var(--border); margin: 18px 0;" />

        <h2 style="margin: 0 0 12px; font-size: 15px;">Grant / Revoke Roblox User License</h2>
        <form class="form-stack" onsubmit="grantLicense(event)">
          <select id="licenseProductSelect"></select>
          <input id="licenseUserId" type="number" placeholder="Roblox User ID (e.g. 12345678)" required />
          <button class="btn-primary" type="submit">Grant License</button>
        </form>

        <div class="status-msg" id="statusMsg"></div>
      </div>
    </section>
  </main>

  <script>
    let state = { storeId: "st_green_assets_hub", products: [] };
    let sessionInfo = { authenticated: false, user: null };

    function getBaseUrl() {
      const raw = document.getElementById("apiUrlInput").value.trim().replace(/\\/+$/, "");
      return raw || window.location.origin;
    }

    function setStatus(msg) {
      document.getElementById("statusMsg").textContent = msg;
    }

    function renderAuthBanner() {
      const titleEl = document.getElementById("authTitle");
      const subEl = document.getElementById("authSub");
      const actionsEl = document.getElementById("authActions");

      if (sessionInfo.authenticated && sessionInfo.user) {
        titleEl.textContent = "Signed in as " + (sessionInfo.user.username || "Discord User");
        subEl.textContent = "Discord ID: " + sessionInfo.user.discord_user_id + " • Session cookie active.";
        actionsEl.innerHTML = '<button class="btn-ghost" onclick="logoutDiscord()">Logout</button>';
      } else {
        titleEl.textContent = "Discord session required";
        subEl.textContent = "Sign in with Discord to load and modify /api/dashboard/* data.";
        actionsEl.innerHTML = '<a class="btn btn-primary" href="' + getBaseUrl() + '/auth/discord">Login with Discord</a>';
      }
    }

    async function checkSession() {
      try {
        const res = await fetch(getBaseUrl() + "/api/dashboard/me", {
          credentials: "same-origin",
          cache: "no-store",
        });
        const data = await res.json().catch(() => ({}));
        sessionInfo = {
          authenticated: Boolean(data.authenticated),
          user: data.user || null,
        };
      } catch (_) {
        sessionInfo = { authenticated: false, user: null };
      }
      renderAuthBanner();
    }

    async function logoutDiscord() {
      await fetch(getBaseUrl() + "/auth/logout", {
        method: "POST",
        credentials: "same-origin",
      }).catch(() => {});
      sessionInfo = { authenticated: false, user: null };
      state = { storeId: "st_green_assets_hub", products: [] };
      renderAll();
      renderAuthBanner();
      setStatus("Logged out of Discord session.");
    }

    async function apiJson(path, options = {}) {
      const res = await fetch(getBaseUrl() + path, {
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", ...(options.headers || {}) },
        cache: "no-store",
        ...options,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        sessionInfo = { authenticated: false, user: null };
        renderAuthBanner();
        throw new Error(data.detail || "Discord session required. Click Login with Discord.");
      }
      if (!res.ok || data.ok === false) {
        throw new Error(data.detail || "HTTP " + res.status);
      }
      return data;
    }

    async function loadDashboardState() {
      try {
        const data = await apiJson("/api/dashboard/state");
        state = {
          storeId: data.storeId || "st_green_assets_hub",
          products: Array.isArray(data.products) ? data.products : [],
        };
        document.getElementById("storeLabel").textContent = state.storeId;
        renderAll();
        setStatus("Loaded products and licenses from Supabase.");
      } catch (err) {
        setStatus("Dashboard sync error: " + err.message);
      }
    }

    async function saveProduct(e) {
      e.preventDefault();
      const name = document.getElementById("prodName").value.trim();
      const id = document.getElementById("prodId").value.trim() || name;
      const category = document.getElementById("prodCategory").value;
      if (!name) return;

      try {
        await apiJson("/api/dashboard/products", {
          method: "POST",
          body: JSON.stringify({ id, name, category, active: true }),
        });
        e.target.reset();
        await loadDashboardState();
        setStatus('Saved "' + name + '" to Supabase.');
      } catch (err) {
        setStatus("Failed to save product: " + err.message);
      }
    }

    async function toggleProduct(id) {
      try {
        await apiJson("/api/dashboard/products/" + encodeURIComponent(id) + "/toggle", {
          method: "POST",
        });
        await loadDashboardState();
        setStatus("Updated product status in Supabase.");
      } catch (err) {
        setStatus("Failed to toggle product: " + err.message);
      }
    }

    async function deleteProduct(id) {
      try {
        await apiJson("/api/dashboard/products/" + encodeURIComponent(id), {
          method: "DELETE",
        });
        await loadDashboardState();
        setStatus("Deleted product from Supabase.");
      } catch (err) {
        setStatus("Failed to delete product: " + err.message);
      }
    }

    async function grantLicense(e) {
      e.preventDefault();
      const productId = document.getElementById("licenseProductSelect").value;
      const robloxUserId = Number(document.getElementById("licenseUserId").value);
      if (!productId || !robloxUserId) return;

      try {
        await apiJson("/api/dashboard/licenses/grant", {
          method: "POST",
          body: JSON.stringify({ product_id: productId, roblox_user_id: robloxUserId }),
        });
        document.getElementById("licenseUserId").value = "";
        await loadDashboardState();
        setStatus("Granted " + productId + " to UserId " + robloxUserId + " in Supabase.");
      } catch (err) {
        setStatus("Failed to grant license: " + err.message);
      }
    }

    async function revokeOwner(productId, robloxUserId) {
      try {
        await apiJson("/api/dashboard/licenses/revoke", {
          method: "POST",
          body: JSON.stringify({ product_id: productId, roblox_user_id: Number(robloxUserId) }),
        });
        await loadDashboardState();
        setStatus("Revoked UserId " + robloxUserId + " from " + productId + " in Supabase.");
      } catch (err) {
        setStatus("Failed to revoke license: " + err.message);
      }
    }

    function renderStats() {
      const total = state.products.length;
      const active = state.products.filter((p) => p.active).length;
      const uniqueOwners = new Set(state.products.flatMap((p) => p.owners || [])).size;
      document.getElementById("statProducts").textContent = String(total);
      document.getElementById("statActive").textContent = String(active);
      document.getElementById("statUsers").textContent = String(uniqueOwners);
    }

    function renderSelect() {
      const sel = document.getElementById("licenseProductSelect");
      const current = sel.value;
      sel.innerHTML = state.products.map((p) => '<option value="' + p.id + '">' + p.name + "</option>").join("");
      if (current && state.products.some((p) => p.id === current)) sel.value = current;
    }

    function renderProducts() {
      const query = document.getElementById("searchInput").value.toLowerCase().trim();
      const cat = document.getElementById("categoryFilter").value;
      const tbody = document.getElementById("productTableBody");

      const filtered = state.products.filter((p) => {
        const matchesCat = cat === "ALL" || p.category === cat;
        const matchesQuery = !query || p.name.toLowerCase().includes(query) || p.id.toLowerCase().includes(query);
        return matchesCat && matchesQuery;
      });

      tbody.innerHTML = filtered.map((p) => {
        const owners = p.owners || [];
        const ownerChips = owners.length
          ? owners.map((u) => '<span class="badge badge-ok" style="margin:2px;cursor:pointer;" title="Click to revoke" onclick="revokeOwner(\'' + p.id + '\', \'' + u + '\')">' + u + " ×</span>").join("")
          : '<span style="color:var(--muted);font-size:12px;">None</span>';

        return '<tr>' +
          '<td><strong>' + p.name + '</strong><div style="font-size:11px;color:var(--muted);">' + p.id + '</div></td>' +
          '<td>' + p.category + '</td>' +
          '<td><span class="badge ' + (p.active ? "badge-ok" : "badge-off") + '">' + (p.active ? "Active" : "Disabled") + '</span></td>' +
          '<td>' + ownerChips + '</td>' +
          '<td><div class="row-actions">' +
            '<button class="btn-ghost" onclick="toggleProduct(\'' + p.id + '\')">' + (p.active ? "Disable" : "Enable") + '</button>' +
            '<button class="btn-danger" onclick="deleteProduct(\'' + p.id + '\')">Delete</button>' +
          '</div></td></tr>';
      }).join("");
    }

    function renderAll() {
      renderStats();
      renderSelect();
      renderProducts();
    }

    async function pingApi() {
      const base = getBaseUrl();
      const statEl = document.getElementById("statApi");
      const dot = document.getElementById("healthDot");
      statEl.textContent = "Checking...";
      try {
        const res = await fetch(base + "/health", { cache: "no-store" });
        if (res.ok) {
          statEl.textContent = "Online";
          dot.style.background = "#22c55e";
          setStatus("Connected to " + base + "/health (" + res.status + ").");
        } else {
          statEl.textContent = "HTTP " + res.status;
          dot.style.background = "#f59e0b";
          setStatus("API responded with status " + res.status + ".");
        }
      } catch (_) {
        statEl.textContent = "Offline";
        dot.style.background = "#ef4444";
        setStatus("Could not reach " + base + "/health.");
      }
    }

    function exportJson() {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "green-assets-products.json";
      a.click();
      URL.revokeObjectURL(url);
      setStatus("Exported green-assets-products.json.");
    }

    async function resetDefaults() {
      try {
        await apiJson("/api/dashboard/seed-defaults", { method: "POST" });
        await loadDashboardState();
        setStatus("Seeded default products into Supabase.");
      } catch (err) {
        setStatus("Failed to seed defaults: " + err.message);
      }
    }

    renderAll();
    pingApi();
    checkSession().then(loadDashboardState);
  </script>
</body>
</html>`;

// ---------- Discord OAuth2 Routes ----------
app.get("/auth/discord", (req, res) => {
  if (!CLIENT_ID || !DISCORD_CLIENT_SECRET) {
    return res
      .status(500)
      .send("CLIENT_ID or DISCORD_CLIENT_SECRET is not configured on the server.");
  }

  const state = crypto.randomBytes(16).toString("hex");
  const isSecure = BASE_URL.startsWith("https://");
  const flags = [
    `${OAUTH_STATE_COOKIE}=${state}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=600",
  ];
  if (isSecure) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));

  const redirectUri = `${BASE_URL}/auth/discord/callback`;
  const authUrl = new URL("https://discord.com/api/oauth2/authorize");
  authUrl.searchParams.set("client_id", CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "identify");
  authUrl.searchParams.set("state", state);

  return res.redirect(authUrl.toString());
});

app.get("/auth/discord/callback", async (req, res) => {
  const code = String(req.query.code || "");
  const state = String(req.query.state || "");
  const cookies = parseCookies(req);

  if (!code || !state || cookies[OAUTH_STATE_COOKIE] !== state) {
    return res.status(400).send("Invalid OAuth state. Please try logging in again.");
  }

  try {
    const redirectUri = `${BASE_URL}/auth/discord/callback`;
    const body = new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: DISCORD_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    });

    const tokenResp = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    if (!tokenResp.ok) {
      const errText = await tokenResp.text();
      await sendOwnerErrorDm("oauth:token", errText);
      return res.status(502).send("Failed to exchange Discord login code.");
    }

    const tokenJson = await tokenResp.json();
    const userResp = await fetch("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });

    if (!userResp.ok) {
      return res.status(502).send("Failed to fetch Discord profile.");
    }

    const discordUser = await userResp.json();
    const avatarUrl = discordUser.avatar
      ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png`
      : "https://cdn.discordapp.com/embed/avatars/0.png";

    setSessionCookie(res, {
      discord_user_id: String(discordUser.id),
      username: discordUser.global_name || discordUser.username || "Discord User",
      avatar_url: avatarUrl,
    });

    return res.redirect("/dashboard");
  } catch (err) {
    await sendOwnerErrorDm("oauth:callback", err);
    return res.status(500).send("Unexpected authentication error.");
  }
});

app.post("/auth/logout", (_req, res) => {
  clearSessionCookie(res);
  return res.json({ ok: true });
});

// ---------- HTTP Routes ----------
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    discordReady,
    store: DEFAULT_STORE_ID,
  });
});

app.get("/", (_req, res) => {
  res.type("html").send(DASHBOARD_HTML);
});

app.get("/dashboard", (_req, res) => {
  res.type("html").send(DASHBOARD_HTML);
});

app.get("/api/dashboard/me", (req, res) => {
  const session = getDashboardSession(req);
  if (!session) {
    return res.json({ authenticated: false, user: null });
  }
  return res.json({
    authenticated: true,
    user: {
      discord_user_id: session.discord_user_id,
      username: session.username,
      avatar_url: session.avatar_url,
    },
  });
});

app.get("/api/dashboard/state", requireDashboardSession, async (_req, res) => {
  try {
    const dashboardState = await fetchSupabaseDashboardState();
    return res.json({ ok: true, ...dashboardState });
  } catch (err) {
    await sendOwnerErrorDm("dashboard:getState", err);
    return res.status(500).json({ ok: false, detail: "Failed to load dashboard state from Supabase." });
  }
});

app.post("/api/dashboard/seed-defaults", requireDashboardSession, async (_req, res) => {
  try {
    for (const item of DEFAULT_PRODUCTS) {
      await upsertSupabaseProduct(item);
    }
    return res.json({ ok: true, count: DEFAULT_PRODUCTS.length });
  } catch (err) {
    await sendOwnerErrorDm("dashboard:seedDefaults", err);
    return res.status(500).json({ ok: false, detail: "Failed to seed default products." });
  }
});

app.post("/api/dashboard/products", requireDashboardSession, async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const id = String(req.body?.id || name).trim();
  const category = String(req.body?.category || "System").trim();
  const active = req.body?.active !== false;

  if (!name || !id) {
    return res.status(400).json({ ok: false, detail: "Product name and ID are required." });
  }

  try {
    await upsertSupabaseProduct({ id, name, category, active });
    return res.json({ ok: true, product: { id, name, category, active } });
  } catch (err) {
    await sendOwnerErrorDm("dashboard:saveProduct", err);
    return res.status(500).json({ ok: false, detail: "Failed to save product in Supabase." });
  }
});

app.post("/api/dashboard/products/:id/toggle", requireDashboardSession, async (req, res) => {
  const id = String(req.params.id || "").trim();
  if (!id) {
    return res.status(400).json({ ok: false, detail: "Product ID is required." });
  }

  try {
    const { data: row, error } = await supabase
      .from("products")
      .select("product_id, name, category, active")
      .eq("product_id", id)
      .maybeSingle();

    if (error) throw error;
    if (!row) {
      return res.status(404).json({ ok: false, detail: "Product not found." });
    }

    const nextActive = !(row.active !== false);
    const { error: updErr } = await supabase
      .from("products")
      .update({ active: nextActive, updated_at: new Date().toISOString() })
      .eq("product_id", id);

    if (updErr) throw updErr;
    return res.json({ ok: true, id, active: nextActive });
  } catch (err) {
    await sendOwnerErrorDm("dashboard:toggleProduct", err);
    return res.status(500).json({ ok: false, detail: "Failed to toggle product status." });
  }
});

app.delete("/api/dashboard/products/:id", requireDashboardSession, async (req, res) => {
  const id = String(req.params.id || "").trim();
  if (!id) {
    return res.status(400).json({ ok: false, detail: "Product ID is required." });
  }

  try {
    const { error } = await supabase
      .from("products")
      .delete()
      .eq("product_id", id);

    if (error) throw error;
    return res.json({ ok: true, id });
  } catch (err) {
    await sendOwnerErrorDm("dashboard:deleteProduct", err);
    return res.status(500).json({ ok: false, detail: "Failed to delete product from Supabase." });
  }
});

app.post("/api/dashboard/licenses/grant", requireDashboardSession, async (req, res) => {
  const productId = String(req.body?.product_id || "").trim();
  const robloxUserId = Number(req.body?.roblox_user_id);

  if (!productId || !Number.isFinite(robloxUserId) || robloxUserId <= 0) {
    return res.status(400).json({ ok: false, detail: "Valid product_id and roblox_user_id are required." });
  }

  try {
    const { error } = await supabase
      .from("licenses")
      .upsert(
        {
          roblox_user_id: robloxUserId,
          product_id: productId,
          receipt_id: `dash_${crypto.randomBytes(6).toString("hex")}`,
          created_at: new Date().toISOString(),
        },
        { onConflict: "roblox_user_id,product_id" }
      );

    if (error) throw error;
    return res.json({ ok: true, product_id: productId, roblox_user_id: robloxUserId });
  } catch (err) {
    await sendOwnerErrorDm("dashboard:grantLicense", err);
    return res.status(500).json({ ok: false, detail: "Failed to grant license in Supabase." });
  }
});

app.post("/api/dashboard/licenses/revoke", requireDashboardSession, async (req, res) => {
  const productId = String(req.body?.product_id || "").trim();
  const robloxUserId = Number(req.body?.roblox_user_id);

  if (!productId || !Number.isFinite(robloxUserId) || robloxUserId <= 0) {
    return res.status(400).json({ ok: false, detail: "Valid product_id and roblox_user_id are required." });
  }

  try {
    const { error } = await supabase
      .from("licenses")
      .delete()
      .eq("product_id", productId)
      .eq("roblox_user_id", robloxUserId);

    if (error) throw error;
    return res.json({ ok: true, product_id: productId, roblox_user_id: robloxUserId });
  } catch (err) {
    await sendOwnerErrorDm("dashboard:revokeLicense", err);
    return res.status(500).json({ ok: false, detail: "Failed to revoke license in Supabase." });
  }
});

// ---------- Discord Bot & Startup ----------
client.once("ready", async () => {
  discordReady = true;
  console.log(`[Discord] Logged in as ${client.user.tag}`);

  try {
    commands = getAllCommandBuilders();
    if (DISCORD_TOKEN && CLIENT_ID && commands.length > 0) {
      const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
      console.log(`[Discord] Registered ${commands.length} slash command(s).`);
    }
  } catch (err) {
    await sendOwnerErrorDm("registerSlashCommands", err);
  }

  await flushPendingErrorAlerts();
});

client.on("interactionCreate", async (interaction) => {
  try {
    await dispatchInteraction(interaction, { supabase, client, sendOwnerErrorDm });
  } catch (err) {
    await sendOwnerErrorDm("dispatchInteraction", err);
  }
});

(async () => {
  try {
    await loadCogs();
  } catch (err) {
    await sendOwnerErrorDm("loadCogs", err);
  }

  app.listen(PORT, () => {
    console.log(`[Server] Listening on ${BASE_URL}`);
    if (DISCORD_TOKEN) {
      client.login(DISCORD_TOKEN).catch((err) => {
        sendOwnerErrorDm("discordLogin", err);
      });
    } else {
      console.warn("[Discord] DISCORD_TOKEN not set; running web server only.");
    }
  });
})();
