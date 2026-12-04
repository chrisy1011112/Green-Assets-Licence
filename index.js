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

const cogsModule = require("./cogs");

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = String(process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(
  /\/+$/,
  ""
);
const DISCORD_TOKEN = String(process.env.DISCORD_TOKEN || "").trim();
const CLIENT_ID = String(process.env.CLIENT_ID || "").trim();
const DISCORD_CLIENT_SECRET = String(process.env.DISCORD_CLIENT_SECRET || "").trim();
const ROBLOX_CLIENT_ID = String(process.env.ROBLOX_CLIENT_ID || "").trim();
const ROBLOX_CLIENT_SECRET = String(process.env.ROBLOX_CLIENT_SECRET || "").trim();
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
const SESSION_COOKIE_NAME = "ga_session";
const OAUTH_STATE_COOKIE = "ga_oauth_state";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

const DEFAULT_STORE_ID = "st_green_assets_hub";
const DEFAULT_PRODUCTS = [
  { id: "Chat-tag", name: "Chat-tag", category: "System", active: true, storage_paths: [] },
  { id: "Cadbury Fingers", name: "Cadbury Fingers", category: "Retail Prop", active: true, storage_paths: [] },
  { id: "Matchmakers", name: "Matchmakers", category: "Retail Prop", active: true, storage_paths: [] },
  { id: "Pringles", name: "Pringles", category: "Retail Prop", active: true, storage_paths: [] },
  { id: "Weetabix", name: "Weetabix", category: "Retail Prop", active: true, storage_paths: [] },
  { id: "McVitie's Jaffa Cakes", name: "McVitie's Jaffa Cakes", category: "Retail Prop", active: true, storage_paths: [] },
  { id: "Mr Kipling Cherry Bakewells", name: "Mr Kipling Cherry Bakewells", category: "Retail Prop", active: true, storage_paths: [] },
  { id: "Mr Kipling French Fancies", name: "Mr Kipling French Fancies", category: "Retail Prop", active: true, storage_paths: [] },
  { id: "Maltesers", name: "Maltesers", category: "Retail Prop", active: true, storage_paths: [] },
];

let client = null;
let supabase = null;
let discordReady = false;
let commands = [];
const pendingErrorAlerts = [];

// ---------- Cogs Loader Wrapper ----------
async function initCogs() {
  if (typeof cogsModule.loadCogs === "function") {
    await cogsModule.loadCogs();
  }
}

function resolveCommandBuilders() {
  if (typeof cogsModule.getAllCommandBuilders === "function") {
    const res = cogsModule.getAllCommandBuilders();
    if (Array.isArray(res)) return res;
    if (res instanceof Map) {
      return Array.from(res.values())
        .map((c) => c?.data?.toJSON?.() ?? c?.data)
        .filter(Boolean);
    }
  }
  const fallback = cogsModule.commands || cogsModule.cogs;
  if (Array.isArray(fallback)) {
    return fallback.map((c) => c?.data?.toJSON?.() ?? c?.data).filter(Boolean);
  }
  if (fallback instanceof Map) {
    return Array.from(fallback.values())
      .map((c) => c?.data?.toJSON?.() ?? c?.data)
      .filter(Boolean);
  }
  return [];
}

async function handleCogInteraction(interaction, ctx) {
  if (typeof cogsModule.dispatchInteraction === "function") {
    return cogsModule.dispatchInteraction(interaction, ctx);
  }
}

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
app.set("trust proxy", 1);
app.use(express.json());

client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages],
});
client.on("error", (err) => sendOwnerErrorDm("discordClientError", err));

// ---------- Cookie & Session Helpers ----------
function getEffectiveBaseUrl(req) {
  const proto = req.get("x-forwarded-proto") || req.protocol || "http";
  const host = req.get("x-forwarded-host") || req.get("host");
  if (host) return `${proto}://${host}`.replace(/\/+$/, "");
  return BASE_URL;
}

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
  return API_SECRET || ROBLOX_CLIENT_SECRET || DISCORD_CLIENT_SECRET || SUPABASE_SERVICE_KEY;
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

function setSessionCookie(res, sessionPayload, effectiveBaseUrl = BASE_URL) {
  const token = signToken({
    ...sessionPayload,
    exp: Date.now() + SESSION_TTL_SECONDS * 1000,
  });
  const isHttps = String(effectiveBaseUrl).startsWith("https://");
  const flags = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    isHttps ? "SameSite=None" : "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (isHttps) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));
}

function clearSessionCookie(res, effectiveBaseUrl = BASE_URL) {
  const isHttps = String(effectiveBaseUrl).startsWith("https://");
  const flags = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    isHttps ? "SameSite=None" : "SameSite=Lax",
    "Max-Age=0",
  ];
  if (isHttps) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));
}

function getRobloxSession(req) {
  const authHeader = String(req.headers?.authorization || "");
  if (authHeader.startsWith("Bearer ")) {
    const bearerToken = authHeader.slice(7).trim();
    const parsedBearer = verifyToken(bearerToken);
    if (parsedBearer?.roblox_user_id) return parsedBearer;
  }

  const cookies = parseCookies(req);
  const parsed = verifyToken(cookies[SESSION_COOKIE_NAME]);
  if (!parsed || !parsed.roblox_user_id) return null;
  return parsed;
}

function requireRobloxSession(req, res, next) {
  const session = getRobloxSession(req);
  if (!session) {
    return res.status(401).json({
      ok: false,
      detail: "Please sign in with your Roblox account first.",
    });
  }
  req.robloxSession = session;
  return next();
}

// ---------- Roblox Lookup, Catalog & Storage Helpers ----------
async function resolveRobloxProfile(input) {
  const clean = String(input || "").trim();
  if (!clean) return null;

  try {
    if (/^\d+$/.test(clean)) {
      const userId = Number(clean);
      const resp = await fetch(`https://users.roblox.com/v1/users/${userId}`);
      if (resp.ok) {
        const data = await resp.json();
        if (data?.id) {
          return {
            roblox_user_id: Number(data.id),
            roblox_username: data.name || String(data.id),
            display_name: data.displayName || data.name || String(data.id),
          };
        }
      }
    } else {
      const resp = await fetch("https://users.roblox.com/v1/usernames/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usernames: [clean], excludeBannedUsers: false }),
      });
      if (resp.ok) {
        const data = await resp.json();
        const match = data?.data?.[0];
        if (match?.id) {
          return {
            roblox_user_id: Number(match.id),
            roblox_username: match.name || clean,
            display_name: match.displayName || match.name || clean,
          };
        }
      }
    }
  } catch (err) {
    console.warn("[RobloxLookup] External API failed, checking Supabase fallback:", err?.message || err);
  }

  // Fallback: check Supabase licenses or linked_accounts if external API is unreachable
  if (/^\d+$/.test(clean)) {
    const userId = Number(clean);
    const { data: lic } = await supabase
      .from("licenses")
      .select("roblox_user_id")
      .eq("roblox_user_id", userId)
      .limit(1)
      .maybeSingle();
    if (lic?.roblox_user_id) {
      return {
        roblox_user_id: Number(lic.roblox_user_id),
        roblox_username: `User_${lic.roblox_user_id}`,
        display_name: `User_${lic.roblox_user_id}`,
      };
    }
  } else {
    const { data: linked } = await supabase
      .from("linked_accounts")
      .select("roblox_user_id, roblox_username")
      .ilike("roblox_username", clean)
      .limit(1)
      .maybeSingle();
    if (linked?.roblox_user_id) {
      return {
        roblox_user_id: Number(linked.roblox_user_id),
        roblox_username: linked.roblox_username || clean,
        display_name: linked.roblox_username || clean,
      };
    }
  }

  return null;
}

function normalizeStoragePaths(rawPaths, fallbackSingle) {
  const list = [];
  const pushVal = (v) => {
    if (Array.isArray(v)) {
      v.forEach(pushVal);
      return;
    }
    if (typeof v === "string") {
      for (const part of v.split(/[\r\n,]+/)) {
        const clean = part.trim();
        if (clean && !list.includes(clean)) list.push(clean);
      }
    }
  };
  pushVal(rawPaths);
  pushVal(fallbackSingle);
  return list;
}

async function getCatalogMap() {
  const map = new Map();
  for (const item of DEFAULT_PRODUCTS) {
    map.set(item.id, { ...item });
  }

  try {
    const resp = await fetch(PRODUCTS_URL);
    if (resp.ok) {
      const json = await resp.json();
      if (json?.products && typeof json.products === "object") {
        for (const [pid, val] of Object.entries(json.products)) {
          const prev = map.get(pid) || {};
          const paths = normalizeStoragePaths(val?.storage_paths, val?.storage_path || prev.storage_paths);
          map.set(pid, {
            id: pid,
            name: val?.name || prev.name || pid,
            category: val?.category || prev.category || (pid === "Chat-tag" ? "System" : "Retail Prop"),
            active: typeof val?.active === "boolean" ? val.active : prev.active ?? true,
            description: val?.description || prev.description || "",
            storage_paths: paths,
          });
        }
      }
    }
  } catch (_err) {
    // Fallback to Supabase/defaults
  }

  const { data: prodRows, error: prodErr } = await supabase
    .from("products")
    .select("product_id, name, category, active, description, storage_path, storage_paths");

  const rows =
    !prodErr && Array.isArray(prodRows)
      ? prodRows
      : (
          await supabase
            .from("products")
            .select("product_id, name, description, storage_path")
        ).data || [];

  for (const row of rows) {
    const pid = String(row.product_id || "").trim();
    if (!pid) continue;
    const prev = map.get(pid) || {};
    const paths = normalizeStoragePaths(
      row.storage_paths || prev.storage_paths,
      row.storage_path || prev.storage_paths
    );
    map.set(pid, {
      id: pid,
      name: String(row.name || prev.name || pid).trim(),
      category: row.category || prev.category || (pid === "Chat-tag" ? "System" : "Retail Prop"),
      active: typeof row.active === "boolean" ? row.active : prev.active ?? true,
      description: row.description || prev.description || "",
      storage_paths: paths,
    });
  }

  return map;
}

async function resolveStorageDownloadUrl(storagePath) {
  const cleanPath = String(storagePath || "").trim();
  if (!cleanPath) return null;
  if (/^https?:\/\//i.test(cleanPath)) return cleanPath;

  const { data: signed, error } = await supabase.storage
    .from(STORAGE_BUCKET)
    .createSignedUrl(cleanPath, 120, { download: true });

  if (error || !signed?.signedUrl) {
    await sendOwnerErrorDm("createSignedUrl", error?.message || `Failed to sign ${cleanPath}`);
    return null;
  }
  return signed.signedUrl;
}

async function buildDashboardPayloadForSession(session) {
  const robloxUserId = Number(session.roblox_user_id);
  const catalogMap = await getCatalogMap();

  const { data: myLicRows, error: myLicErr } = await supabase
    .from("licenses")
    .select("product_id, created_at")
    .eq("roblox_user_id", robloxUserId)
    .order("created_at", { ascending: false });

  if (myLicErr) throw myLicErr;

  const ownedProducts = [];
  const seen = new Set();
  for (const row of myLicRows || []) {
    const pid = String(row.product_id || "").trim();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);

    const meta = catalogMap.get(pid) || {
      id: pid,
      name: pid,
      category: "System",
      active: true,
      description: "",
      storage_paths: [],
    };
    const files = (meta.storage_paths || []).map((p, idx) => ({
      index: idx,
      label: p.split("/").pop() || `File ${idx + 1}`,
    }));

    ownedProducts.push({
      id: pid,
      name: meta.name,
      category: meta.category,
      description: meta.description || "",
      files,
      acquired_at: row.created_at || null,
    });
  }

  return {
    storeId: DEFAULT_STORE_ID,
    user: {
      roblox_user_id: robloxUserId,
      roblox_username: session.roblox_username,
      display_name: session.display_name || session.roblox_username,
    },
    ownedProducts,
  };
}

// ---------- Dashboard HTML ----------
const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Green Assets — My Licences</title>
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
    .row-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    input, button, a.btn {
      font-family: inherit; font-size: 13px; border-radius: 8px;
      border: 1px solid var(--border); background: var(--panel-2);
      color: var(--text); padding: 8px 12px; text-decoration: none;
    }
    button, a.btn { cursor: pointer; font-weight: 600; display: inline-block; }
    .btn-primary { background: var(--accent); color: #06210f; border-color: var(--accent); }
    .btn-ghost { background: transparent; }
    main {
      max-width: 1100px; margin: 24px auto; padding: 0 20px 48px;
      display: grid; gap: 20px;
    }
    .auth-banner {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px;
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px;
    }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 18px; }
    .owned-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 14px;
      margin-top: 14px;
    }
    .owned-item {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 12px;
    }
    .badge {
      display: inline-block; padding: 3px 8px; border-radius: 999px;
      font-size: 11px; font-weight: 600; background: var(--accent-dim); color: #86efac;
    }
    .status-msg { font-size: 12px; color: var(--muted); margin-top: 12px; min-height: 16px; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="dot"></div>
      <div>
        <h1>Green Assets — My Licences</h1>
        <p>Store: <strong id="storeLabel">st_green_assets_hub</strong></p>
      </div>
    </div>
    <div class="row-actions">
      <button class="btn-ghost" type="button" id="refreshBtn">Refresh</button>
    </div>
  </header>

  <main>
    <section class="auth-banner">
      <div>
        <strong id="authTitle">Sign in with Roblox</strong>
        <div style="font-size: 12px; color: var(--muted);" id="authSub">Enter your Roblox username or User ID to view and download your licences.</div>
      </div>
      <div class="row-actions" id="authActions">
        <form class="row-actions" id="robloxLoginForm">
          <input id="robloxLoginInput" type="text" placeholder="Roblox Username or User ID" required style="width: 230px;" />
          <button id="robloxLoginBtn" class="btn-primary" type="submit">Login</button>
        </form>
      </div>
    </section>

    <section class="card">
      <h2 style="margin: 0; font-size: 16px;">My Licences</h2>
      <div style="font-size: 12px; color: var(--muted); margin-top: 4px;" id="linkedInfo">Sign in with your Roblox account above to view your licences.</div>
      <div class="owned-grid" id="ownedGrid"></div>
      <div class="status-msg" id="statusMsg"></div>
    </section>
  </main>

  <script>
    const TOKEN_KEY = "ga_session_token";

    let state = {
      storeId: "st_green_assets_hub",
      authenticated: false,
      oauthConfigured: false,
      user: null,
      ownedProducts: []
    };

    function setStatus(msg) {
      const el = document.getElementById("statusMsg");
      if (el) el.textContent = msg;
    }

    function getAuthHeaders() {
      const token = sessionStorage.getItem(TOKEN_KEY);
      return token ? { Authorization: "Bearer " + token } : {};
    }

    async function loadDashboardState() {
      try {
        const meRes = await fetch("/api/dashboard/me", {
          credentials: "same-origin",
          headers: getAuthHeaders(),
          cache: "no-store"
        });
        const meData = await meRes.json().catch(() => ({}));
        state.oauthConfigured = Boolean(meData.oauthConfigured);

        if (!meData.authenticated) {
          state.authenticated = false;
          state.user = null;
          state.ownedProducts = [];
          renderAll();
          return;
        }

        const res = await fetch("/api/dashboard/state", {
          credentials: "same-origin",
          headers: getAuthHeaders(),
          cache: "no-store"
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          throw new Error(data.detail || "HTTP " + res.status);
        }

        state = {
          storeId: data.storeId || "st_green_assets_hub",
          authenticated: true,
          oauthConfigured: state.oauthConfigured,
          user: data.user || null,
          ownedProducts: Array.isArray(data.ownedProducts) ? data.ownedProducts : []
        };
        renderAll();
      } catch (err) {
        setStatus(err.message);
      }
    }

    async function loginWithRoblox(e) {
      e.preventDefault();
      const input = document.getElementById("robloxLoginInput");
      const btn = document.getElementById("robloxLoginBtn");
      const value = input ? input.value.trim() : "";
      if (!value) return;

      if (btn) {
        btn.disabled = true;
        btn.textContent = "Signing in...";
      }
      setStatus("Looking up Roblox account...");

      try {
        const res = await fetch("/auth/roblox/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ roblox_user: value })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          throw new Error(data.detail || "Could not sign in with Roblox.");
        }
        if (data.token) {
          sessionStorage.setItem(TOKEN_KEY, data.token);
        }
        setStatus("Signed in as " + data.user.roblox_username + ".");
        await loadDashboardState();
      } catch (err) {
        setStatus(err.message);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Login";
        }
      }
    }

    async function logoutRoblox() {
      sessionStorage.removeItem(TOKEN_KEY);
      await fetch("/auth/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: getAuthHeaders()
      }).catch(() => {});
      setStatus("Signed out.");
      await loadDashboardState();
    }

    async function downloadProductFile(productId, fileIndex, buttonEl) {
      const originalText = buttonEl.textContent;
      buttonEl.disabled = true;
      buttonEl.textContent = "Preparing...";
      setStatus("Generating download link...");

      try {
        const res = await fetch("/api/dashboard/download/" + encodeURIComponent(productId), {
          method: "POST",
          credentials: "same-origin",
          headers: Object.assign({ "Content-Type": "application/json" }, getAuthHeaders()),
          body: JSON.stringify({ file_index: fileIndex })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          throw new Error(data.detail || "HTTP " + res.status);
        }
        window.location.href = data.download_url;
        setStatus("Download started for " + (data.product_name || productId) + ".");
      } catch (err) {
        setStatus("Download failed: " + err.message);
      } finally {
        buttonEl.disabled = false;
        buttonEl.textContent = originalText;
      }
    }

    function renderAuthBanner() {
      const titleEl = document.getElementById("authTitle");
      const subEl = document.getElementById("authSub");
      const actionsEl = document.getElementById("authActions");

      if (state.authenticated && state.user) {
        titleEl.textContent = "Signed in as " + state.user.roblox_username;
        subEl.textContent = "Roblox User ID: " + state.user.roblox_user_id;
        actionsEl.innerHTML = '<button class="btn-ghost" type="button" id="logoutBtn">Logout</button>';
        const logoutBtn = document.getElementById("logoutBtn");
        if (logoutBtn) logoutBtn.addEventListener("click", logoutRoblox);
      } else {
        titleEl.textContent = "Sign in with Roblox";
        subEl.textContent = "Enter your Roblox username or User ID to view and download your licences.";
        const oauthBtn = state.oauthConfigured
          ? '<a class="btn btn-primary" href="/auth/roblox">Login with Roblox OAuth</a>'
          : "";
        actionsEl.innerHTML =
          oauthBtn +
          '<form class="row-actions" id="robloxLoginForm">' +
            '<input id="robloxLoginInput" type="text" placeholder="Roblox Username or User ID" required style="width: 230px;" />' +
            '<button id="robloxLoginBtn" class="btn-primary" type="submit">Login</button>' +
          "</form>";
        const form = document.getElementById("robloxLoginForm");
        if (form) form.addEventListener("submit", loginWithRoblox);
      }
    }

    function renderOwnedProducts() {
      const linkedInfo = document.getElementById("linkedInfo");
      const grid = document.getElementById("ownedGrid");

      if (!state.authenticated || !state.user) {
        linkedInfo.textContent = "Sign in with your Roblox account above to view your licences.";
        grid.innerHTML = "";
        return;
      }

      linkedInfo.textContent = "Roblox Account: " + state.user.roblox_username + " (" + state.user.roblox_user_id + ")";

      if (!state.ownedProducts.length) {
        grid.innerHTML = '<div style="color:var(--muted);font-size:13px;">No licences found for this Roblox account yet.</div>';
        return;
      }

      grid.innerHTML = state.ownedProducts.map((item) => {
        const buttons = item.files && item.files.length
          ? item.files.map((f) =>
              '<button class="btn-primary dl-btn" type="button" data-pid="' +
              encodeURIComponent(item.id) +
              '" data-idx="' +
              f.index +
              '">Download ' +
              f.label +
              "</button>"
            ).join("")
          : '<span style="color:var(--muted);font-size:12px;">No file uploaded yet</span>';

        return '<div class="owned-item">' +
          "<div>" +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">' +
              "<strong>" + item.name + "</strong>" +
              '<span class="badge">' + item.category + "</span>" +
            "</div>" +
            '<div style="font-size:12px;color:var(--muted);margin-top:6px;">' + (item.description || "Licensed Green Assets product") + "</div>" +
          "</div>" +
          '<div class="row-actions">' + buttons + "</div>" +
        "</div>";
      }).join("");

      grid.querySelectorAll(".dl-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const pid = decodeURIComponent(btn.getAttribute("data-pid") || "");
          const idx = Number(btn.getAttribute("data-idx") || 0);
          downloadProductFile(pid, idx, btn);
        });
      });
    }

    function renderAll() {
      renderAuthBanner();
      renderOwnedProducts();
    }

    document.addEventListener("DOMContentLoaded", () => {
      const initialForm = document.getElementById("robloxLoginForm");
      if (initialForm) initialForm.addEventListener("submit", loginWithRoblox);
      const refreshBtn = document.getElementById("refreshBtn");
      if (refreshBtn) refreshBtn.addEventListener("click", loadDashboardState);
      renderAll();
      loadDashboardState();
    });
  </script>
</body>
</html>`;

// ---------- Roblox Login & OAuth2 Routes ----------
app.post("/auth/roblox/login", async (req, res) => {
  const input = String(req.body?.roblox_user || "").trim();
  if (!input) {
    return res.status(400).json({ ok: false, detail: "Enter a Roblox username or User ID." });
  }

  try {
    const profile = await resolveRobloxProfile(input);
    if (!profile) {
      return res.status(404).json({ ok: false, detail: "Roblox account not found." });
    }

    const effectiveBase = getEffectiveBaseUrl(req);
    const token = signToken({
      ...profile,
      exp: Date.now() + SESSION_TTL_SECONDS * 1000,
    });
    setSessionCookie(res, profile, effectiveBase);
    return res.json({ ok: true, user: profile, token });
  } catch (err) {
    await sendOwnerErrorDm("auth:robloxLogin", err);
    return res.status(500).json({ ok: false, detail: "Failed to verify Roblox account." });
  }
});

app.get("/auth/roblox", (req, res) => {
  if (!ROBLOX_CLIENT_ID || !ROBLOX_CLIENT_SECRET) {
    return res.redirect("/dashboard");
  }

  const effectiveBase = getEffectiveBaseUrl(req);
  const state = crypto.randomBytes(16).toString("hex");
  const isHttps = effectiveBase.startsWith("https://");
  const flags = [
    `${OAUTH_STATE_COOKIE}=${state}`,
    "Path=/",
    "HttpOnly",
    isHttps ? "SameSite=None" : "SameSite=Lax",
    "Max-Age=600",
  ];
  if (isHttps) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));

  const redirectUri = `${effectiveBase}/auth/roblox/callback`;
  const authUrl = new URL("https://apis.roblox.com/oauth/v1/authorize");
  authUrl.searchParams.set("client_id", ROBLOX_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "openid profile");
  authUrl.searchParams.set("state", state);

  return res.redirect(302, authUrl.toString());
});

app.get("/auth/roblox/callback", async (req, res) => {
  const code = String(req.query.code || "");
  const state = String(req.query.state || "");
  const cookies = parseCookies(req);
  const effectiveBase = getEffectiveBaseUrl(req);

  if (!code || !state || cookies[OAUTH_STATE_COOKIE] !== state) {
    return res.status(400).send("Invalid Roblox OAuth state. Please try again.");
  }

  try {
    const redirectUri = `${effectiveBase}/auth/roblox/callback`;
    const body = new URLSearchParams({
      client_id: ROBLOX_CLIENT_ID,
      client_secret: ROBLOX_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    });

    const tokenResp = await fetch("https://apis.roblox.com/oauth/v1/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    if (!tokenResp.ok) {
      const errText = await tokenResp.text();
      await sendOwnerErrorDm("robloxOauth:token", errText);
      return res.status(502).send("Failed to exchange Roblox login code.");
    }

    const tokenJson = await tokenResp.json();
    const userResp = await fetch("https://apis.roblox.com/oauth/v1/userinfo", {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });

    if (!userResp.ok) {
      return res.status(502).send("Failed to fetch Roblox user profile.");
    }

    const rbxUser = await userResp.json();
    const robloxUserId = Number(rbxUser.sub);
    if (!robloxUserId) {
      return res.status(502).send("Invalid Roblox user ID returned.");
    }

    setSessionCookie(
      res,
      {
        roblox_user_id: robloxUserId,
        roblox_username: rbxUser.preferred_username || rbxUser.name || String(robloxUserId),
        display_name: rbxUser.nickname || rbxUser.name || String(robloxUserId),
      },
      effectiveBase
    );

    return res.redirect("/dashboard");
  } catch (err) {
    await sendOwnerErrorDm("robloxOauth:callback", err);
    return res.status(500).send("Unexpected Roblox login error.");
  }
});

app.post("/auth/logout", (req, res) => {
  clearSessionCookie(res, getEffectiveBaseUrl(req));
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
  const session = getRobloxSession(req);
  const oauthConfigured = Boolean(ROBLOX_CLIENT_ID && ROBLOX_CLIENT_SECRET);
  if (!session) {
    return res.json({ authenticated: false, oauthConfigured, user: null });
  }
  return res.json({
    authenticated: true,
    oauthConfigured,
    user: {
      roblox_user_id: session.roblox_user_id,
      roblox_username: session.roblox_username,
      display_name: session.display_name || session.roblox_username,
    },
  });
});

app.get("/api/dashboard/state", requireRobloxSession, async (req, res) => {
  try {
    const payload = await buildDashboardPayloadForSession(req.robloxSession);
    return res.json({ ok: true, ...payload });
  } catch (err) {
    await sendOwnerErrorDm("dashboard:getState", err);
    return res.status(500).json({ ok: false, detail: "Failed to load licences." });
  }
});

app.post("/api/dashboard/download/:productId", requireRobloxSession, async (req, res) => {
  const productId = String(req.params.productId || "").trim();
  const fileIndex = Math.max(0, Number(req.body?.file_index) || 0);
  if (!productId) {
    return res.status(400).json({ ok: false, detail: "Invalid product ID." });
  }

  try {
    const robloxUserId = Number(req.robloxSession.roblox_user_id);

    const { data: licenseRow, error: licErr } = await supabase
      .from("licenses")
      .select("product_id")
      .eq("roblox_user_id", robloxUserId)
      .eq("product_id", productId)
      .limit(1)
      .maybeSingle();

    if (licErr) throw licErr;
    if (!licenseRow) {
      return res.status(403).json({
        ok: false,
        detail: "Access denied: this Roblox account does not own a licence for this product.",
      });
    }

    const catalogMap = await getCatalogMap();
    const meta = catalogMap.get(productId);
    const chosenPath = meta?.storage_paths?.[fileIndex] || "";
    if (!chosenPath) {
      return res.status(404).json({
        ok: false,
        detail: "No file path configured for this product.",
      });
    }

    const downloadUrl = await resolveStorageDownloadUrl(chosenPath);
    if (!downloadUrl) {
      return res.status(502).json({
        ok: false,
        detail: "Could not generate download link from storage.",
      });
    }

    return res.json({
      ok: true,
      product_id: productId,
      product_name: meta?.name || productId,
      download_url: downloadUrl,
    });
  } catch (err) {
    await sendOwnerErrorDm("dashboard:download", err);
    return res.status(500).json({ ok: false, detail: "Failed to prepare download." });
  }
});

// ---------- Discord Bot & Startup ----------
client.once("clientReady", async () => {
  discordReady = true;
  console.log(`[Discord] Logged in as ${client.user.tag}`);

  try {
    commands = resolveCommandBuilders();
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
    await handleCogInteraction(interaction, { supabase, client, sendOwnerErrorDm });
  } catch (err) {
    await sendOwnerErrorDm("dispatchInteraction", err);
  }
});

(async () => {
  try {
    await initCogs();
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
