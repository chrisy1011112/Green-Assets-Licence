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
} = require("discord.js");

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

let client = null;
let supabase = null;
let discordReady = false;
const pendingErrorAlerts = [];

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

  if (!OWNER_DISCORD_ID) {
    return;
  }

  const embed = new EmbedBuilder()
    .setTitle("System Failure Alert")
    .setDescription(`**Context:** \`${contextLabel}\`\n**Reason:** ${reasonText.slice(0, 1800)}`)
    .setColor(0xef4444)
    .setTimestamp()
    .setFooter({ text: "Green Assets Licence System" });

  if (!client || !discordReady) {
    if (pendingErrorAlerts.length < 25) {
      pendingErrorAlerts.push(embed);
    }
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
  if (!OWNER_DISCORD_ID || !client || !discordReady || pendingErrorAlerts.length === 0) {
    return;
  }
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

process.on("unhandledRejection", (reason) => {
  sendOwnerErrorDm("unhandledRejection", reason);
});

process.on("uncaughtException", (err) => {
  sendOwnerErrorDm("uncaughtException", err);
});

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

client.on("error", (err) => {
  sendOwnerErrorDm("discordClientError", err);
});

// --- Cookie & Session Helpers ---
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
    if (parsed.exp && Date.now() > parsed.exp) {
      return null;
    }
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
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
  );
}

function getPortalSession(req) {
  const cookies = parseCookies(req);
  return verifyToken(cookies[SESSION_COOKIE_NAME]);
}

function requirePortalSession(req, res, next) {
  const session = getPortalSession(req);
  if (!session || !session.discord_user_id) {
    return res.status(401).json({ ok: false, detail: "Not logged in with Discord." });
  }
  req.portalSession = session;
  next();
}

// --- Lookup & Admin Helpers ---
async function resolveRobloxForDiscord(discordUserId) {
  const cleanId = String(discordUserId || "").trim();
  if (!cleanId) return null;

  const { data: linkRow } = await supabase
    .from("linked_accounts")
    .select("roblox_user_id, roblox_username")
    .eq("discord_user_id", cleanId)
    .maybeSingle();

  if (linkRow?.roblox_user_id) {
    return {
      roblox_user_id: Number(linkRow.roblox_user_id),
      roblox_username: linkRow.roblox_username || String(linkRow.roblox_user_id),
    };
  }

  const { data: lookupRow } = await supabase
    .from("discord_user_lookup")
    .select("roblox_user_id, roblox_username")
    .eq("discord_user_id", cleanId)
    .not("roblox_user_id", "is", null)
    .maybeSingle();

  if (lookupRow?.roblox_user_id) {
    return {
      roblox_user_id: Number(lookupRow.roblox_user_id),
      roblox_username: lookupRow.roblox_username || String(lookupRow.roblox_user_id),
    };
  }

  return null;
}

async function resolveDiscordUserIdForRoblox(robloxUserId) {
  const numId = Number(robloxUserId);
  if (!numId) return null;

  const { data: lookupRow, error: lookupErr } = await supabase
    .from("discord_user_lookup")
    .select("discord_user_id")
    .eq("roblox_user_id", numId)
    .not("discord_user_id", "is", null)
    .maybeSingle();

  if (!lookupErr && lookupRow?.discord_user_id) {
    return String(lookupRow.discord_user_id);
  }

  const { data: linkRow, error: linkErr } = await supabase
    .from("linked_accounts")
    .select("discord_user_id")
    .eq("roblox_user_id", numId)
    .maybeSingle();

  if (linkErr) {
    return null;
  }

  return linkRow?.discord_user_id ? String(linkRow.discord_user_id) : null;
}

async function getAdminGuildsForDiscordId(discordUserId) {
  const cleanId = String(discordUserId || "").trim();
  if (!cleanId || !discordReady || !client?.isReady()) {
    return [];
  }

  const adminGuilds = [];
  for (const guild of client.guilds.cache.values()) {
    try {
      const member = await guild.members.fetch(cleanId);
      if (member && member.permissions.has(PermissionFlagsBits.Administrator)) {
        adminGuilds.push({
          id: guild.id,
          name: guild.name,
        });
      }
    } catch (_err) {
      // Not in this guild
    }
  }
  return adminGuilds;
}

async function getAdminGuildsForRobloxId(robloxUserId) {
  const discordUserId = await resolveDiscordUserIdForRoblox(robloxUserId);
  if (!discordUserId) return [];
  return getAdminGuildsForDiscordId(discordUserId);
}

async function getMergedCatalogMap() {
  const combined = {};

  try {
    const resp = await fetch(PRODUCTS_URL);
    if (resp.ok) {
      const json = await resp.json();
      if (json?.products && typeof json.products === "object") {
        Object.assign(combined, json.products);
      }
    }
  } catch (err) {
    await sendOwnerErrorDm("getMergedCatalogMap:github", err);
  }

  const { data: dbRows, error } = await supabase
    .from("products")
    .select("product_id, name, price_robux, storage_path, description, guild_id");

  if (!error && Array.isArray(dbRows)) {
    for (const row of dbRows) {
      combined[row.product_id] = {
        ...(combined[row.product_id] || {}),
        name: row.name,
        price_robux: row.price_robux,
        storage_path: row.storage_path,
        description: row.description || "",
        guild_id: row.guild_id || null,
      };
    }
  } else if (error) {
    console.warn("[Catalog] Supabase products query warning:", error.message);
  }

  return combined;
}

async function fetchProductMetadata(productId, productInfo) {
  let dbEntry = null;
  try {
    const { data, error } = await supabase
      .from("products")
      .select("product_id, name, price_robux, storage_path, description, guild_id")
      .eq("product_id", String(productId))
      .maybeSingle();

    if (!error && data) {
      dbEntry = data;
    }
  } catch (_err) {
    // Fallback to GitHub catalog
  }

  let catalogEntry = null;
  if (!dbEntry) {
    try {
      const resp = await fetch(PRODUCTS_URL);
      if (resp.ok) {
        const json = await resp.json();
        catalogEntry = json?.products?.[productId] || null;
      }
    } catch (_err) {
      // Ignore
    }
  }

  const merged = {
    ...(catalogEntry || {}),
    ...(dbEntry || {}),
    ...(productInfo || {}),
  };

  const rawStorage =
    merged.storage_path || merged.download_url || merged.file_url || merged.asset_url || "";
  const storagePath = typeof rawStorage === "string" ? rawStorage.trim() : "";

  return {
    name: merged.name || productId,
    price_robux: typeof merged.price_robux === "number" ? merged.price_robux : undefined,
    file_path: storagePath || merged.file_path || "",
    storage_path: storagePath,
    description: merged.description || "",
    guild_id: merged.guild_id || null,
  };
}

async function resolveStorageDownloadUrl(storagePath) {
  const cleanPath = String(storagePath || "").trim();
  if (!cleanPath) return null;

  if (/^https?:\/\//i.test(cleanPath)) {
    return cleanPath;
  }

  const { data: signed, error } = await supabase.storage
    .from(STORAGE_BUCKET)
    .createSignedUrl(cleanPath, 60, { download: true });

  if (error || !signed?.signedUrl) {
    await sendOwnerErrorDm("createSignedUrl", error?.message || `Failed to sign ${cleanPath}`);
    return null;
  }

  return signed.signedUrl;
}

async function createOneTimeDownloadLink(recipientRobloxId, productId, resolvedMeta) {
  const storagePath = resolvedMeta?.storage_path || "";
  if (!storagePath) {
    return null;
  }

  const token = crypto.randomBytes(24).toString("hex");
  const expiresAt = new Date(Date.now() + DOWNLOAD_TTL_HOURS * 60 * 60 * 1000).toISOString();

  const { error } = await supabase.from("one_time_downloads").insert({
    token,
    roblox_user_id: Number(recipientRobloxId),
    product_id: String(productId),
    download_url: storagePath,
    expires_at: expiresAt,
  });

  if (error) {
    await sendOwnerErrorDm("createOneTimeDownloadLink", error.message);
    return null;
  }

  return `${BASE_URL}/download/${token}`;
}

function createLicenseEmbed({
  title,
  description,
  color = 0x22c55e,
  productId,
  productName,
  buyerRobloxId,
  recipientRobloxId,
  recipientUsername,
  filePath,
  priceRobux,
  oneTimeDownloadUrl,
  footerText = "Green Assets Licence System",
}) {
  const embed = new EmbedBuilder()
    .setTitle(title || "License Delivery")
    .setDescription(description || "Your asset license has been processed.")
    .setColor(color)
    .setTimestamp();

  const fields = [];

  if (productName || productId) {
    fields.push({
      name: "Product",
      value: productName ? `**${productName}** (\`${productId || "N/A"}\`)` : `\`${productId}\``,
      inline: true,
    });
  }

  if (typeof priceRobux === "number") {
    fields.push({
      name: "Price",
      value: priceRobux <= 0 ? "Free" : `${priceRobux} R$`,
      inline: true,
    });
  }

  if (recipientRobloxId || recipientUsername) {
    const label = recipientUsername
      ? `${recipientUsername}${recipientRobloxId ? ` (\`${recipientRobloxId}\`)` : ""}`
      : `\`${recipientRobloxId}\``;
    fields.push({
      name: "Licensed To",
      value: label,
      inline: true,
    });
  }

  if (buyerRobloxId && String(buyerRobloxId) !== String(recipientRobloxId || "")) {
    fields.push({
      name: "Purchased By",
      value: `\`${buyerRobloxId}\``,
      inline: true,
    });
  }

  if (filePath) {
    fields.push({
      name: "Asset File",
      value: `\`${filePath}\``,
      inline: false,
    });
  }

  if (oneTimeDownloadUrl) {
    fields.push({
      name: "One-Time Download Link",
      value: `[Download Now (Single Use)](<${oneTimeDownloadUrl}>)\nExpires in ${DOWNLOAD_TTL_HOURS}h • Can only be used once.\nYou can also download anytime at ${BASE_URL}/dashboard`,
      inline: false,
    });
  }

  if (fields.length > 0) {
    embed.addFields(fields);
  }

  embed.setFooter({ text: footerText });
  return embed;
}

function requireAuth(req, res, next) {
  const auth = req.headers.authorization || "";
  if (!API_SECRET || auth !== `Bearer ${API_SECRET}`) {
    return res.status(401).json({ ok: false, detail: "Unauthorized" });
  }
  next();
}

async function resolveRobloxUserId(input) {
  const trimmed = String(input || "").trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  try {
    const resp = await fetch("https://users.roblox.com/v1/usernames/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usernames: [trimmed], excludeBannedUsers: false }),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return data?.data?.[0]?.id || null;
  } catch (err) {
    await sendOwnerErrorDm("resolveRobloxUserId", err);
    return null;
  }
}

async function deliverProductDm(
  recipientRobloxId,
  recipientUsername,
  buyerRobloxId,
  productId,
  resolvedMeta,
  oneTimeDownloadUrl
) {
  if (!discordReady || !client.isReady()) {
    return { dmSent: false, reason: "discord_not_ready" };
  }

  const discordUserId = await resolveDiscordUserIdForRoblox(Number(recipientRobloxId));
  if (!discordUserId) {
    return { dmSent: false, reason: "not_linked" };
  }

  try {
    const user = await client.users.fetch(discordUserId);
    const isGift = buyerRobloxId && String(buyerRobloxId) !== String(recipientRobloxId);
    const embed = createLicenseEmbed({
      title: isGift ? "Gift License Delivered" : "License Delivered",
      description: isGift
        ? `You received a license gift for **${resolvedMeta?.name || productId}**.`
        : `Thank you for your license for **${resolvedMeta?.name || productId}**.`,
      color: isGift ? 0x3b82f6 : 0x22c55e,
      productId,
      productName: resolvedMeta?.name,
      buyerRobloxId,
      recipientRobloxId,
      recipientUsername,
      filePath: resolvedMeta?.file_path,
      priceRobux: resolvedMeta?.price_robux,
      oneTimeDownloadUrl,
    });
    await user.send({
      embeds: [embed],
    });
    return { dmSent: true };
  } catch (err) {
    await sendOwnerErrorDm(`deliverProductDm:${recipientRobloxId}`, err);
    return { dmSent: false, reason: err?.message || "dm_failed" };
  }
}

async function deliverRevokeDm(robloxUserId, productId, productName) {
  if (!discordReady || !client.isReady()) {
    return { dmSent: false, reason: "discord_not_ready" };
  }

  const discordUserId = await resolveDiscordUserIdForRoblox(Number(robloxUserId));
  if (!discordUserId) {
    return { dmSent: false, reason: "not_linked" };
  }

  const label = productName || productId;

  try {
    const user = await client.users.fetch(discordUserId);
    const embed = new EmbedBuilder()
      .setTitle("License Revoked")
      .setDescription(
        `**${label}** has been revoked from you. If you want to know why, open a ticket.`
      )
      .setColor(0xef4444)
      .addFields(
        { name: "Product", value: `**${label}** (\`${productId}\`)`, inline: true },
        { name: "Roblox User ID", value: `\`${robloxUserId}\``, inline: true }
      )
      .setTimestamp()
      .setFooter({ text: "Green Assets Licence System" });

    await user.send({ embeds: [embed] });
    return { dmSent: true };
  } catch (err) {
    await sendOwnerErrorDm(`deliverRevokeDm:${robloxUserId}`, err);
    return { dmSent: false, reason: err?.message || "dm_failed" };
  }
}

async function notifyProductOwnersOfUpdate(productId, updatedMeta, changeSummary) {
  if (!discordReady || !client.isReady()) {
    return { notified: 0, totalOwners: 0 };
  }

  const { data: rows, error } = await supabase
    .from("licenses")
    .select("roblox_user_id")
    .eq("product_id", String(productId));

  if (error || !Array.isArray(rows) || rows.length === 0) {
    return { notified: 0, totalOwners: 0 };
  }

  const uniqueRobloxIds = [...new Set(rows.map((r) => Number(r.roblox_user_id)).filter(Boolean))];
  let notified = 0;

  for (const rbxId of uniqueRobloxIds) {
    const discordUserId = await resolveDiscordUserIdForRoblox(rbxId);
    if (!discordUserId) continue;

    try {
      const user = await client.users.fetch(discordUserId);
      const oneTimeUrl = await createOneTimeDownloadLink(rbxId, productId, updatedMeta);
      const embed = createLicenseEmbed({
        title: "Product Updated",
        description: `**${updatedMeta.name || productId}** has been updated (${changeSummary}). You can download the latest version now.`,
        color: 0x3b82f6,
        productId,
        productName: updatedMeta.name,
        recipientRobloxId: rbxId,
        filePath: updatedMeta.file_path,
        oneTimeDownloadUrl: oneTimeUrl,
      });

      await user.send({ embeds: [embed] });
      notified += 1;
    } catch (err) {
      await sendOwnerErrorDm(`notifyProductUpdate:${rbxId}`, err);
    }
  }

  return { notified, totalOwners: uniqueRobloxIds.length };
}

// --- Discord OAuth2 Routes for Website ---
app.get("/auth/discord", (req, res) => {
  if (!CLIENT_ID || !DISCORD_CLIENT_SECRET) {
    return res
      .status(500)
      .send("DISCORD_CLIENT_SECRET or CLIENT_ID is not configured on the server.");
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

// --- Portal API Endpoints (Session-Authenticated) ---
app.get("/api/portal/me", async (req, res) => {
  const session = getPortalSession(req);
  if (!session || !session.discord_user_id) {
    return res.json({
      authenticated: false,
      oauthConfigured: Boolean(CLIENT_ID && DISCORD_CLIENT_SECRET),
    });
  }

  const linked = await resolveRobloxForDiscord(session.discord_user_id);
  const adminGuilds = await getAdminGuildsForDiscordId(session.discord_user_id);
  const catalogMap = await getMergedCatalogMap();

  let ownedRows = [];
  if (linked?.roblox_user_id) {
    const { data, error } = await supabase
      .from("licenses")
      .select("product_id, created_at, receipt_id")
      .eq("roblox_user_id", linked.roblox_user_id)
      .order("created_at", { ascending: false });

    if (!error && Array.isArray(data)) {
      ownedRows = data;
    }
  }

  const seenProducts = new Set();
  const ownedProducts = [];
  for (const row of ownedRows) {
    const pid = String(row.product_id);
    if (seenProducts.has(pid)) continue;
    seenProducts.add(pid);
    const meta = catalogMap[pid] || {};
    ownedProducts.push({
      product_id: pid,
      name: meta.name || pid,
      description: meta.description || "Licensed Roblox asset.",
      price_robux: typeof meta.price_robux === "number" ? meta.price_robux : 0,
      has_file: Boolean(meta.storage_path || meta.file_path || meta.download_url),
      acquired_at: row.created_at || null,
    });
  }

  return res.json({
    authenticated: true,
    user: {
      discord_user_id: session.discord_user_id,
      username: session.username,
      avatar_url: session.avatar_url,
    },
    linked,
    ownedProducts,
    isAdmin: adminGuilds.length > 0,
    adminGuilds,
    catalog: adminGuilds.length > 0 ? catalogMap : undefined,
  });
});

// Buyer-only download endpoint: verifies Discord session + Roblox link + owned license in DB
app.post("/api/portal/download/:productId", requirePortalSession, async (req, res) => {
  const productId = String(req.params.productId || "").trim();
  if (!productId) {
    return res.status(400).json({ ok: false, detail: "Invalid product ID." });
  }

  const linked = await resolveRobloxForDiscord(req.portalSession.discord_user_id);
  if (!linked?.roblox_user_id) {
    return res.status(403).json({
      ok: false,
      detail: "Your Discord account is not linked to a Roblox account. Run /link in Discord first.",
    });
  }

  const { data: licenseRow, error: licErr } = await supabase
    .from("licenses")
    .select("product_id")
    .eq("roblox_user_id", linked.roblox_user_id)
    .eq("product_id", productId)
    .limit(1)
    .maybeSingle();

  if (licErr) {
    await sendOwnerErrorDm("portal:download:check", licErr.message);
    return res.status(500).json({ ok: false, detail: "Could not verify product ownership." });
  }

  if (!licenseRow) {
    return res.status(403).json({
      ok: false,
      detail: "Access denied: you do not own a license for this product.",
    });
  }

  const meta = await fetchProductMetadata(productId, null);
  if (!meta.storage_path) {
    return res.status(404).json({
      ok: false,
      detail: "No downloadable file is configured for this product yet.",
    });
  }

  const signedUrl = await resolveStorageDownloadUrl(meta.storage_path);
  if (!signedUrl) {
    return res.status(500).json({
      ok: false,
      detail: "Failed to generate secure download URL.",
    });
  }

  return res.json({
    ok: true,
    download_url: signedUrl,
    file_name: meta.storage_path.split("/").pop() || `${productId}.rbxm`,
  });
});

// Admin-only web actions
app.post("/api/portal/admin/products/upsert", requirePortalSession, async (req, res) => {
  const adminGuilds = await getAdminGuildsForDiscordId(req.portalSession.discord_user_id);
  if (adminGuilds.length === 0) {
    return res.status(403).json({ ok: false, detail: "Discord Administrator permission required." });
  }

  const { product_id, name, price_robux, storage_path, description, guild_id } = req.body || {};
  const cleanId = String(product_id || "").trim();
  if (!cleanId) {
    return res.status(400).json({ ok: false, detail: "Product ID is required." });
  }

  const existing = await fetchProductMetadata(cleanId, null);
  const newStoragePath =
    typeof storage_path === "string" && storage_path.trim()
      ? storage_path.trim()
      : existing.storage_path || "";

  const fileChanged = Boolean(newStoragePath) && newStoragePath !== (existing.storage_path || "");
  const targetGuildId =
    typeof guild_id === "string" && guild_id.trim()
      ? guild_id.trim()
      : existing.guild_id || adminGuilds[0]?.id || null;

  const linked = await resolveRobloxForDiscord(req.portalSession.discord_user_id);

  const payload = {
    product_id: cleanId,
    name: typeof name === "string" && name.trim() ? name.trim() : existing.name || cleanId,
    price_robux:
      typeof price_robux === "number" && Number.isFinite(price_robux)
        ? Math.max(0, Math.floor(price_robux))
        : existing.price_robux ?? 0,
    storage_path: newStoragePath,
    description: typeof description === "string" ? description.trim() : existing.description || "",
    guild_id: targetGuildId,
    updated_by_roblox_id: linked?.roblox_user_id || null,
    updated_at: new Date().toISOString(),
  };

  const { error } = await supabase.from("products").upsert(payload, { onConflict: "product_id" });
  if (error) {
    await sendOwnerErrorDm("portal:admin:upsert", error.message);
    return res.status(500).json({ ok: false, detail: error.message });
  }

  let notifyStats = { notified: 0, totalOwners: 0 };
  if (fileChanged) {
    notifyStats = await notifyProductOwnersOfUpdate(
      cleanId,
      { ...payload, file_path: payload.storage_path },
      "new asset file uploaded"
    );
  }

  return res.json({ ok: true, product: payload, notifyStats });
});

app.post("/api/portal/admin/grant", requirePortalSession, async (req, res) => {
  const adminGuilds = await getAdminGuildsForDiscordId(req.portalSession.discord_user_id);
  if (adminGuilds.length === 0) {
    return res.status(403).json({ ok: false, detail: "Discord Administrator permission required." });
  }

  const rawUser = String(req.body?.roblox_user || "").trim();
  const productId = String(req.body?.product_id || "").trim();
  if (!rawUser || !productId) {
    return res.status(400).json({ ok: false, detail: "Roblox user and Product ID are required." });
  }

  const robloxId = await resolveRobloxUserId(rawUser);
  if (!robloxId) {
    return res.status(404).json({ ok: false, detail: `Could not find Roblox user '${rawUser}'.` });
  }

  const receiptId = `web_grant_${robloxId}_${productId}_${Date.now()}`;
  const { error } = await supabase.from("licenses").insert({
    roblox_user_id: robloxId,
    product_id: productId,
    receipt_id: receiptId,
  });

  if (error) {
    return res.status(500).json({ ok: false, detail: error.message });
  }

  const meta = await fetchProductMetadata(productId, null);
  const oneTimeUrl = await createOneTimeDownloadLink(robloxId, productId, meta);
  const dmRes = await deliverProductDm(robloxId, rawUser, null, productId, meta, oneTimeUrl);

  return res.json({ ok: true, roblox_user_id: robloxId, dmSent: dmRes.dmSent });
});

app.post("/api/portal/admin/revoke", requirePortalSession, async (req, res) => {
  const adminGuilds = await getAdminGuildsForDiscordId(req.portalSession.discord_user_id);
  if (adminGuilds.length === 0) {
    return res.status(403).json({ ok: false, detail: "Discord Administrator permission required." });
  }

  const rawUser = String(req.body?.roblox_user || "").trim();
  const productId = String(req.body?.product_id || "").trim();
  if (!rawUser || !productId) {
    return res.status(400).json({ ok: false, detail: "Roblox user and Product ID are required." });
  }

  const robloxId = await resolveRobloxUserId(rawUser);
  if (!robloxId) {
    return res.status(404).json({ ok: false, detail: `Could not find Roblox user '${rawUser}'.` });
  }

  const { error } = await supabase
    .from("licenses")
    .delete()
    .eq("roblox_user_id", robloxId)
    .eq("product_id", productId);

  if (error) {
    return res.status(500).json({ ok: false, detail: error.message });
  }

  const meta = await fetchProductMetadata(productId, null);
  const dmRes = await deliverRevokeDm(robloxId, productId, meta.name);

  return res.json({ ok: true, roblox_user_id: robloxId, dmSent: dmRes.dmSent });
});

// --- Buyer & Admin Web UI (/dashboard) ---
app.get("/dashboard", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Green Assets — Products & Downloads</title>
  <style>
    :root {
      --bg: #070a0f;
      --sidebar: #0c1017;
      --topbar: #0d121a;
      --card: #121720;
      --card-border: #1e2634;
      --hover: #18202e;
      --text: #f8fafc;
      --muted: #8b98ad;
      --green: #16a34a;
      --green-hover: #15803d;
      --slate-btn: #262e3d;
      --slate-hover: #323c4f;
      --accent: #2563eb;
    }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
    body { margin: 0; background: var(--bg); color: var(--text); display: flex; min-height: 100vh; }

    /* Sidebar */
    .sidebar {
      width: 220px;
      flex-shrink: 0;
      background: var(--sidebar);
      border-right: 1px solid var(--card-border);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 16px 12px;
    }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 800; font-size: 18px; padding: 4px 8px 18px; letter-spacing: -0.02em; }
    .brand-dot { width: 22px; height: 22px; border-radius: 6px; background: var(--green); display: inline-flex; align-items: center; justify-content: center; font-size: 12px; color: #fff; }
    .nav-section { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; color: #566275; padding: 14px 10px 6px; text-transform: uppercase; }
    .nav-btn {
      width: 100%; border: 0; background: transparent; color: var(--muted);
      display: flex; align-items: center; gap: 10px; padding: 9px 10px; border-radius: 7px;
      font-size: 13px; font-weight: 500; cursor: pointer; text-align: left; text-decoration: none; margin-bottom: 2px;
    }
    .nav-btn:hover { background: var(--hover); color: var(--text); }
    .nav-btn.active { background: #161e2c; color: var(--text); font-weight: 600; }

    .sidebar-foot { border-top: 1px solid var(--card-border); padding-top: 12px; font-size: 12px; color: var(--muted); }
    .foot-user { font-weight: 600; color: var(--text); padding: 0 6px 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .foot-link { display: block; padding: 4px 6px; color: var(--muted); text-decoration: none; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

    /* Main column */
    .main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    .topbar {
      height: 54px; background: var(--topbar); border-bottom: 1px solid var(--card-border);
      display: flex; align-items: center; justify-content: space-between; padding: 0 24px; gap: 12px;
    }
    .page-title { display: flex; align-items: center; gap: 10px; font-size: 15px; font-weight: 600; }
    .top-right { display: flex; align-items: center; gap: 10px; }
    .user-chip {
      display: inline-flex; align-items: center; gap: 8px; background: var(--card);
      border: 1px solid var(--card-border); padding: 5px 10px; border-radius: 7px; font-size: 12px; font-weight: 600;
    }
    .user-chip img { width: 20px; height: 20px; border-radius: 50%; }

    .content { padding: 24px; max-width: 1320px; width: 100%; margin: 0 auto; }
    .banner-notice {
      background: var(--card); border: 1px solid var(--card-border); border-radius: 8px;
      padding: 10px 14px; margin-bottom: 18px; font-size: 13px; color: var(--muted);
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    }

    /* Product Grid */
    .grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 18px; }
    @media (max-width: 1100px) { .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 640px) { .grid { grid-template-columns: 1fr; } .sidebar { display: none; } }

    .card {
      background: var(--card); border: 1px solid var(--card-border); border-radius: 10px;
      overflow: hidden; display: flex; flex-direction: column; transition: border-color 0.15s ease;
    }
    .card:hover { border-color: #2f3b52; }
    .thumb {
      height: 118px; background: #0b0f16; display: flex; align-items: center; justify-content: center;
      border-bottom: 1px solid var(--card-border); position: relative; overflow: hidden;
    }
    .thumb-badge {
      position: absolute; top: 8px; right: 8px; font-size: 10px; font-weight: 700;
      padding: 2px 7px; border-radius: 999px; background: rgba(15, 23, 42, 0.85); color: #cbd5e1;
    }
    .thumb-badge.owned { background: rgba(22, 163, 74, 0.22); color: #86efac; border: 1px solid rgba(34, 197, 94, 0.4); }
    .card-body { padding: 14px; display: flex; flex-direction: column; align-items: center; text-align: center; gap: 12px; flex: 1; justify-content: space-between; }
    .card-title { font-size: 15px; font-weight: 700; color: var(--text); margin: 0; }
    .card-sub { font-size: 12px; color: var(--muted); margin: 3px 0 0; }

    .actions { display: flex; gap: 8px; width: 100%; justify-content: center; position: relative; }
    .btn {
      border: 0; border-radius: 6px; padding: 8px 14px; font-size: 12px; font-weight: 600;
      color: #fff; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      text-decoration: none;
    }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-dl { background: var(--green); flex: 1; max-width: 150px; }
    .btn-dl:hover:not(:disabled) { background: var(--green-hover); }
    .btn-edit { background: var(--slate-btn); color: #e2e8f0; min-width: 78px; }
    .btn-edit:hover { background: var(--slate-hover); }
    .btn-primary { background: var(--accent); }

    .more-card {
      background: transparent; border: 1px dashed #283244; border-radius: 10px;
      min-height: 215px; display: flex; flex-direction: column; align-items: center; justify-content: center;
      text-align: center; padding: 18px; gap: 6px; color: var(--muted);
    }
    .more-card strong { color: var(--text); font-size: 14px; }
    .more-card span { font-size: 12px; line-height: 1.45; max-width: 210px; }

    /* Modal */
    .backdrop {
      position: fixed; inset: 0; background: rgba(3, 6, 12, 0.72);
      display: none; align-items: center; justify-content: center; z-index: 40; padding: 16px;
    }
    .backdrop.open { display: flex; }
    .modal {
      width: 100%; max-width: 480px; background: var(--card); border: 1px solid var(--card-border);
      border-radius: 10px; padding: 20px;
    }
    .modal h3 { margin: 0 0 12px; font-size: 16px; }
    .field { margin-bottom: 11px; }
    .field label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .field input {
      width: 100%; background: var(--bg); border: 1px solid var(--card-border);
      border-radius: 6px; padding: 8px 10px; color: var(--text); font-size: 13px;
    }
    .modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <aside class="sidebar">
    <div>
      <div class="brand"><span class="brand-dot">G</span> Green Assets</div>
      <button class="nav-btn active" data-view="products" onclick="switchView('products', this)">Products</button>
      <button class="nav-btn" data-view="transfers" onclick="switchView('transfers', this)">Transfers</button>
      <button class="nav-btn" data-view="premium" onclick="switchView('premium', this)">Premium</button>

      <div class="nav-section">Management</div>
      <button class="nav-btn" data-view="support" onclick="switchView('support', this)">Support</button>
      <button id="navAdminBtn" class="nav-btn hidden" data-view="admin" onclick="switchView('admin', this)">Admin Editor</button>

      <div class="nav-section">Resources</div>
      <a class="nav-btn" href="/health" target="_blank">System Status</a>
      <button id="navNewProdBtn" class="nav-btn hidden" onclick="openNewProductModal()">+ New Product</button>
    </div>

    <div class="sidebar-foot">
      <div id="footUser" class="foot-user">Guest</div>
      <div class="foot-link">${BASE_URL}/dashboard</div>
    </div>
  </aside>

  <div class="main">
    <header class="topbar">
      <div class="page-title">
        <span id="topbarTitle">Products</span>
      </div>
      <div class="top-right" id="topAuthArea">
        <a class="btn btn-primary" href="/auth/discord">Login with Discord</a>
      </div>
    </header>

    <main class="content">
      <div id="statusBar" class="banner-notice">
        <span id="statusText">Sign in with Discord to load your licensed products and download files.</span>
        <button class="btn btn-edit" onclick="loadDashboard()">Refresh</button>
      </div>

      <section id="view-products">
        <div id="productGrid" class="grid"></div>
      </section>

      <section id="view-transfers" class="hidden">
        <div class="banner-notice">
          <div>
            <strong>License & Link Info</strong><br />
            <span>Licenses are tied to your linked Roblox account. Use <code>/link</code> in Discord to link or switch accounts.</span>
          </div>
        </div>
      </section>

      <section id="view-premium" class="hidden">
        <div class="banner-notice">
          <div>
            <strong>Admin & Staff Access</strong><br />
            <span>Users with Discord <code>Administrator</code> permission in a bot server can edit products and grant/revoke licenses directly from cards or Admin Editor.</span>
          </div>
        </div>
      </section>

      <section id="view-support" class="hidden">
        <div class="banner-notice">
          <div>
            <strong>Need Help With a Download?</strong><br />
            <span>If a download button says file pending or your link isn't showing, run <code>/licenses</code> in Discord and make sure your account is linked.</span>
          </div>
        </div>
      </section>

      <section id="view-admin" class="hidden">
        <div class="banner-notice" style="display:block;">
          <h3 style="margin-top:0;">Grant / Revoke License</h3>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-bottom:10px;">
            <div class="field" style="margin:0;"><label>Roblox Username or ID</label><input id="grantUser" placeholder="chrisy1011121314" /></div>
            <div class="field" style="margin:0;"><label>Product ID</label><input id="grantProd" placeholder="cadbury-fingers" /></div>
          </div>
          <div style="display:flex;gap:8px;">
            <button class="btn btn-dl" style="max-width:none;" onclick="doGrant()">Grant License</button>
            <button class="btn btn-edit" onclick="doRevoke()">Revoke License</button>
          </div>
          <div id="grantMsg" style="margin-top:8px;font-size:12px;color:#86efac;"></div>
        </div>
      </section>
    </main>
  </div>

  <!-- Edit / Create Product Modal -->
  <div id="editBackdrop" class="backdrop">
    <div class="modal">
      <h3 id="editModalTitle">Edit Product</h3>
      <div class="field"><label>Product ID</label><input id="mProdId" /></div>
      <div class="field"><label>Name</label><input id="mName" /></div>
      <div class="field"><label>Price (Robux)</label><input id="mPrice" type="number" value="0" /></div>
      <div class="field"><label>Storage File Path (changing this DMs all owners)</label><input id="mFile" placeholder="asset.rbxm" /></div>
      <div class="field"><label>Description</label><input id="mDesc" /></div>
      <div class="field"><label>Guild ID</label><input id="mGuild" /></div>
      <div id="mStatus" style="font-size:12px;color:#94a3b8;"></div>
      <div class="modal-foot">
        <button class="btn btn-edit" onclick="closeEditModal()">Cancel</button>
        <button class="btn btn-dl" style="max-width:none;" onclick="saveModalProduct()">Save</button>
      </div>
    </div>
  </div>

  <script>
    let state = null;

    function switchView(name, btn) {
      document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
      if (btn) btn.classList.add('active');
      document.getElementById('topbarTitle').textContent = name.charAt(0).toUpperCase() + name.slice(1);
      ['products', 'transfers', 'premium', 'support', 'admin'].forEach(v => {
        const el = document.getElementById('view-' + v);
        if (el) el.classList.toggle('hidden', v !== name);
      });
    }

    async function loadDashboard() {
      const resp = await fetch('/api/portal/me');
      state = await resp.json();

      const topAuth = document.getElementById('topAuthArea');
      const footUser = document.getElementById('footUser');
      const statusText = document.getElementById('statusText');

      if (!state.authenticated) {
        topAuth.innerHTML = '<a class="btn btn-primary" href="/auth/discord">Login with Discord</a>';
        footUser.textContent = 'Not signed in';
        statusText.textContent = 'Sign in with Discord to view your owned products and download files.';
        document.getElementById('navAdminBtn').classList.add('hidden');
        document.getElementById('navNewProdBtn').classList.add('hidden');
        renderProducts([], {}, false);
        return;
      }

      footUser.textContent = state.user.username;
      topAuth.innerHTML =
        '<div class="user-chip"><img src="' + state.user.avatar_url + '" /><span>' + esc(state.user.username) + '</span></div>' +
        '<button class="btn btn-edit" onclick="logout()">Logout</button>';

      const ownedMap = {};
      for (const p of (state.ownedProducts || [])) {
        ownedMap[p.product_id] = p;
      }

      if (state.linked) {
        statusText.textContent = 'Linked to Roblox ID ' + state.linked.roblox_user_id + ' • Showing licensed downloads.';
      } else {
        statusText.textContent = 'Discord account not linked yet. Run /link in Discord to unlock owned downloads.';
      }

      document.getElementById('navAdminBtn').classList.toggle('hidden', !state.isAdmin);
      document.getElementById('navNewProdBtn').classList.toggle('hidden', !state.isAdmin);

      const mapById = {};
      for (const p of (state.ownedProducts || [])) {
        mapById[p.product_id] = {
          id: p.product_id,
          name: p.name || p.product_id,
          description: p.description || '',
          price_robux: p.price_robux ?? 0,
          has_file: p.has_file,
          owned: true,
        };
      }
      if (state.isAdmin && state.catalog) {
        for (const [pid, meta] of Object.entries(state.catalog)) {
          const existing = mapById[pid] || {};
          mapById[pid] = {
            id: pid,
            name: meta.name || existing.name || pid,
            description: meta.description || existing.description || '',
            price_robux: meta.price_robux ?? existing.price_robux ?? 0,
            storage_path: meta.storage_path || '',
            guild_id: meta.guild_id || '',
            has_file: existing.has_file || Boolean(meta.storage_path),
            owned: Boolean(ownedMap[pid]),
          };
        }
      }

      renderProducts(Object.values(mapById), ownedMap, Boolean(state.isAdmin));
    }

    function renderProducts(items, ownedMap, isAdmin) {
      const grid = document.getElementById('productGrid');
      grid.innerHTML = '';

      for (const item of items) {
        const isOwned = Boolean(ownedMap[item.id]);
        const card = document.createElement('div');
        card.className = 'card';

        const badgeHtml = isOwned
          ? '<span class="thumb-badge owned">Owned</span>'
          : '<span class="thumb-badge">' + (item.price_robux > 0 ? item.price_robux + ' R$' : 'Catalog') + '</span>';

        let buttonsHtml = '';
        if (isOwned) {
          buttonsHtml +=
            '<button class="btn btn-dl" ' + (item.has_file ? '' : 'disabled ') +
            'onclick="downloadProduct(\\'' + escAttr(item.id) + '\\', this)">Download</button>';
        }
        if (isAdmin) {
          buttonsHtml +=
            '<button class="btn btn-edit" onclick="openEditProduct(\\'' + escAttr(item.id) + '\\')">Edit</button>';
        }
        if (!isOwned && !isAdmin) {
          buttonsHtml += '<button class="btn btn-edit" disabled>Locked</button>';
        }

        card.innerHTML =
          '<div class="thumb">' +
            badgeHtml +
            '<span style="font-weight:800;font-size:18px;letter-spacing:-0.02em;color:#cbd5e1;">' + esc(item.name) + '</span>' +
          '</div>' +
          '<div class="card-body">' +
            '<div>' +
              '<h3 class="card-title">' + esc(item.name) + '</h3>' +
              (item.description ? '<div class="card-sub">' + esc(item.description) + '</div>' : '') +
            '</div>' +
            '<div class="actions">' + buttonsHtml + '</div>' +
          '</div>';

        grid.appendChild(card);
      }

      const more = document.createElement('div');
      more.className = 'more-card';
      more.innerHTML =
        '<strong>Curious for more?</strong>' +
        '<span>Only products you own are unlocked for download. Check your licenses in Discord or request access.</span>';
      grid.appendChild(more);
    }

    async function downloadProduct(productId, btn) {
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = '...';
      try {
        const resp = await fetch('/api/portal/download/' + encodeURIComponent(productId), { method: 'POST' });
        const data = await resp.json();
        if (!resp.ok || !data.ok) {
          alert(data.detail || 'Download denied.');
        } else {
          window.location.href = data.download_url;
        }
      } catch (_e) {
        alert('Download request failed.');
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    }

    function openNewProductModal() {
      if (!state?.isAdmin) return alert('Admin permission required.');
      document.getElementById('editModalTitle').textContent = 'New Product';
      document.getElementById('mProdId').value = '';
      document.getElementById('mName').value = '';
      document.getElementById('mPrice').value = '0';
      document.getElementById('mFile').value = '';
      document.getElementById('mDesc').value = '';
      document.getElementById('mGuild').value = state.adminGuilds?.[0]?.id || '';
      document.getElementById('mStatus').textContent = '';
      document.getElementById('editBackdrop').classList.add('open');
    }

    function openEditProduct(productId) {
      if (!state?.isAdmin) return;
      const meta = state.catalog?.[productId] || {};
      document.getElementById('editModalTitle').textContent = 'Edit Product • ' + productId;
      document.getElementById('mProdId').value = productId;
      document.getElementById('mName').value = meta.name || productId;
      document.getElementById('mPrice').value = meta.price_robux ?? 0;
      document.getElementById('mFile').value = meta.storage_path || '';
      document.getElementById('mDesc').value = meta.description || '';
      document.getElementById('mGuild').value = meta.guild_id || state.adminGuilds?.[0]?.id || '';
      document.getElementById('mStatus').textContent = '';
      document.getElementById('editBackdrop').classList.add('open');
    }

    function closeEditModal() {
      document.getElementById('editBackdrop').classList.remove('open');
    }

    async function saveModalProduct() {
      const st = document.getElementById('mStatus');
      st.style.color = '#94a3b8';
      st.textContent = 'Saving...';
      const resp = await fetch('/api/portal/admin/products/upsert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          product_id: document.getElementById('mProdId').value.trim(),
          name: document.getElementById('mName').value.trim(),
          price_robux: Number(document.getElementById('mPrice').value) || 0,
          storage_path: document.getElementById('mFile').value.trim(),
          description: document.getElementById('mDesc').value.trim(),
          guild_id: document.getElementById('mGuild').value.trim(),
        })
      });
      const data = await resp.json();
      if (resp.ok && data.ok) {
        if (data.notifyStats && data.notifyStats.totalOwners > 0) {
          alert('Saved! Notified ' + data.notifyStats.notified + '/' + data.notifyStats.totalOwners + ' owners via Discord DM.');
        }
        closeEditModal();
        await loadDashboard();
      } else {
        st.style.color = '#f87171';
        st.textContent = data.detail || 'Save failed.';
      }
    }

    async function doGrant() {
      const msg = document.getElementById('grantMsg');
      msg.textContent = 'Granting...';
      const resp = await fetch('/api/portal/admin/grant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roblox_user: document.getElementById('grantUser').value.trim(),
          product_id: document.getElementById('grantProd').value.trim(),
        })
      });
      const data = await resp.json();
      msg.textContent = data.ok ? ('Granted to ' + data.roblox_user_id + ' (DM sent: ' + (data.dmSent ? 'Yes' : 'No') + ')') : (data.detail || 'Error');
      if (data.ok) await loadDashboard();
    }

    async function doRevoke() {
      const msg = document.getElementById('grantMsg');
      msg.textContent = 'Revoking...';
      const resp = await fetch('/api/portal/admin/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roblox_user: document.getElementById('grantUser').value.trim(),
          product_id: document.getElementById('grantProd').value.trim(),
        })
      });
      const data = await resp.json();
      msg.textContent = data.ok ? ('Revoked from ' + data.roblox_user_id + ' (DM sent: ' + (data.dmSent ? 'Yes' : 'No') + ')') : (data.detail || 'Error');
      if (data.ok) await loadDashboard();
    }

    async function logout() {
      await fetch('/auth/logout', { method: 'POST' });
      await loadDashboard();
    }

    function esc(s) {
      return String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    function escAttr(s) {
      return String(s || '').replace(/['\\\\]/g, '\\\\$&');
    }

    loadDashboard();
  </script>
</body>
</html>`);
});

// --- Backend API Routes ---
app.get("/", (_req, res) => {
  res.redirect("/dashboard");
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    discordReady,
    bucket: STORAGE_BUCKET,
  });
});

app.get("/admin-status", requireAuth, async (req, res) => {
  const robloxUserId = Number(req.query.roblox_user_id);
  if (!robloxUserId) {
    return res.json({ isAdmin: false, adminGuilds: [], reason: "missing_roblox_id" });
  }

  if (!discordReady || !client?.isReady()) {
    return res.json({ isAdmin: false, adminGuilds: [], reason: "discord_not_ready" });
  }

  const adminGuilds = await getAdminGuildsForRobloxId(robloxUserId);
  return res.json({
    isAdmin: adminGuilds.length > 0,
    adminGuilds,
  });
});

app.get("/catalog", requireAuth, async (_req, res) => {
  const combined = await getMergedCatalogMap();
  return res.json({ ok: true, products: combined });
});

app.post("/products/upsert", requireAuth, async (req, res) => {
  const {
    product_id,
    name,
    price_robux,
    storage_path,
    description,
    guild_id,
    staff_roblox_id,
  } = req.body || {};

  const cleanId = String(product_id || "").trim();
  if (!cleanId) {
    return res.status(400).json({ ok: false, detail: "product_id is required" });
  }

  const staffId = Number(staff_roblox_id);
  const adminGuilds = staffId ? await getAdminGuildsForRobloxId(staffId) : [];
  if (staffId && adminGuilds.length === 0) {
    return res.status(403).json({
      ok: false,
      detail: "User does not have Administrator permission in any bot server.",
    });
  }

  const existing = await fetchProductMetadata(cleanId, null);
  const newStoragePath =
    typeof storage_path === "string" && storage_path.trim()
      ? storage_path.trim()
      : existing.storage_path || "";

  const fileChanged = Boolean(newStoragePath) && newStoragePath !== (existing.storage_path || "");
  const targetGuildId =
    typeof guild_id === "string" && guild_id.trim()
      ? guild_id.trim()
      : existing.guild_id || adminGuilds[0]?.id || null;

  const payload = {
    product_id: cleanId,
    name: typeof name === "string" && name.trim() ? name.trim() : existing.name || cleanId,
    price_robux:
      typeof price_robux === "number" && Number.isFinite(price_robux)
        ? Math.max(0, Math.floor(price_robux))
        : existing.price_robux ?? 0,
    storage_path: newStoragePath,
    description:
      typeof description === "string" ? description.trim() : existing.description || "",
    guild_id: targetGuildId,
    updated_by_roblox_id: staffId || null,
    updated_at: new Date().toISOString(),
  };

  const { error } = await supabase.from("products").upsert(payload, { onConflict: "product_id" });

  if (error) {
    await sendOwnerErrorDm("POST /products/upsert", error.message);
    return res.status(500).json({ ok: false, detail: error.message });
  }

  let notifyStats = { notified: 0, totalOwners: 0 };
  if (fileChanged) {
    notifyStats = await notifyProductOwnersOfUpdate(
      cleanId,
      { ...payload, file_path: payload.storage_path },
      "new asset file uploaded"
    );
  }

  return res.json({ ok: true, product: payload, notifyStats });
});

app.get("/download/:token", async (req, res) => {
  const userAgent = String(req.headers["user-agent"] || "").toLowerCase();
  if (
    req.method === "HEAD" ||
    userAgent.includes("discordbot") ||
    userAgent.includes("slackbot") ||
    userAgent.includes("twitterbot") ||
    userAgent.includes("facebookexternalhit") ||
    userAgent.includes("whatsapp") ||
    userAgent.includes("telegrambot")
  ) {
    return res.status(200).send("Link preview ignored.");
  }

  const token = String(req.params.token || "").trim();
  if (!/^[a-f0-9]{48}$/.test(token)) {
    return res.status(400).send("Invalid download link.");
  }

  const { data: row, error } = await supabase
    .from("one_time_downloads")
    .select("token, download_url, expires_at, used_at")
    .eq("token", token)
    .maybeSingle();

  if (error) {
    await sendOwnerErrorDm("GET /download/:token select", error.message);
    return res.status(500).send("Could not verify download link.");
  }

  if (!row) {
    return res.status(404).send("Download link not found.");
  }

  if (row.used_at) {
    return res.status(410).send("This one-time download link has already been used.");
  }

  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    return res.status(410).send("This one-time download link has expired.");
  }

  const redirectTarget = await resolveStorageDownloadUrl(row.download_url);
  if (!redirectTarget) {
    return res.status(500).send("Could not generate download link.");
  }

  const nowIso = new Date().toISOString();
  const { data: updated, error: updateErr } = await supabase
    .from("one_time_downloads")
    .update({ used_at: nowIso })
    .eq("token", token)
    .is("used_at", null)
    .select("token")
    .maybeSingle();

  if (updateErr || !updated) {
    return res.status(410).send("This one-time download link has already been used.");
  }

  return res.redirect(302, redirectTarget);
});

app.get("/link-status", requireAuth, async (req, res) => {
  const robloxUserId = Number(req.query.roblox_user_id);
  if (!robloxUserId) return res.json({ linked: false });

  const discordUserId = await resolveDiscordUserIdForRoblox(robloxUserId);
  return res.json({ linked: Boolean(discordUserId) });
});

app.get("/owned", requireAuth, async (req, res) => {
  const robloxUserId = Number(req.query.roblox_user_id);
  if (!robloxUserId) return res.json({ product_ids: [] });

  const { data, error } = await supabase
    .from("licenses")
    .select("product_id")
    .eq("roblox_user_id", robloxUserId);

  if (error) {
    await sendOwnerErrorDm("GET /owned", error.message);
    return res.status(500).json({ ok: false, detail: error.message });
  }
  const productIds = (data || []).map((r) => String(r.product_id));
  return res.json({ product_ids: productIds });
});

app.get("/ban-status", requireAuth, async (req, res) => {
  const robloxUserId = Number(req.query.roblox_user_id);
  if (!robloxUserId) return res.json({ banned: false });

  const { data, error } = await supabase
    .from("banned_users")
    .select("reason, allow_with_license")
    .eq("roblox_user_id", robloxUserId)
    .maybeSingle();

  if (error) {
    await sendOwnerErrorDm("GET /ban-status", error.message);
    return res.status(500).json({ ok: false, detail: error.message });
  }
  if (!data) {
    return res.json({ banned: false });
  }
  return res.json({
    banned: true,
    reason: data.reason || "Banned by administrator",
    allow_with_license: data.allow_with_license !== false,
  });
});

app.post("/purchase", requireAuth, async (req, res) => {
  const {
    roblox_user_id,
    recipient_roblox_user_id,
    recipient_roblox_username,
    product_id,
    receipt_id,
    product_info,
  } = req.body || {};

  const targetId = Number(recipient_roblox_user_id || roblox_user_id);
  if (!targetId || !product_id || !receipt_id) {
    return res.status(400).json({ ok: false, detail: "Missing required fields" });
  }

  const { error } = await supabase.from("licenses").upsert(
    {
      roblox_user_id: targetId,
      product_id: String(product_id),
      receipt_id: String(receipt_id),
      granted_by_roblox_id: Number(roblox_user_id) || targetId,
    },
    { onConflict: "receipt_id" }
  );

  if (error) {
    await sendOwnerErrorDm("POST /purchase upsert", error.message);
    return res.status(500).json({ ok: false, detail: error.message });
  }

  const resolvedMeta = await fetchProductMetadata(String(product_id), product_info);
  const oneTimeDownloadUrl = await createOneTimeDownloadLink(
    targetId,
    String(product_id),
    resolvedMeta
  );

  const dmResult = await deliverProductDm(
    targetId,
    recipient_roblox_username,
    roblox_user_id,
    String(product_id),
    resolvedMeta,
    oneTimeDownloadUrl
  );

  return res.json({
    ok: true,
    dm: dmResult,
    download_url: oneTimeDownloadUrl,
  });
});

// --- Discord Slash Commands ---
const slashCommands = [
  new SlashCommandBuilder()
    .setName("link")
    .setDescription("Link your Discord account to your Roblox account")
    .addStringOption((opt) =>
      opt.setName("roblox_user").setDescription("Your Roblox Username or User ID").setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("licenses")
    .setDescription("View all product licenses linked to your Roblox account"),
  new SlashCommandBuilder()
    .setName("grant")
    .setDescription("Grant a product license to a Roblox user")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt.setName("roblox_user").setDescription("Roblox Username or User ID").setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName("product_id").setDescription("Product ID").setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("revoke")
    .setDescription("Revoke a product license from a Roblox user")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt.setName("roblox_user").setDescription("Roblox Username or User ID").setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName("product_id").setDescription("Product ID").setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("ban")
    .setDescription("Ban a Roblox user from joining without a license")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt.setName("roblox_user").setDescription("Roblox Username or User ID").setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName("reason").setDescription("Ban reason").setRequired(false)
    )
    .addBooleanOption((opt) =>
      opt
        .setName("allow_with_license")
        .setDescription("Allow entry if they hold at least one license (default: true)")
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName("unban")
    .setDescription("Remove a Roblox user from the ban list")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt.setName("roblox_user").setDescription("Roblox Username or User ID").setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("lookup-add")
    .setDescription("Add a Discord user to the Roblox lookup table")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption((opt) =>
      opt.setName("user").setDescription("Discord user to add").setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName("notes").setDescription("Optional note (e.g. Staff, Owner)").setRequired(false)
    ),
];

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    if (interaction.commandName === "link") {
      await interaction.deferReply({ ephemeral: true });
      const rawUser = interaction.options.getString("roblox_user", true).trim();
      const robloxId = await resolveRobloxUserId(rawUser);

      if (!robloxId) {
        return interaction.editReply(`Could not find a Roblox account matching \`${rawUser}\`.`);
      }

      const { error } = await supabase.from("linked_accounts").upsert(
        {
          discord_user_id: interaction.user.id,
          roblox_user_id: robloxId,
          roblox_username: rawUser,
        },
        { onConflict: "discord_user_id" }
      );

      if (error) {
        await sendOwnerErrorDm("slash:/link", error.message);
        return interaction.editReply(`Failed to link account: ${error.message}`);
      }

      const embed = new EmbedBuilder()
        .setTitle("Account Linked")
        .setDescription(
          `Your Discord account is now linked to your Roblox account.\nDownload your assets anytime at ${BASE_URL}/dashboard`
        )
        .setColor(0x22c55e)
        .addFields(
          { name: "Roblox User ID", value: `\`${robloxId}\``, inline: true },
          { name: "Input", value: `\`${rawUser}\``, inline: true }
        )
        .setTimestamp()
        .setFooter({ text: "Green Assets Licence System" });

      return interaction.editReply({ embeds: [embed] });
    }

    if (interaction.commandName === "licenses") {
      await interaction.deferReply({ ephemeral: true });

      const linked = await resolveRobloxForDiscord(interaction.user.id);
      if (!linked?.roblox_user_id) {
        return interaction.editReply(
          "You haven't linked a Roblox account yet. Run `/link <roblox_user>` first."
        );
      }

      const { data: licenseRows, error: licErr } = await supabase
        .from("licenses")
        .select("product_id, created_at")
        .eq("roblox_user_id", linked.roblox_user_id)
        .order("created_at", { ascending: false });

      if (licErr) {
        return interaction.editReply(`Failed to fetch licenses: ${licErr.message}`);
      }

      const formattedList =
        licenseRows && licenseRows.length > 0
          ? licenseRows
              .map((row) => {
                const dateLabel = row.created_at
                  ? ` (${new Date(row.created_at).toISOString().slice(0, 10)})`
                  : "";
                return `• \`${row.product_id}\`${dateLabel}`;
              })
              .join("\n")
          : "No active licenses found for this Roblox account.";

      const embed = new EmbedBuilder()
        .setTitle("Your Active Licenses")
        .setDescription(`${formattedList}\n\nDownload owned assets: ${BASE_URL}/dashboard`)
        .setColor(0x3b82f6)
        .addFields({
          name: "Roblox User ID",
          value: `\`${linked.roblox_user_id}\``,
          inline: true,
        })
        .setTimestamp()
        .setFooter({ text: "Green Assets Licence System" });

      return interaction.editReply({ embeds: [embed] });
    }

    if (interaction.commandName === "grant") {
      await interaction.deferReply({ ephemeral: true });
      const rawUser = interaction.options.getString("roblox_user", true);
      const productId = interaction.options.getString("product_id", true).trim();
      const robloxId = await resolveRobloxUserId(rawUser);

      if (!robloxId) {
        return interaction.editReply(`Could not resolve Roblox user \`${rawUser}\`.`);
      }

      const receiptId = `admin_grant_${robloxId}_${productId}_${Date.now()}`;
      const { error } = await supabase.from("licenses").insert({
        roblox_user_id: robloxId,
        product_id: productId,
        receipt_id: receiptId,
      });

      if (error) {
        return interaction.editReply(`Failed to grant license: ${error.message}`);
      }

      const resolvedMeta = await fetchProductMetadata(productId, null);
      const oneTimeDownloadUrl = await createOneTimeDownloadLink(
        robloxId,
        productId,
        resolvedMeta
      );
      const dmResult = await deliverProductDm(
        robloxId,
        rawUser,
        null,
        productId,
        resolvedMeta,
        oneTimeDownloadUrl
      );

      return interaction.editReply(
        `Granted \`${productId}\` to \`${robloxId}\`. DM sent: **${dmResult.dmSent ? "Yes" : "No"}**`
      );
    }

    if (interaction.commandName === "revoke") {
      await interaction.deferReply({ ephemeral: true });
      const rawUser = interaction.options.getString("roblox_user", true);
      const productId = interaction.options.getString("product_id", true).trim();
      const robloxId = await resolveRobloxUserId(rawUser);

      if (!robloxId) {
        return interaction.editReply(`Could not resolve Roblox user \`${rawUser}\`.`);
      }

      const { error } = await supabase
        .from("licenses")
        .delete()
        .eq("roblox_user_id", robloxId)
        .eq("product_id", productId);

      if (error) {
        return interaction.editReply(`Failed to revoke license: ${error.message}`);
      }

      const meta = await fetchProductMetadata(productId, null);
      const dmRes = await deliverRevokeDm(robloxId, productId, meta.name);

      return interaction.editReply(
        `Revoked \`${productId}\` from \`${robloxId}\`. DM sent: **${dmRes.dmSent ? "Yes" : "No"}**`
      );
    }

    if (interaction.commandName === "ban") {
      await interaction.deferReply({ ephemeral: true });
      const rawUser = interaction.options.getString("roblox_user", true);
      const reason = interaction.options.getString("reason") || "Banned by administrator";
      const allowWithLicense = interaction.options.getBoolean("allow_with_license") ?? true;
      const robloxId = await resolveRobloxUserId(rawUser);

      if (!robloxId) {
        return interaction.editReply(`Could not resolve Roblox user \`${rawUser}\`.`);
      }

      const { error } = await supabase.from("banned_users").upsert(
        {
          roblox_user_id: robloxId,
          roblox_username: rawUser,
          reason,
          allow_with_license: allowWithLicense,
          banned_by_discord_id: interaction.user.id,
        },
        { onConflict: "roblox_user_id" }
      );

      if (error) {
        return interaction.editReply(`Failed to ban user: ${error.message}`);
      }

      return interaction.editReply(
        `Banned \`${robloxId}\` (allow with license: **${allowWithLicense ? "Yes" : "No"}**).`
      );
    }

    if (interaction.commandName === "unban") {
      await interaction.deferReply({ ephemeral: true });
      const rawUser = interaction.options.getString("roblox_user", true);
      const robloxId = await resolveRobloxUserId(rawUser);

      if (!robloxId) {
        return interaction.editReply(`Could not resolve Roblox user \`${rawUser}\`.`);
      }

      const { error } = await supabase
        .from("banned_users")
        .delete()
        .eq("roblox_user_id", robloxId);

      if (error) {
        return interaction.editReply(`Failed to unban user: ${error.message}`);
      }

      return interaction.editReply(`Unbanned Roblox user \`${robloxId}\`.`);
    }

    if (interaction.commandName === "lookup-add") {
      await interaction.deferReply({ ephemeral: true });
      const targetUser = interaction.options.getUser("user", true);
      const notes = interaction.options.getString("notes") || "";

      const { data: upsertedRow, error } = await supabase
        .from("discord_user_lookup")
        .upsert(
          {
            discord_user_id: targetUser.id,
            notes,
          },
          { onConflict: "discord_user_id" }
        )
        .select("discord_user_id, roblox_user_id, roblox_username, lookup_status, notes")
        .single();

      if (error) {
        return interaction.editReply(`Failed to add user to lookup table: ${error.message}`);
      }

      const isLinked = upsertedRow?.lookup_status === "linked" && upsertedRow?.roblox_user_id;
      const embed = new EmbedBuilder()
        .setTitle("Discord User Lookup Updated")
        .setColor(isLinked ? 0x22c55e : 0xf59e0b)
        .addFields(
          { name: "Discord User", value: `<@${targetUser.id}> (\`${targetUser.id}\`)`, inline: true },
          {
            name: "Status",
            value: isLinked ? "Linked" : `Unlinked (\`${upsertedRow?.lookup_status || "unlinked"}\`)`,
            inline: true,
          },
          {
            name: "Roblox Account",
            value: isLinked
              ? `${upsertedRow.roblox_username || "Unknown"} (\`${upsertedRow.roblox_user_id}\`)`
              : "Not linked yet (user must run `/link`)",
            inline: false,
          }
        )
        .setTimestamp()
        .setFooter({ text: "Green Assets Licence System" });

      if (notes) {
        embed.addFields({ name: "Notes", value: notes, inline: false });
      }

      return interaction.editReply({ embeds: [embed] });
    }
  } catch (err) {
    await sendOwnerErrorDm(`interaction:${interaction.commandName}`, err);
    if (interaction.deferred || interaction.replied) {
      await interaction
        .editReply("An unexpected error occurred while running that command.")
        .catch(() => {});
    }
  }
});

client.once("ready", async () => {
  discordReady = true;
  console.log(`[Discord] Logged in as ${client.user.tag}`);
  await flushPendingErrorAlerts();

  if (DISCORD_TOKEN && CLIENT_ID) {
    try {
      const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
      await rest.put(Routes.applicationCommands(CLIENT_ID), {
        body: slashCommands.map((c) => c.toJSON()),
      });
      console.log("[Discord] Slash commands registered.");
    } catch (err) {
      await sendOwnerErrorDm("registerSlashCommands", err);
    }
  }
});

app.listen(PORT, () => {
  console.log(`[HTTP] Server listening on port ${PORT}`);
});

if (DISCORD_TOKEN) {
  client.login(DISCORD_TOKEN).catch((err) => {
    console.error("[Discord] Failed to login:", err?.message || err);
  });
} else {
  console.warn("[Discord] Skipping client.login because DISCORD_TOKEN is not set.");
}
