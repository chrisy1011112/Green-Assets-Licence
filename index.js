const crypto = require("crypto");
const express = require("express");
const { createClient } = require("@supabase/supabase-js");
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  AttachmentBuilder,
} = require("discord.js");

const PORT = Number(process.env.PORT || 10000);
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const API_SECRET = process.env.API_SECRET || "e3b994af8365f91b450c0a4238355da5";

const ADMIN_PANEL_PASSWORD = process.env.ADMIN_PANEL_PASSWORD || API_SECRET;
const SESSION_SIGNING_SECRET =
  process.env.SESSION_SIGNING_SECRET ||
  crypto.createHash("sha256").update(String(ADMIN_PANEL_PASSWORD)).digest("hex");
const ADMIN_COOKIE_NAME = "gal_admin_session";

const GITHUB_OWNER = process.env.GITHUB_OWNER || "chrisy1011112";
const GITHUB_REPO = process.env.GITHUB_REPO || "Green-Assets-Licence";
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || "main";
const GITHUB_PRODUCTS_URL =
  process.env.GITHUB_PRODUCTS_URL ||
  `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}/products.json`;

if (!DISCORD_TOKEN || !DISCORD_CLIENT_ID || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Missing required environment variables (DISCORD_TOKEN, DISCORD_CLIENT_ID, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const discordClient = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages],
});

const app = express();
app.use(express.json());

function requireApiSecret(req, res, next) {
  const authHeader = String(req.headers.authorization || "");
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!API_SECRET || token !== API_SECRET) {
    return res.status(401).json({ ok: false, reason: "unauthorized" });
  }
  return next();
}

function parseCookies(req) {
  const header = String(req.headers.cookie || "");
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function createSessionToken() {
  const exp = Date.now() + 1000 * 60 * 60 * 24 * 7;
  const payload = Buffer.from(JSON.stringify({ exp, role: "admin" })).toString("base64url");
  const sig = crypto
    .createHmac("sha256", SESSION_SIGNING_SECRET)
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return false;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return false;
  const expectedSig = crypto
    .createHmac("sha256", SESSION_SIGNING_SECRET)
    .update(payload)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return Boolean(parsed && parsed.role === "admin" && Number(parsed.exp) > Date.now());
  } catch {
    return false;
  }
}

function requireAdminPanel(req, res, next) {
  const cookies = parseCookies(req);
  if (!verifySessionToken(cookies[ADMIN_COOKIE_NAME])) {
    return res.status(401).json({ ok: false, reason: "admin_unauthorized" });
  }
  return next();
}

function isProductAvailable(productInfo) {
  if (!productInfo || typeof productInfo !== "object") return false;
  if (productInfo.available === false) return false;
  const status = String(productInfo.status || "").trim().toLowerCase();
  if (status === "unavailable" || status === "disabled" || status === "coming_soon") {
    return false;
  }
  return true;
}

async function fetchCatalogFromGitHub() {
  const res = await fetch(GITHUB_PRODUCTS_URL, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`GitHub products.json fetch failed (${res.status})`);
  }
  const json = await res.json();
  return json && typeof json === "object" && json.products && typeof json.products === "object"
    ? json.products
    : {};
}

async function fetchAssetAttachment(productInfo, productId) {
  const relPath = String(productInfo?.file_path || "").trim().replace(/^\/+/, "");
  if (!relPath) {
    return {
      attachment: null,
      missingReason: `No asset file is configured for \`${productId}\` in \`products.json\`. Please **open a ticket** so staff can send it to you.`,
    };
  }

  const rawUrl = `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}/${relPath}`;
  const res = await fetch(rawUrl, { cache: "no-store" });
  if (!res.ok) {
    return {
      attachment: null,
      missingReason: `Asset file \`${relPath}\` could not be found (status ${res.status}). Please **open a ticket** to receive your file.`,
    };
  }

  const arrayBuf = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  const parts = relPath.split("/");
  const fileName = parts[parts.length - 1] || `${productId}.rbxm`;
  return {
    attachment: new AttachmentBuilder(buffer, { name: fileName }),
    missingReason: null,
  };
}

async function deliverProductDm(discordUserId, productId, meta = {}) {
  const user = await discordClient.users.fetch(String(discordUserId));
  if (!user) {
    throw new Error(`Discord user ${discordUserId} not found`);
  }

  let productsMap = {};
  let catalogFetchFailed = false;
  try {
    productsMap = await fetchCatalogFromGitHub();
  } catch (err) {
    catalogFetchFailed = true;
    console.warn("Catalog fetch warning during DM:", err.message);
  }

  const productInfo = Object.prototype.hasOwnProperty.call(productsMap, productId)
    ? productsMap[productId]
    : null;
  const productName = productInfo?.name || productId;

  let description = `Your license for **${productName}** (\`${productId}\`) is active.`;
  if (meta.giftedByRobloxId) {
    const gifterLabel = meta.giftedByUsername
      ? `${meta.giftedByUsername} (${meta.giftedByRobloxId})`
      : String(meta.giftedByRobloxId);
    description += `\nGifted by Roblox user **${gifterLabel}**.`;
  }
  if (meta.transferredFromDiscordId) {
    description += `\nTransferred from <@${meta.transferredFromDiscordId}>.`;
  }

  const embed = new EmbedBuilder()
    .setTitle("Green Assets Licence — Delivery")
    .setDescription(description)
    .setColor(0x22c55e)
    .setTimestamp();

  let attachment = null;
  let ticketNotice = null;

  if (!productInfo) {
    ticketNotice = catalogFetchFailed
      ? `Could not load the product catalog right now. Please **open a ticket** with your license details so staff can deliver \`${productId}\`.`
      : `Product \`${productId}\` was not found in the catalog. Please **open a ticket** so an administrator can assist you.`;
  } else {
    try {
      const result = await fetchAssetAttachment(productInfo, productId);
      attachment = result.attachment;
      ticketNotice = result.missingReason;
    } catch (err) {
      console.warn("Asset attachment error:", err.message);
      ticketNotice = `An error occurred while fetching the file for \`${productId}\`. Please **open a ticket** so staff can send it to you.`;
    }
  }

  if (ticketNotice) {
    embed.addFields({
      name: "Action Required — Open a Ticket",
      value: ticketNotice,
    });
  }

  await user.send({
    embeds: [embed],
    files: attachment ? [attachment] : [],
  });
}

function isBotAdmin(interaction) {
  return Boolean(
    interaction.memberPermissions &&
      interaction.memberPermissions.has(PermissionFlagsBits.Administrator)
  );
}

// --- HTTP API Routes ---

app.get("/health", (_req, res) => {
  res.json({ ok: true, botReady: discordClient.isReady() });
});

app.get("/link-status", requireApiSecret, async (req, res) => {
  try {
    const robloxUserId = Number(req.query.roblox_user_id);
    if (!robloxUserId) {
      return res.status(400).json({ ok: false, reason: "missing_roblox_user_id" });
    }

    const { data, error } = await supabase
      .from("linked_accounts")
      .select("discord_user_id, roblox_user_id, roblox_username")
      .eq("roblox_user_id", robloxUserId)
      .maybeSingle();

    if (error) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: error.message });
    }

    return res.json({
      ok: true,
      linked: Boolean(data?.discord_user_id),
      discord_user_id: data?.discord_user_id || null,
    });
  } catch (err) {
    console.error("GET /link-status error:", err);
    return res.status(500).json({ ok: false, reason: "server_error" });
  }
});

app.get("/owned", requireApiSecret, async (req, res) => {
  try {
    const robloxUserId = Number(req.query.roblox_user_id);
    if (!robloxUserId) {
      return res.status(400).json({ ok: false, reason: "missing_roblox_user_id" });
    }

    const { data, error } = await supabase
      .from("licenses")
      .select("product_id")
      .eq("roblox_user_id", robloxUserId);

    if (error) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: error.message });
    }

    const productIds = Array.from(
      new Set((data || []).map((row) => String(row.product_id || "")).filter(Boolean))
    );

    return res.json({ ok: true, product_ids: productIds });
  } catch (err) {
    console.error("GET /owned error:", err);
    return res.status(500).json({ ok: false, reason: "server_error" });
  }
});

app.post("/purchase", requireApiSecret, async (req, res) => {
  try {
    const {
      roblox_user_id,
      roblox_username,
      recipient_roblox_user_id,
      recipient_roblox_username,
      product_id,
      receipt_id,
    } = req.body || {};

    const buyerId = Number(roblox_user_id);
    const targetId = Number(recipient_roblox_user_id || roblox_user_id);
    const targetUsername =
      recipient_roblox_username ||
      (targetId === buyerId ? roblox_username : String(targetId));

    if (!targetId || !product_id || !receipt_id) {
      return res.status(400).json({ ok: false, reason: "missing_fields" });
    }

    const { data: existingReceipt, error: receiptErr } = await supabase
      .from("licenses")
      .select("id")
      .eq("receipt_id", String(receipt_id))
      .maybeSingle();

    if (receiptErr) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: receiptErr.message });
    }
    if (existingReceipt) {
      return res.json({ ok: true, duplicate: true });
    }

    try {
      const catalogMap = await fetchCatalogFromGitHub();
      const prodSpec = Object.prototype.hasOwnProperty.call(catalogMap, String(product_id))
        ? catalogMap[String(product_id)]
        : null;
      if (prodSpec && !isProductAvailable(prodSpec)) {
        return res.status(403).json({
          ok: false,
          reason: "product_unavailable",
          detail: "This product is currently unavailable to purchase.",
        });
      }
    } catch (catErr) {
      console.warn("Catalog availability check warning:", catErr.message);
    }

    const { data: linkRow, error: linkErr } = await supabase
      .from("linked_accounts")
      .select("discord_user_id, roblox_username")
      .eq("roblox_user_id", targetId)
      .maybeSingle();

    if (linkErr) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: linkErr.message });
    }
    if (!linkRow?.discord_user_id) {
      return res.status(404).json({
        ok: false,
        reason: "recipient_not_linked",
        detail: "Recipient must run /link in Discord first.",
      });
    }

    const { error: insertErr } = await supabase.from("licenses").insert({
      roblox_user_id: targetId,
      roblox_username: targetUsername || linkRow.roblox_username || String(targetId),
      discord_user_id: linkRow.discord_user_id,
      product_id: String(product_id),
      receipt_id: String(receipt_id),
    });

    if (insertErr) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: insertErr.message });
    }

    try {
      await deliverProductDm(linkRow.discord_user_id, String(product_id), {
        giftedByRobloxId: targetId !== buyerId && buyerId ? buyerId : null,
        giftedByUsername: targetId !== buyerId && buyerId ? roblox_username : null,
      });
    } catch (dmErr) {
      console.error("Purchase DM delivery error:", dmErr);
    }

    return res.json({
      ok: true,
      gifted: targetId !== buyerId && Boolean(buyerId),
      recipient_roblox_user_id: targetId,
    });
  } catch (err) {
    console.error("POST /purchase error:", err);
    return res.status(500).json({ ok: false, reason: "server_error" });
  }
});

// --- Browser Admin Panel Routes ---

app.post("/admin/login", (req, res) => {
  const password = String(req.body?.password || "");
  if (!ADMIN_PANEL_PASSWORD || password !== ADMIN_PANEL_PASSWORD) {
    return res.status(401).json({ ok: false, reason: "invalid_password" });
  }
  const token = createSessionToken();
  res.cookie(ADMIN_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: true,
    maxAge: 1000 * 60 * 60 * 24 * 7,
    path: "/",
  });
  return res.json({ ok: true });
});

app.post("/admin/logout", (_req, res) => {
  res.clearCookie(ADMIN_COOKIE_NAME, { path: "/" });
  return res.json({ ok: true });
});

app.get("/admin/api/overview", requireAdminPanel, async (_req, res) => {
  try {
    const [licensesRes, linksRes] = await Promise.all([
      supabase
        .from("licenses")
        .select("id, roblox_user_id, roblox_username, discord_user_id, product_id, receipt_id, created_at")
        .order("id", { ascending: false })
        .limit(200),
      supabase
        .from("linked_accounts")
        .select("discord_user_id, roblox_user_id, roblox_username")
        .limit(200),
    ]);

    if (licensesRes.error) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: licensesRes.error.message });
    }
    if (linksRes.error) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: linksRes.error.message });
    }

    let products = {};
    try {
      products = await fetchCatalogFromGitHub();
    } catch (err) {
      console.warn("Admin catalog fetch warning:", err.message);
    }

    return res.json({
      ok: true,
      licenses: licensesRes.data || [],
      linked_accounts: linksRes.data || [],
      products,
    });
  } catch (err) {
    console.error("GET /admin/api/overview error:", err);
    return res.status(500).json({ ok: false, reason: "server_error" });
  }
});

app.post("/admin/api/licenses/revoke", requireAdminPanel, async (req, res) => {
  try {
    const { id, roblox_user_id, product_id } = req.body || {};
    let query = supabase.from("licenses").delete();

    if (id !== undefined && id !== null && String(id).trim() !== "") {
      query = query.eq("id", id);
    } else if (roblox_user_id && product_id) {
      query = query
        .eq("roblox_user_id", Number(roblox_user_id))
        .eq("product_id", String(product_id).trim());
    } else {
      return res.status(400).json({ ok: false, reason: "missing_revoke_target" });
    }

    const { data, error } = await query.select("id, roblox_user_id, product_id");
    if (error) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: error.message });
    }
    if (!data || data.length === 0) {
      return res.status(404).json({ ok: false, reason: "license_not_found" });
    }

    return res.json({ ok: true, revoked_count: data.length, revoked: data });
  } catch (err) {
    console.error("POST /admin/api/licenses/revoke error:", err);
    return res.status(500).json({ ok: false, reason: "server_error" });
  }
});

app.post("/admin/api/licenses/grant", requireAdminPanel, async (req, res) => {
  try {
    const robloxUserId = Number(req.body?.roblox_user_id);
    const productId = String(req.body?.product_id || "").trim();
    const sendDm = req.body?.send_dm !== false;

    if (!robloxUserId || !productId) {
      return res.status(400).json({ ok: false, reason: "missing_fields" });
    }

    const { data: linkRow, error: linkErr } = await supabase
      .from("linked_accounts")
      .select("discord_user_id, roblox_username")
      .eq("roblox_user_id", robloxUserId)
      .maybeSingle();

    if (linkErr) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: linkErr.message });
    }
    if (!linkRow?.discord_user_id) {
      return res.status(404).json({ ok: false, reason: "user_not_linked", detail: "User has not run /link." });
    }

    const receiptId = `admin_grant_${robloxUserId}_${productId}_${Date.now()}`;
    const { error: insertErr } = await supabase.from("licenses").insert({
      roblox_user_id: robloxUserId,
      roblox_username: linkRow.roblox_username || String(robloxUserId),
      discord_user_id: linkRow.discord_user_id,
      product_id: productId,
      receipt_id: receiptId,
    });

    if (insertErr) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: insertErr.message });
    }

    let dmSent = false;
    if (sendDm) {
      try {
        await deliverProductDm(linkRow.discord_user_id, productId, {});
        dmSent = true;
      } catch (dmErr) {
        console.warn("Admin grant DM error:", dmErr.message);
      }
    }

    return res.json({ ok: true, receipt_id: receiptId, dm_sent: dmSent });
  } catch (err) {
    console.error("POST /admin/api/licenses/grant error:", err);
    return res.status(500).json({ ok: false, reason: "server_error" });
  }
});

app.post("/admin/api/licenses/transfer", requireAdminPanel, async (req, res) => {
  try {
    const productId = String(req.body?.product_id || "").trim();
    const fromRobloxId = Number(req.body?.from_roblox_user_id);
    const toRobloxId = Number(req.body?.to_roblox_user_id);

    if (!productId || !fromRobloxId || !toRobloxId || fromRobloxId === toRobloxId) {
      return res.status(400).json({ ok: false, reason: "invalid_transfer_input" });
    }

    const { data: toLink, error: toLinkErr } = await supabase
      .from("linked_accounts")
      .select("discord_user_id, roblox_user_id, roblox_username")
      .eq("roblox_user_id", toRobloxId)
      .maybeSingle();

    if (toLinkErr) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: toLinkErr.message });
    }
    if (!toLink?.discord_user_id) {
      return res.status(404).json({ ok: false, reason: "target_not_linked" });
    }

    const { data: sourceLic, error: srcErr } = await supabase
      .from("licenses")
      .select("id")
      .eq("roblox_user_id", fromRobloxId)
      .eq("product_id", productId)
      .limit(1)
      .maybeSingle();

    if (srcErr) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: srcErr.message });
    }
    if (!sourceLic) {
      return res.status(404).json({ ok: false, reason: "source_license_not_found" });
    }

    const { error: updErr } = await supabase
      .from("licenses")
      .update({
        roblox_user_id: toRobloxId,
        roblox_username: toLink.roblox_username || String(toRobloxId),
        discord_user_id: toLink.discord_user_id,
      })
      .eq("id", sourceLic.id);

    if (updErr) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: updErr.message });
    }

    let dmSent = false;
    try {
      await deliverProductDm(toLink.discord_user_id, productId, {});
      dmSent = true;
    } catch (dmErr) {
      console.warn("Admin transfer DM error:", dmErr.message);
    }

    return res.json({ ok: true, dm_sent: dmSent });
  } catch (err) {
    console.error("POST /admin/api/licenses/transfer error:", err);
    return res.status(500).json({ ok: false, reason: "server_error" });
  }
});

app.post("/admin/api/links/unlink", requireAdminPanel, async (req, res) => {
  try {
    const discordId = String(req.body?.discord_user_id || "").trim();
    const robloxId = Number(req.body?.roblox_user_id || 0);

    let query = supabase.from("linked_accounts").delete();
    if (discordId) {
      query = query.eq("discord_user_id", discordId);
    } else if (robloxId) {
      query = query.eq("roblox_user_id", robloxId);
    } else {
      return res.status(400).json({ ok: false, reason: "missing_user_id" });
    }

    const { error } = await query;
    if (error) {
      return res.status(500).json({ ok: false, reason: "db_error", detail: error.message });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("POST /admin/api/links/unlink error:", err);
    return res.status(500).json({ ok: false, reason: "server_error" });
  }
});

app.post("/admin/api/dm/send", requireAdminPanel, async (req, res) => {
  try {
    const discordUserId = String(req.body?.discord_user_id || "").trim();
    const message = String(req.body?.message || "").trim();
    const productId = String(req.body?.product_id || "").trim();

    if (!discordUserId) {
      return res.status(400).json({ ok: false, reason: "missing_discord_user_id" });
    }

    if (productId) {
      await deliverProductDm(discordUserId, productId, {});
    }

    if (message) {
      const user = await discordClient.users.fetch(discordUserId);
      await user.send(message);
    } else if (!productId) {
      return res.status(400).json({ ok: false, reason: "missing_message_or_product" });
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error("POST /admin/api/dm/send error:", err);
    return res.status(500).json({ ok: false, reason: "dm_failed", detail: err.message });
  }
});

app.get("/admin", (_req, res) => {
  res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Green Assets Licence — Admin Dashboard</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; background: #0f1318; color: #e2e8f0; }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 24px; }
    .top { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 20px; flex-wrap: wrap; }
    h1 { margin: 0; font-size: 22px; color: #4ade80; }
    .card { background: #181e26; border: 1px solid #2b3544; border-radius: 12px; padding: 18px; margin-bottom: 18px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    input, select, button { padding: 10px 12px; border-radius: 8px; border: 1px solid #334155; background: #0f1318; color: #f8fafc; font-size: 14px; }
    button { background: #22c55e; color: #09120c; font-weight: 700; border: none; cursor: pointer; }
    button.secondary { background: #334155; color: #f1f5f9; }
    button.danger { background: #ef4444; color: #fff; padding: 6px 10px; font-size: 12px; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #26303d; }
    th { color: #94a3b8; font-weight: 600; }
    .msg { margin-top: 10px; font-size: 13px; color: #4ade80; }
    .err { color: #f87171; }
    .hidden { display: none; }
    .row-flex { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <h1>Green Assets Licence — Admin Panel</h1>
      <div class="row-flex">
        <button id="refreshBtn" class="secondary hidden" onclick="loadAll()">Refresh</button>
        <button id="logoutBtn" class="secondary hidden" onclick="logout()">Log Out</button>
      </div>
    </div>

    <div id="loginBox" class="card" style="max-width: 420px; margin: 48px auto;">
      <h2 style="margin-top:0; font-size:18px;">Admin Sign In</h2>
      <div class="row-flex">
        <input id="passInput" type="password" placeholder="Admin password or API secret" style="flex:1;" />
        <button onclick="login()">Unlock</button>
      </div>
      <div id="loginStatus" class="msg err"></div>
    </div>

    <div id="panelBox" class="hidden">
      <div class="card">
        <h2 style="margin-top:0; font-size:16px;">Grant License</h2>
        <div class="grid">
          <input id="grantRobloxId" type="number" placeholder="Roblox User ID" />
          <select id="grantProductId"></select>
          <button onclick="grantLicense()">Grant & DM</button>
        </div>
        <div id="grantMsg" class="msg"></div>
      </div>

      <div class="card">
        <h2 style="margin-top:0; font-size:16px;">Transfer License (by Roblox ID)</h2>
        <div class="grid">
          <input id="trFromId" type="number" placeholder="From Roblox User ID" />
          <input id="trToId" type="number" placeholder="To Roblox User ID" />
          <input id="trProductId" type="text" placeholder="Product ID (e.g. marshalling-wands)" />
          <button onclick="transferLicense()">Transfer & DM</button>
        </div>
        <div id="transferMsg" class="msg"></div>
      </div>

      <div class="card">
        <h2 style="margin-top:0; font-size:16px;">Send Discord DM</h2>
        <div class="grid">
          <input id="dmDiscordId" type="text" placeholder="Discord User ID" />
          <input id="dmProductId" type="text" placeholder="Optional Product ID (attaches file)" />
          <input id="dmText" type="text" placeholder="Optional custom message" />
          <button onclick="sendDm()">Send DM</button>
        </div>
        <div id="dmMsg" class="msg"></div>
      </div>

      <div class="card">
        <h2 style="margin-top:0; font-size:16px;">Licenses (<span id="licCount">0</span>)</h2>
        <input id="licFilter" type="text" placeholder="Filter by Roblox ID, Discord ID, product, or receipt..." oninput="renderLicenses()" style="width:100%; max-width:420px;" />
        <table>
          <thead>
            <tr>
              <th>ID</th>
              <th>Product</th>
              <th>Roblox</th>
              <th>Discord</th>
              <th>Receipt</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="licBody"></tbody>
        </table>
      </div>

      <div class="card">
        <h2 style="margin-top:0; font-size:16px;">Linked Accounts (<span id="linkCount">0</span>)</h2>
        <table>
          <thead>
            <tr>
              <th>Discord ID</th>
              <th>Roblox ID</th>
              <th>Roblox Username</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="linkBody"></tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    let allLicenses = [];
    let allLinks = [];

    async function login() {
      const password = document.getElementById("passInput").value;
      const res = await fetch("/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password })
      });
      if (!res.ok) {
        document.getElementById("loginStatus").textContent = "Invalid password.";
        return;
      }
      document.getElementById("loginStatus").textContent = "";
      document.getElementById("loginBox").classList.add("hidden");
      document.getElementById("panelBox").classList.remove("hidden");
      document.getElementById("refreshBtn").classList.remove("hidden");
      document.getElementById("logoutBtn").classList.remove("hidden");
      await loadAll();
    }

    async function logout() {
      await fetch("/admin/logout", { method: "POST" });
      location.reload();
    }

    async function loadAll() {
      const res = await fetch("/admin/api/overview");
      if (res.status === 401) {
        document.getElementById("loginBox").classList.remove("hidden");
        document.getElementById("panelBox").classList.add("hidden");
        return;
      }
      const data = await res.json();
      if (!data.ok) return;

      allLicenses = data.licenses || [];
      allLinks = data.linked_accounts || [];

      const sel = document.getElementById("grantProductId");
      sel.innerHTML = "";
      const prodIds = Object.keys(data.products || {});
      if (prodIds.length === 0) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "No products loaded";
        sel.appendChild(opt);
      } else {
        for (const pid of prodIds) {
          const opt = document.createElement("option");
          opt.value = pid;
          opt.textContent = pid + (data.products[pid]?.name ? " — " + data.products[pid].name : "");
          sel.appendChild(opt);
        }
      }

      renderLicenses();
      renderLinks();
    }

    function renderLicenses() {
      const q = document.getElementById("licFilter").value.toLowerCase().trim();
      const filtered = allLicenses.filter((r) => {
        if (!q) return true;
        return [r.id, r.product_id, r.roblox_user_id, r.roblox_username, r.discord_user_id, r.receipt_id]
          .some((v) => String(v || "").toLowerCase().includes(q));
      });
      document.getElementById("licCount").textContent = filtered.length;
      const body = document.getElementById("licBody");
      body.innerHTML = "";
      for (const r of filtered) {
        const tr = document.createElement("tr");
        tr.innerHTML = \`
          <td>\${r.id}</td>
          <td><code>\${r.product_id}</code></td>
          <td>\${r.roblox_username || r.roblox_user_id} (\${r.roblox_user_id})</td>
          <td><code>\${r.discord_user_id}</code></td>
          <td><code>\${r.receipt_id}</code></td>
          <td><button class="danger" onclick="revokeById(\${r.id})">Revoke</button></td>
        \`;
        body.appendChild(tr);
      }
    }

    function renderLinks() {
      document.getElementById("linkCount").textContent = allLinks.length;
      const body = document.getElementById("linkBody");
      body.innerHTML = "";
      for (const l of allLinks) {
        const tr = document.createElement("tr");
        tr.innerHTML = \`
          <td><code>\${l.discord_user_id}</code></td>
          <td>\${l.roblox_user_id}</td>
          <td>\${l.roblox_username || ""}</td>
          <td><button class="danger" onclick="unlinkUser('\${l.discord_user_id}')">Unlink</button></td>
        \`;
        body.appendChild(tr);
      }
    }

    async function revokeById(id) {
      const res = await fetch("/admin/api/licenses/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id })
      });
      const out = await res.json();
      if (out.ok) await loadAll();
    }

    async function grantLicense() {
      const roblox_user_id = Number(document.getElementById("grantRobloxId").value);
      const product_id = document.getElementById("grantProductId").value;
      const res = await fetch("/admin/api/licenses/grant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roblox_user_id, product_id, send_dm: true })
      });
      const out = await res.json();
      const el = document.getElementById("grantMsg");
      el.textContent = out.ok ? "Granted license." : (out.detail || out.reason || "Error");
      if (out.ok) await loadAll();
    }

    async function transferLicense() {
      const from_roblox_user_id = Number(document.getElementById("trFromId").value);
      const to_roblox_user_id = Number(document.getElementById("trToId").value);
      const product_id = document.getElementById("trProductId").value.trim();
      const res = await fetch("/admin/api/licenses/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from_roblox_user_id, to_roblox_user_id, product_id })
      });
      const out = await res.json();
      const el = document.getElementById("transferMsg");
      el.textContent = out.ok ? "Transferred license." : (out.detail || out.reason || "Error");
      if (out.ok) await loadAll();
    }

    async function unlinkUser(discord_user_id) {
      const res = await fetch("/admin/api/links/unlink", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ discord_user_id })
      });
      const out = await res.json();
      if (out.ok) await loadAll();
    }

    async function sendDm() {
      const discord_user_id = document.getElementById("dmDiscordId").value.trim();
      const product_id = document.getElementById("dmProductId").value.trim();
      const message = document.getElementById("dmText").value.trim();
      const res = await fetch("/admin/api/dm/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ discord_user_id, product_id, message })
      });
      const out = await res.json();
      const el = document.getElementById("dmMsg");
      el.textContent = out.ok ? "DM sent." : (out.detail || out.reason || "Failed to send DM.");
    }

    loadAll();
  </script>
</body>
</html>`);
});

// --- Discord Slash Commands ---

const commands = [
  new SlashCommandBuilder()
    .setName("link")
    .setDescription("Link your Discord account to your Roblox User ID.")
    .addIntegerOption((opt) =>
      opt
        .setName("roblox_user_id")
        .setDescription("Your numeric Roblox User ID")
        .setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName("roblox_username")
        .setDescription("Optional Roblox username")
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName("licenses")
    .setDescription("View your licensed Green Assets Licence products.")
    .addUserOption((opt) =>
      opt
        .setName("user")
        .setDescription("Optional Discord user to inspect")
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName("transfer")
    .setDescription("Admin only: Transfer a product license from one user to another.")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt
        .setName("product_id")
        .setDescription("Product ID from products.json (e.g. marshalling-wands)")
        .setRequired(true)
    )
    .addUserOption((opt) =>
      opt
        .setName("from_user")
        .setDescription("Current license owner in Discord")
        .setRequired(true)
    )
    .addUserOption((opt) =>
      opt
        .setName("to_user")
        .setDescription("New license owner in Discord")
        .setRequired(true)
    ),
];

async function registerSlashCommands() {
  const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(DISCORD_CLIENT_ID), {
    body: commands.map((cmd) => cmd.toJSON()),
  });
  console.log("Slash commands registered.");
}

discordClient.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) {
    return;
  }

  if (interaction.commandName === "link") {
    const robloxUserId = interaction.options.getInteger("roblox_user_id", true);
    const robloxUsername = interaction.options.getString("roblox_username") || String(robloxUserId);

    const { error } = await supabase.from("linked_accounts").upsert(
      {
        discord_user_id: interaction.user.id,
        roblox_user_id: robloxUserId,
        roblox_username: robloxUsername,
      },
      { onConflict: "discord_user_id" }
    );

    if (error) {
      return interaction.reply({
        content: `Failed to link account: ${error.message}`,
        ephemeral: true,
      });
    }

    return interaction.reply({
      content: `Linked <@${interaction.user.id}> to Roblox User ID \`${robloxUserId}\` (\`${robloxUsername}\`).`,
      ephemeral: true,
    });
  }

  if (interaction.commandName === "licenses") {
    const targetUser = interaction.options.getUser("user") || interaction.user;
    const { data, error } = await supabase
      .from("licenses")
      .select("product_id, roblox_user_id, created_at")
      .eq("discord_user_id", targetUser.id);

    if (error) {
      return interaction.reply({
        content: `Failed to fetch licenses: ${error.message}`,
        ephemeral: true,
      });
    }

    const list = (data || []).map((row) => `• \`${row.product_id}\``);
    return interaction.reply({
      content:
        list.length > 0
          ? `Licenses for <@${targetUser.id}>:\n${list.join("\n")}`
          : `<@${targetUser.id}> has no licenses yet.`,
      ephemeral: true,
    });
  }

  if (interaction.commandName === "transfer") {
    if (!isBotAdmin(interaction)) {
      return interaction.reply({
        content: "Only administrators can run `/transfer`.",
        ephemeral: true,
      });
    }

    await interaction.deferReply({ ephemeral: true });

    const productId = interaction.options.getString("product_id", true).trim();
    const fromDiscordUser = interaction.options.getUser("from_user", true);
    const toDiscordUser = interaction.options.getUser("to_user", true);

    if (fromDiscordUser.id === toDiscordUser.id) {
      return interaction.editReply({
        content: "`from_user` and `to_user` must be different users.",
      });
    }

    try {
      const { data: linkedRows, error: linkErr } = await supabase
        .from("linked_accounts")
        .select("discord_user_id, roblox_user_id, roblox_username")
        .in("discord_user_id", [fromDiscordUser.id, toDiscordUser.id]);

      if (linkErr) {
        return interaction.editReply({
          content: `Database error checking linked accounts: ${linkErr.message}`,
        });
      }

      const fromLink = linkedRows?.find((r) => r.discord_user_id === fromDiscordUser.id);
      const toLink = linkedRows?.find((r) => r.discord_user_id === toDiscordUser.id);

      if (!fromLink?.roblox_user_id) {
        return interaction.editReply({
          content: `<@${fromDiscordUser.id}> does not have a linked Roblox account (\`/link\`).`,
        });
      }

      if (!toLink?.roblox_user_id) {
        return interaction.editReply({
          content: `<@${toDiscordUser.id}> does not have a linked Roblox account (\`/link\`).`,
        });
      }

      const { data: sourceLicense, error: findErr } = await supabase
        .from("licenses")
        .select("id, product_id, roblox_user_id, discord_user_id, receipt_id")
        .eq("product_id", productId)
        .eq("discord_user_id", fromDiscordUser.id)
        .limit(1)
        .maybeSingle();

      if (findErr) {
        return interaction.editReply({
          content: `Database error looking up license: ${findErr.message}`,
        });
      }

      if (!sourceLicense) {
        return interaction.editReply({
          content: `<@${fromDiscordUser.id}> does not hold a license for \`${productId}\`.`,
        });
      }

      const { data: existingTargetLicense, error: dupErr } = await supabase
        .from("licenses")
        .select("id")
        .eq("product_id", productId)
        .eq("discord_user_id", toDiscordUser.id)
        .limit(1)
        .maybeSingle();

      if (dupErr) {
        return interaction.editReply({
          content: `Database error checking recipient licenses: ${dupErr.message}`,
        });
      }

      if (existingTargetLicense) {
        return interaction.editReply({
          content: `<@${toDiscordUser.id}> already owns a license for \`${productId}\`.`,
        });
      }

      const recipientDiscordId = String(toLink.discord_user_id || toDiscordUser.id);

      const { error: updateErr } = await supabase
        .from("licenses")
        .update({
          discord_user_id: recipientDiscordId,
          roblox_user_id: toLink.roblox_user_id,
          roblox_username: toLink.roblox_username || String(toLink.roblox_user_id),
        })
        .eq("id", sourceLicense.id);

      if (updateErr) {
        return interaction.editReply({
          content: `Failed to transfer license: ${updateErr.message}`,
        });
      }

      let dmStatus = `Sent DM to <@${recipientDiscordId}>`;
      try {
        await deliverProductDm(recipientDiscordId, productId, {
          transferredFromDiscordId: fromDiscordUser.id,
          transferredByDiscordId: interaction.user.id,
        });
      } catch (dmErr) {
        console.error("Transfer DM failed:", dmErr);
        dmStatus = `License transferred, but DM to <@${recipientDiscordId}> failed (check DMs / privacy settings and Render logs)`;
      }

      const embed = new EmbedBuilder()
        .setTitle("License Transferred")
        .setColor(0x22c55e)
        .addFields(
          { name: "Product", value: `\`${productId}\``, inline: true },
          { name: "From", value: `<@${fromDiscordUser.id}> (${fromLink.roblox_user_id})`, inline: true },
          { name: "To", value: `<@${recipientDiscordId}> (${toLink.roblox_user_id})`, inline: true },
          { name: "Delivery", value: dmStatus, inline: false }
        )
        .setTimestamp();

      return interaction.editReply({ embeds: [embed] });
    } catch (err) {
      console.error("/transfer error:", err);
      return interaction.editReply({
        content: "An unexpected error occurred while transferring the license.",
      });
    }
  }
});

discordClient.once("ready", async () => {
  console.log(`Logged in as ${discordClient.user.tag}`);
  try {
    await registerSlashCommands();
  } catch (err) {
    console.error("Failed to register slash commands:", err);
  }
});

app.listen(PORT, () => {
  console.log(`Green-Assets-Licence API running on port ${PORT}`);
});

discordClient.login(DISCORD_TOKEN);
