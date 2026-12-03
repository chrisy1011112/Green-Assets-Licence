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

// --- Unique Store & Product ID Helpers ---
function generateStoreId() {
  return `st_${crypto.randomBytes(4).toString("hex")}`; // e.g. st_4f9a12c8
}

function generateProductIdForStore(storeId) {
  const cleanStore = String(storeId || "").trim() || "st_default";
  const rand = crypto.randomBytes(4).toString("hex");
  return `${cleanStore}_prd_${rand}`; // e.g. st_4f9a12c8_prd_9b3e71d0
}

function extractStoreIdFromProductId(productId, fallbackStoreId = "") {
  const match = /^(st_[a-f0-9]{8})_prd_[a-f0-9]{8}$/i.exec(String(productId || "").trim());
  if (match) return match[1].toLowerCase();
  return String(fallbackStoreId || "").trim();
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

async function getOrCreateStoreForGuild(guildId, guildName = "") {
  const cleanGuild = String(guildId || "").trim();
  if (!cleanGuild) return null;

  if (/^st_[a-f0-9]{8}$/i.test(cleanGuild)) {
    const { data: byStore } = await supabase
      .from("stores")
      .select("store_id, guild_id, store_name")
      .eq("store_id", cleanGuild.toLowerCase())
      .maybeSingle();
    if (byStore) return byStore;
  }

  const { data: existing } = await supabase
    .from("stores")
    .select("store_id, guild_id, store_name")
    .eq("guild_id", cleanGuild)
    .maybeSingle();

  if (existing) {
    if (guildName && existing.store_name !== guildName) {
      await supabase
        .from("stores")
        .update({ store_name: guildName })
        .eq("store_id", existing.store_id);
      existing.store_name = guildName;
    }
    return existing;
  }

  const botGuild = client?.guilds?.cache?.get(cleanGuild);
  const resolvedName = guildName || botGuild?.name || `Store ${cleanGuild.slice(-4)}`;
  const newStoreId = generateStoreId();

  const { data: inserted, error } = await supabase
    .from("stores")
    .insert({
      store_id: newStoreId,
      guild_id: cleanGuild,
      store_name: resolvedName,
    })
    .select("store_id, guild_id, store_name")
    .single();

  if (error) {
    const { data: retry } = await supabase
      .from("stores")
      .select("store_id, guild_id, store_name")
      .eq("guild_id", cleanGuild)
      .maybeSingle();
    return retry || null;
  }

  return inserted;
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
        for (const [pid, val] of Object.entries(json.products)) {
          const paths = normalizeStoragePaths(val?.storage_paths, val?.storage_path);
          combined[pid] = {
            ...val,
            product_id: pid,
            store_id: extractStoreIdFromProductId(pid, val?.store_id),
            storage_path: paths[0] || val?.storage_path || "",
            storage_paths: paths,
          };
        }
      }
    }
  } catch (err) {
    await sendOwnerErrorDm("getMergedCatalogMap:github", err);
  }

  const { data: dbRows, error } = await supabase
    .from("products")
    .select("product_id, store_id, name, price_robux, storage_path, storage_paths, description, guild_id");

  if (!error && Array.isArray(dbRows)) {
    for (const row of dbRows) {
      const existing = combined[row.product_id] || {};
      const paths = normalizeStoragePaths(
        row.storage_paths || existing.storage_paths,
        row.storage_path || existing.storage_path
      );
      const resolvedStoreId =
        row.store_id || extractStoreIdFromProductId(row.product_id, existing.store_id);

      combined[row.product_id] = {
        ...existing,
        product_id: row.product_id,
        store_id: resolvedStoreId,
        name: row.name,
        price_robux: row.price_robux,
        storage_path: paths[0] || row.storage_path || "",
        storage_paths: paths,
        description: row.description || "",
        guild_id: row.guild_id || null,
      };
    }
  } else if (error) {
    // Fallback if storage_paths column does not exist yet on products table
    const { data: fallbackRows } = await supabase
      .from("products")
      .select("product_id, store_id, name, price_robux, storage_path, description, guild_id");

    if (Array.isArray(fallbackRows)) {
      for (const row of fallbackRows) {
        const existing = combined[row.product_id] || {};
        const paths = normalizeStoragePaths(
          existing.storage_paths,
          row.storage_path || existing.storage_path
        );
        const resolvedStoreId =
          row.store_id || extractStoreIdFromProductId(row.product_id, existing.store_id);

        combined[row.product_id] = {
          ...existing,
          product_id: row.product_id,
          store_id: resolvedStoreId,
          name: row.name,
          price_robux: row.price_robux,
          storage_path: paths[0] || row.storage_path || "",
          storage_paths: paths,
          description: row.description || "",
          guild_id: row.guild_id || null,
        };
      }
    }
  }

  return combined;
}

async function fetchProductMetadata(productId, productInfo) {
  let dbEntry = null;
  try {
    const { data, error } = await supabase
      .from("products")
      .select("product_id, store_id, name, price_robux, storage_path, storage_paths, description, guild_id")
      .eq("product_id", String(productId))
      .maybeSingle();

    if (!error && data) {
      dbEntry = data;
    } else if (error) {
      const { data: fb } = await supabase
        .from("products")
        .select("product_id, store_id, name, price_robux, storage_path, description, guild_id")
        .eq("product_id", String(productId))
        .maybeSingle();
      if (fb) dbEntry = fb;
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

  const storagePaths = normalizeStoragePaths(
    merged.storage_paths,
    merged.storage_path || merged.download_url || merged.file_url || merged.asset_url || ""
  );
  const primaryPath = storagePaths[0] || "";

  return {
    product_id: String(productId),
    store_id: merged.store_id || extractStoreIdFromProductId(productId),
    name: merged.name || productId,
    price_robux: typeof merged.price_robux === "number" ? merged.price_robux : undefined,
    file_path: storagePaths.length > 0 ? storagePaths.join(", ") : merged.file_path || "",
    storage_path: primaryPath,
    storage_paths: storagePaths,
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

async function upsertProductRecord(payload) {
  const { error } = await supabase.from("products").upsert(payload, { onConflict: "product_id" });
  if (!error) return { error: null };

  // Fallback if storage_paths / store_id columns haven't been added yet
  const fallbackPayload = {
    product_id: payload.product_id,
    name: payload.name,
    price_robux: payload.price_robux,
    storage_path: payload.storage_path,
    description: payload.description,
    guild_id: payload.guild_id,
    updated_by_roblox_id: payload.updated_by_roblox_id,
    updated_at: payload.updated_at,
  };
  const { error: fbErr } = await supabase
    .from("products")
    .upsert(fallbackPayload, { onConflict: "product_id" });
  return { error: fbErr };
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

  const storeList = [];
  const seenStoreIds = new Set();
  for (const g of adminGuilds) {
    const store = await getOrCreateStoreForGuild(g.id, g.name);
    if (store && !seenStoreIds.has(store.store_id)) {
      seenStoreIds.add(store.store_id);
      storeList.push(store);
    }
  }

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
    const paths = normalizeStoragePaths(
      meta.storage_paths,
      meta.storage_path || meta.file_path || meta.download_url || ""
    );
    const files = paths.map((p, idx) => ({
      index: idx,
      path: p,
      label: p.split("/").pop() || `File ${idx + 1}`,
    }));
    ownedProducts.push({
      product_id: pid,
      store_id: meta.store_id || extractStoreIdFromProductId(pid),
      name: meta.name || pid,
      description: meta.description || "",
      image_url: meta.image_url || meta.banner_url || "",
      price_robux: typeof meta.price_robux === "number" ? meta.price_robux : 0,
      has_file: files.length > 0,
      files,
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
    stores: storeList,
    catalog: adminGuilds.length > 0 ? catalogMap : undefined,
  });
});

// Buyer-only download endpoint: verifies Discord session + Roblox link + owned license in DB
app.post("/api/portal/download/:productId", requirePortalSession, async (req, res) => {
  const productId = String(req.params.productId || "").trim();
  if (!productId) {
    return res.status(400).json({ ok: false, detail: "Invalid product ID." });
  }

  const rawIdx = req.body?.file_index ?? req.query?.file_index ?? 0;
  const fileIndex = Math.max(0, Number(rawIdx) || 0);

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
  const chosenPath = meta.storage_paths?.[fileIndex] || meta.storage_path || "";
  if (!chosenPath) {
    return res.status(404).json({
      ok: false,
      detail: "No downloadable file is configured for this product yet.",
    });
  }

  const signedUrl = await resolveStorageDownloadUrl(chosenPath);
  if (!signedUrl) {
    return res.status(500).json({
      ok: false,
      detail: "Failed to generate secure download URL.",
    });
  }

  return res.json({
    ok: true,
    download_url: signedUrl,
    file_name: chosenPath.split("/").pop() || `${productId}.rbxm`,
  });
});

// Admin-only Create / Edit Product (auto-assigns unique store_id & product_id)
app.post("/api/portal/admin/products/upsert", requirePortalSession, async (req, res) => {
  const adminGuilds = await getAdminGuildsForDiscordId(req.portalSession.discord_user_id);
  if (adminGuilds.length === 0) {
    return res.status(403).json({ ok: false, detail: "Discord Administrator permission required." });
  }

  const {
    product_id,
    store_id,
    guild_id,
    name,
    price_robux,
    storage_path,
    storage_paths,
    description,
  } = req.body || {};

  const targetGuildId =
    typeof guild_id === "string" && guild_id.trim()
      ? guild_id.trim()
      : adminGuilds[0]?.id || "";

  const store = await getOrCreateStoreForGuild(store_id || targetGuildId);
  if (!store) {
    return res.status(400).json({ ok: false, detail: "Could not resolve or create Store ID." });
  }

  const cleanExistingId = String(product_id || "").trim();
  const uniqueProductId = cleanExistingId || generateProductIdForStore(store.store_id);
  const existing = cleanExistingId ? await fetchProductMetadata(cleanExistingId, null) : {};

  const hasExplicitFiles =
    Array.isArray(storage_paths) ||
    (typeof storage_paths === "string" && storage_paths.trim().length > 0) ||
    (typeof storage_path === "string" && storage_path.trim().length > 0);

  const nextPaths = hasExplicitFiles
    ? normalizeStoragePaths(storage_paths, storage_path)
    : existing.storage_paths || [];

  const primaryPath = nextPaths[0] || "";
  const prevJoined = (existing.storage_paths || []).join("|");
  const nextJoined = nextPaths.join("|");
  const fileChanged = Boolean(cleanExistingId) && nextPaths.length > 0 && nextJoined !== prevJoined;

  const linked = await resolveRobloxForDiscord(req.portalSession.discord_user_id);

  const payload = {
    product_id: uniqueProductId,
    store_id: store.store_id,
    guild_id: store.guild_id,
    name: typeof name === "string" && name.trim() ? name.trim() : existing.name || uniqueProductId,
    price_robux:
      typeof price_robux === "number" && Number.isFinite(price_robux)
        ? Math.max(0, Math.floor(price_robux))
        : existing.price_robux ?? 0,
    storage_path: primaryPath,
    storage_paths: nextPaths,
    description: typeof description === "string" ? description.trim() : existing.description || "",
    updated_by_roblox_id: linked?.roblox_user_id || null,
    updated_at: new Date().toISOString(),
  };

  const { error } = await upsertProductRecord(payload);
  if (error) {
    await sendOwnerErrorDm("portal:admin:upsert", error.message);
    return res.status(500).json({ ok: false, detail: error.message });
  }

  let notifyStats = { notified: 0, totalOwners: 0 };
  if (fileChanged) {
    notifyStats = await notifyProductOwnersOfUpdate(
      uniqueProductId,
      { ...payload, storage_path: primaryPath, file_path: nextPaths.join(", ") },
      "updated asset files"
    );
  }

  return res.json({
    ok: true,
    store,
    product: payload,
    notifyStats,
  });
});

app.post("/api/portal/admin/grant", requirePortalSession, async (req, res) => {
  const adminGuilds = await getAdminGuildsForDiscordId(req.portalSession.discord_user_id);
  if (adminGuilds.length === 0) {
    return res.status(403).json({ ok: false, detail: "Discord Administrator permission required." });
  }

  const rawUser = String(req.body?.roblox_user || "").trim();
  const rawProduct = String(req.body?.product_id || "").trim();
  const storeId = String(req.body?.store_id || "").trim();
  if (!rawUser || !rawProduct) {
    return res.status(400).json({ ok: false, detail: "Roblox user and Product are required." });
  }

  const catalog = await getMergedCatalogMap();
  let productId = rawProduct;
  if (!catalog[productId]) {
    const match = Object.values(catalog).find(
      (p) =>
        (!storeId || p.store_id === storeId) &&
        (p.product_id === rawProduct || p.name?.toLowerCase() === rawProduct.toLowerCase())
    );
    if (match) productId = match.product_id;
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

  return res.json({
    ok: true,
    roblox_user_id: robloxId,
    product_id: productId,
    dmSent: dmRes.dmSent,
  });
});

app.post("/api/portal/admin/revoke", requirePortalSession, async (req, res) => {
  const adminGuilds = await getAdminGuildsForDiscordId(req.portalSession.discord_user_id);
  if (adminGuilds.length === 0) {
    return res.status(403).json({ ok: false, detail: "Discord Administrator permission required." });
  }

  const rawUser = String(req.body?.roblox_user || "").trim();
  const rawProduct = String(req.body?.product_id || "").trim();
  const storeId = String(req.body?.store_id || "").trim();
  if (!rawUser || !rawProduct) {
    return res.status(400).json({ ok: false, detail: "Roblox user and Product are required." });
  }

  const catalog = await getMergedCatalogMap();
  let productId = rawProduct;
  if (!catalog[productId]) {
    const match = Object.values(catalog).find(
      (p) =>
        (!storeId || p.store_id === storeId) &&
        (p.product_id === rawProduct || p.name?.toLowerCase() === rawProduct.toLowerCase())
    );
    if (match) productId = match.product_id;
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

  return res.json({
    ok: true,
    roblox_user_id: robloxId,
    product_id: productId,
    dmSent: dmRes.dmSent,
  });
});

// --- Buyer & Admin Web UI (/dashboard) ---
app.get("/dashboard", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Green Assets — Products</title>
  <style>
    :root {
      --bg: #07090e;
      --sidebar: #0e121b;
      --topbar: #0c1018;
      --card: #121722;
      --card-thumb: #090c12;
      --border: #1d2534;
      --border-light: #293346;
      --text: #f3f6fc;
      --muted: #8a96ab;
      --section-label: #58647a;
      --green: #1ea34a;
      --green-hover: #188a3d;
      --green-divider: rgba(0, 0, 0, 0.24);
      --slate: #2b3343;
      --slate-hover: #364054;
      --nav-active: #192234;
      --accent-blue: #2563eb;
    }
    * { box-sizing: border-box; font-family: 'Inter', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    body { margin: 0; background: var(--bg); color: var(--text); display: flex; min-height: 100vh; overflow-x: hidden; }

    /* Left Sidebar */
    .sidebar {
      width: 224px;
      flex-shrink: 0;
      background: var(--sidebar);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 18px 12px 14px;
      user-select: none;
    }
    .brand {
      display: flex;
      align-items: baseline;
      gap: 3px;
      padding: 2px 10px 22px;
      font-size: 21px;
      letter-spacing: -0.03em;
    }
    .brand-light { font-weight: 400; color: #dbe4f3; }
    .brand-bold { font-weight: 800; color: #22c55e; }

    .nav-group { display: flex; flex-direction: column; gap: 3px; }
    .nav-label {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.08em;
      color: var(--section-label);
      padding: 18px 10px 6px;
      text-transform: uppercase;
    }
    .nav-item {
      width: 100%;
      border: 0;
      background: transparent;
      color: var(--muted);
      display: flex;
      align-items: center;
      gap: 11px;
      padding: 9px 11px;
      border-radius: 7px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      text-align: left;
      text-decoration: none;
      transition: background 0.12s ease, color 0.12s ease;
    }
    .nav-item svg { width: 16px; height: 16px; flex-shrink: 0; opacity: 0.8; }
    .nav-item:hover { background: rgba(255, 255, 255, 0.04); color: var(--text); }
    .nav-item.active { background: var(--nav-active); color: #ffffff; font-weight: 600; }
    .nav-item.active svg { opacity: 1; color: #60a5fa; }

    .sidebar-bottom {
      padding-top: 12px;
      font-size: 12px;
      color: var(--muted);
    }
    .bottom-handle {
      font-weight: 700;
      color: #cbd5e1;
      padding: 0 8px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Main Workspace */
    .workspace { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    .topbar {
      height: 54px;
      background: var(--topbar);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 26px;
      gap: 12px;
    }
    .topbar-left {
      display: flex;
      align-items: center;
      gap: 9px;
      font-size: 15px;
      font-weight: 600;
      color: var(--text);
    }
    .topbar-icon-btn {
      background: transparent;
      border: 0;
      color: var(--muted);
      cursor: pointer;
      padding: 4px;
      display: inline-flex;
      align-items: center;
      border-radius: 5px;
    }
    .topbar-icon-btn:hover { color: var(--text); background: rgba(255,255,255,0.05); }

    .user-menu-wrap { position: relative; }
    .user-trigger {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      background: transparent;
      border: 0;
      color: var(--text);
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      padding: 5px 8px;
      border-radius: 7px;
    }
    .user-trigger:hover { background: rgba(255,255,255,0.05); }
    .user-trigger img { width: 26px; height: 26px; border-radius: 50%; object-fit: cover; border: 1px solid var(--border-light); }
    .user-dropdown {
      position: absolute;
      right: 0;
      top: calc(100% + 6px);
      width: 210px;
      background: var(--card);
      border: 1px solid var(--border-light);
      border-radius: 8px;
      padding: 6px;
      box-shadow: 0 12px 28px rgba(0,0,0,0.55);
      display: none;
      z-index: 50;
    }
    .user-dropdown.open { display: block; }
    .drop-meta { padding: 6px 8px 8px; border-bottom: 1px solid var(--border); margin-bottom: 4px; font-size: 11px; color: var(--muted); }
    .drop-btn {
      width: 100%; border: 0; background: transparent; color: var(--text);
      text-align: left; padding: 7px 8px; border-radius: 5px; font-size: 12px; cursor: pointer;
    }
    .drop-btn:hover { background: rgba(255,255,255,0.06); }

    /* Content Area */
    .stage {
      padding: 28px 36px 48px;
      max-width: 1380px;
      width: 100%;
      margin: 0 auto;
    }

    .login-banner {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 18px;
      margin-bottom: 22px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      font-size: 13px;
      color: var(--muted);
    }

    /* 4-Column Product Grid */
    .grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 20px;
    }
    @media (max-width: 1160px) { .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 680px) {
      .grid { grid-template-columns: 1fr; }
      .sidebar { display: none; }
      .stage { padding: 18px; }
    }

    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      transition: border-color 0.15s ease, transform 0.15s ease;
    }
    .card:hover { border-color: var(--border-light); }

    .card-media {
      height: 126px;
      background: var(--card-thumb);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
      overflow: hidden;
    }
    .card-media img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .media-fallback {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 6px;
      color: #e2e8f0;
    }
    .media-fallback svg { width: 44px; height: 44px; color: #f8fafc; }

    .card-content {
      padding: 14px 16px 16px;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 13px;
    }
    .card-name {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      color: var(--text);
      letter-spacing: -0.01em;
    }

    .card-actions {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      width: 100%;
      position: relative;
    }

    /* Split Green Download Button */
    .split-dl {
      display: inline-flex;
      align-items: stretch;
      border-radius: 6px;
      overflow: visible;
      position: relative;
      flex: 1;
      max-width: 185px;
    }
    .split-dl.wide { max-width: 215px; }
    .dl-main {
      flex: 1;
      border: 0;
      background: var(--green);
      color: #ffffff;
      font-size: 12.5px;
      font-weight: 600;
      padding: 8px 14px;
      border-radius: 6px 0 0 6px;
      cursor: pointer;
      transition: background 0.12s ease;
    }
    .dl-main.solo { border-radius: 6px; }
    .dl-main:hover:not(:disabled) { background: var(--green-hover); }
    .dl-main:disabled { opacity: 0.45; cursor: not-allowed; }

    .dl-caret {
      border: 0;
      border-left: 1px solid var(--green-divider);
      background: var(--green);
      color: #ffffff;
      padding: 0 9px;
      border-radius: 0 6px 6px 0;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background 0.12s ease;
    }
    .dl-caret:hover:not(:disabled) { background: var(--green-hover); }
    .dl-caret:disabled { opacity: 0.45; cursor: not-allowed; }

    .dl-menu {
      position: absolute;
      top: calc(100% + 5px);
      left: 0;
      right: 0;
      background: #171e2c;
      border: 1px solid var(--border-light);
      border-radius: 7px;
      padding: 4px;
      box-shadow: 0 10px 24px rgba(0,0,0,0.55);
      display: none;
      z-index: 30;
      text-align: left;
    }
    .dl-menu.open { display: block; }
    .dl-menu button {
      width: 100%;
      border: 0;
      background: transparent;
      color: var(--text);
      font-size: 12px;
      padding: 7px 9px;
      border-radius: 5px;
      cursor: pointer;
      text-align: left;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .dl-menu button:hover { background: rgba(255,255,255,0.07); }

    /* Slate Edit Button */
    .btn-edit {
      border: 0;
      background: var(--slate);
      color: #e2e8f0;
      font-size: 12.5px;
      font-weight: 600;
      padding: 8px 18px;
      border-radius: 6px;
      cursor: pointer;
      transition: background 0.12s ease;
    }
    .btn-edit:hover { background: var(--slate-hover); }
    .btn-edit.wide { min-width: 112px; }

    .btn-login {
      border: 0;
      background: var(--accent-blue);
      color: #fff;
      font-size: 13px;
      font-weight: 600;
      padding: 8px 15px;
      border-radius: 7px;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      cursor: pointer;
    }

    /* Dashed "Curious for more?" Card */
    .curious-card {
      background: transparent;
      border: 1.5px dashed #242d3e;
      border-radius: 10px;
      min-height: 222px;
      padding: 20px 18px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      gap: 7px;
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .curious-card:hover { border-color: #384661; background: rgba(255,255,255,0.015); }
    .curious-icon { color: #94a3b8; margin-bottom: 2px; }
    .curious-title { font-size: 14.5px; font-weight: 700; color: var(--text); }
    .curious-sub { font-size: 11.5px; color: var(--muted); line-height: 1.45; max-width: 215px; }

    /* Secondary Views & Modals */
    .panel-box {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 20px;
      margin-bottom: 16px;
    }
    .panel-box h3 { margin: 0 0 8px; font-size: 16px; }
    .panel-box p { margin: 0; font-size: 13px; color: var(--muted); line-height: 1.5; }

    .backdrop {
      position: fixed; inset: 0; background: rgba(3, 6, 12, 0.76);
      display: none; align-items: center; justify-content: center; z-index: 60; padding: 16px;
    }
    .backdrop.open { display: flex; }
    .modal {
      width: 100%; max-width: 460px; background: var(--card); border: 1px solid var(--border-light);
      border-radius: 10px; padding: 20px;
    }
    .modal h3 { margin: 0 0 14px; font-size: 16px; }
    .field { margin-bottom: 11px; }
    .field label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .field input, .field select {
      width: 100%; background: var(--bg); border: 1px solid var(--border-light);
      border-radius: 6px; padding: 8px 10px; color: var(--text); font-size: 13px;
    }
    .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <!-- Sidebar -->
  <aside class="sidebar">
    <div>
      <div class="brand">
        <span class="brand-light">green</span><span class="brand-bold">ASSETS</span>
      </div>

      <div class="nav-group">
        <button class="nav-item active" data-view="products" onclick="setView('products', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>
          Products
        </button>
        <button class="nav-item" data-view="transfers" onclick="setView('transfers', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
          Transfers
        </button>
        <button class="nav-item" data-view="premium" onclick="setView('premium', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3z"/></svg>
          Premium
        </button>
      </div>

      <div class="nav-label">Management</div>
      <div class="nav-group">
        <button class="nav-item" data-view="support" onclick="setView('support', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="4"/><line x1="4.93" y1="4.93" x2="9.17" y2="9.17"/><line x1="14.83" y1="14.83" x2="19.07" y2="19.07"/><line x1="14.83" y1="9.17" x2="19.07" y2="4.93"/><line x1="4.93" y1="19.07" x2="9.17" y2="14.83"/></svg>
          Support
        </button>
        <button class="nav-item" data-view="settings" onclick="setView('settings', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          Settings
        </button>
      </div>

      <div class="nav-label">Resources</div>
      <div class="nav-group">
        <button class="nav-item" data-view="docs" onclick="setView('docs', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
          Documentation
        </button>
        <a class="nav-item" href="/health" target="_blank">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
          Discord Server
        </a>
      </div>
    </div>

    <div class="sidebar-bottom">
      <div id="sidebarHandle" class="bottom-handle">Not signed in</div>
    </div>
  </aside>

  <!-- Right Workspace -->
  <div class="workspace">
    <header class="topbar">
      <div class="topbar-left">
        <span id="headerTitle">Products</span>
        <button class="topbar-icon-btn" title="Refresh licenses" onclick="loadPortal()">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
        </button>
      </div>

      <div id="topRightArea">
        <a class="btn-login" href="/auth/discord">Login with Discord</a>
      </div>
    </header>

    <main class="stage">
      <div id="guestBanner" class="login-banner hidden">
        <span>Sign in with your linked Discord account to download products you own.</span>
        <a class="btn-login" href="/auth/discord">Login with Discord</a>
      </div>

      <!-- Products View -->
      <section id="view-products">
        <div id="productGrid" class="grid"></div>
      </section>

      <!-- Transfers View -->
      <section id="view-transfers" class="hidden">
        <div class="panel-box">
          <h3>License Transfers & Account Link</h3>
          <p id="transferInfo">Licenses are bound to your linked Roblox account. Run <code>/link &lt;roblox_username&gt;</code> in Discord to link or update your account.</p>
        </div>
      </section>

      <!-- Premium View -->
      <section id="view-premium" class="hidden">
        <div class="panel-box">
          <h3>Green Assets Licensing</h3>
          <p>Owned assets automatically unlock green <strong>Download</strong> buttons on your Products dashboard and send one-time download links to your Discord DMs whenever an asset file is updated.</p>
        </div>
      </section>

      <!-- Support View -->
      <section id="view-support" class="hidden">
        <div class="panel-box">
          <h3>Need Help or Have a Revoked License?</h3>
          <p>If a product was revoked from your account or a download file is missing, open a support ticket in our Discord server or run <code>/licenses</code> to check your active licenses.</p>
        </div>
      </section>

      <!-- Settings / Admin View -->
      <section id="view-settings" class="hidden">
        <div class="panel-box">
          <h3>Account Settings</h3>
          <p id="settingsAccountText">Sign in with Discord to view your linked Roblox account.</p>
        </div>

        <div id="adminToolsBox" class="panel-box hidden">
          <h3>Admin License & Catalog Controls</h3>
          <p style="margin-bottom:14px;">Each store receives its own unique Store ID (<code>st_...</code>) and each product receives a unique Product ID (<code>st_..._prd_...</code>).</p>
          <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:16px;">
            <button class="btn-login" onclick="openNewProductModal()">+ Create New Product</button>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin-bottom:10px;">
            <div class="field" style="margin:0;">
              <label>Store</label>
              <select id="admGuild" onchange="refreshGrantProductDropdown()"></select>
            </div>
            <div class="field" style="margin:0;">
              <label>Roblox Username or User ID</label>
              <input id="admUser" placeholder="chrisy1011121314" />
            </div>
            <div class="field" style="margin:0;">
              <label>Product</label>
              <select id="admProd"></select>
            </div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="dl-main solo" style="max-width:150px;" onclick="adminGrant()">Grant License</button>
            <button class="btn-edit" onclick="adminRevoke()">Revoke License</button>
          </div>
          <div id="admActionMsg" style="margin-top:8px;font-size:12px;color:#86efac;"></div>
        </div>
      </section>

      <!-- Documentation View -->
      <section id="view-docs" class="hidden">
        <div class="panel-box">
          <h3>Quick Setup & Commands</h3>
          <p><code>/link &lt;roblox_user&gt;</code> — Link your Discord to Roblox.<br /><code>/licenses</code> — View your active product licenses.<br />Click <strong>Download</strong> on any owned card in <strong>Products</strong> to download the latest file.</p>
        </div>
      </section>
    </main>
  </div>

  <!-- Edit / Create Product Modal -->
  <div id="editModal" class="backdrop">
    <div class="modal">
      <h3 id="modalTitle">New Product</h3>
      <div class="field">
        <label>Store (Unique Store ID)</label>
        <select id="fStore"></select>
      </div>
      <div class="field">
        <label>Unique Product ID (Auto-Generated)</label>
        <input id="fProdId" readonly placeholder="Auto-generated on save (st_..._prd_...)" style="opacity:0.75;" />
      </div>
      <div class="field"><label>Product Name</label><input id="fName" placeholder="CafePOS" /></div>
      <div class="field"><label>Price (Robux)</label><input id="fPrice" type="number" value="0" /></div>
      <div class="field"><label>Storage File Paths (comma or newline separated; updating DMs all owners)</label><input id="fFile" placeholder="model.rbxm, config.luau" /></div>
      <div class="field"><label>Description</label><input id="fDesc" /></div>
      <div id="fStatus" style="font-size:12px;color:#94a3b8;"></div>
      <div class="modal-actions">
        <button class="btn-edit" onclick="closeEditModal()">Cancel</button>
        <button class="dl-main solo" onclick="saveProductModal()">Save Product</button>
      </div>
    </div>
  </div>

  <script>
    let portal = null;

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.split-dl')) {
        document.querySelectorAll('.dl-menu').forEach(m => m.classList.remove('open'));
      }
      if (!e.target.closest('.user-menu-wrap')) {
        const ud = document.getElementById('userDropdown');
        if (ud) ud.classList.remove('open');
      }
    });

    function setView(viewName, btn) {
      document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
      if (btn) btn.classList.add('active');
      const labels = {
        products: 'Products',
        transfers: 'Transfers',
        premium: 'Premium',
        support: 'Support',
        settings: 'Settings',
        docs: 'Documentation'
      };
      document.getElementById('headerTitle').textContent = labels[viewName] || 'Products';
      ['products', 'transfers', 'premium', 'support', 'settings', 'docs'].forEach(v => {
        const sec = document.getElementById('view-' + v);
        if (sec) sec.classList.toggle('hidden', v !== viewName);
      });
    }

    function populateStoreSelect(selectEl, selectedStoreId) {
      const stores = portal?.stores || [];
      selectEl.innerHTML = stores.map(s =>
        '<option value="' + esc(s.store_id) + '">' + esc(s.store_name || s.guild_id) + ' (' + esc(s.store_id) + ')</option>'
      ).join('');
      if (selectedStoreId && [...selectEl.options].some(o => o.value === selectedStoreId)) {
        selectEl.value = selectedStoreId;
      }
    }

    function refreshGrantProductDropdown() {
      const storeId = document.getElementById('admGuild').value;
      const prodSelect = document.getElementById('admProd');
      const allProducts = Object.values(portal?.catalog || {});
      const filtered = storeId ? allProducts.filter(p => p.store_id === storeId) : allProducts;
      prodSelect.innerHTML = filtered.length > 0
        ? filtered.map(p =>
            '<option value="' + esc(p.product_id) + '">' + esc(p.name) + ' (' + esc(p.product_id) + ')</option>'
          ).join('')
        : '<option value="">No products in this store yet</option>';
    }

    async function loadPortal() {
      const resp = await fetch('/api/portal/me');
      portal = await resp.json();

      const topRight = document.getElementById('topRightArea');
      const sidebarHandle = document.getElementById('sidebarHandle');
      const guestBanner = document.getElementById('guestBanner');

      if (!portal.authenticated) {
        topRight.innerHTML = '<a class="btn-login" href="/auth/discord">Login with Discord</a>';
        sidebarHandle.textContent = 'Not signed in';
        guestBanner.classList.remove('hidden');
        document.getElementById('adminToolsBox').classList.add('hidden');
        renderGrid([], {}, false);
        return;
      }

      guestBanner.classList.add('hidden');
      const displayHandle = portal.linked?.roblox_username || portal.user.username;
      sidebarHandle.textContent = displayHandle;

      topRight.innerHTML =
        '<div class="user-menu-wrap">' +
          '<button class="user-trigger" onclick="toggleUserDropdown()">' +
            '<img src="' + portal.user.avatar_url + '" />' +
            '<span>' + esc(displayHandle) + '</span>' +
            '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>' +
          '</button>' +
          '<div id="userDropdown" class="user-dropdown">' +
            '<div class="drop-meta">' +
              (portal.linked ? ('Roblox ID: ' + portal.linked.roblox_user_id) : 'Not linked (/link in Discord)') +
            '</div>' +
            '<button class="drop-btn" onclick="setView(\\'settings\\', document.querySelector(\\'[data-view=settings]\\'))">Settings</button>' +
            '<button class="drop-btn" onclick="logout()">Logout</button>' +
          '</div>' +
        '</div>';

      document.getElementById('settingsAccountText').innerHTML = portal.linked
        ? ('Signed in as <strong>' + esc(portal.user.username) + '</strong> • Linked Roblox ID: <code>' + portal.linked.roblox_user_id + '</code>')
        : ('Signed in as <strong>' + esc(portal.user.username) + '</strong> • Run <code>/link</code> in Discord to link your Roblox account.');

      document.getElementById('adminToolsBox').classList.toggle('hidden', !portal.isAdmin);
      if (portal.isAdmin) {
        const prevGuild = document.getElementById('admGuild').value;
        populateStoreSelect(document.getElementById('admGuild'), prevGuild || portal.stores?.[0]?.store_id || '');
        refreshGrantProductDropdown();
      }

      const ownedMap = {};
      for (const item of (portal.ownedProducts || [])) {
        ownedMap[item.product_id] = item;
      }

      const itemsMap = {};
      for (const item of (portal.ownedProducts || [])) {
        itemsMap[item.product_id] = {
          id: item.product_id,
          name: item.name || item.product_id,
          image_url: item.image_url || '',
          has_file: item.has_file,
          files: item.files || [],
          owned: true,
        };
      }

      if (portal.isAdmin && portal.catalog) {
        for (const [pid, meta] of Object.entries(portal.catalog)) {
          const prev = itemsMap[pid] || {};
          const rawList = Array.isArray(meta.storage_paths) && meta.storage_paths.length > 0
            ? meta.storage_paths
            : (meta.storage_path ? [meta.storage_path] : []);
          const files = prev.files && prev.files.length > 0
            ? prev.files
            : rawList.map((p, idx) => ({
                index: idx,
                path: p,
                label: p.split('/').pop() || ('File ' + (idx + 1))
              }));

          itemsMap[pid] = {
            id: pid,
            name: meta.name || prev.name || pid,
            image_url: meta.image_url || meta.banner_url || prev.image_url || '',
            has_file: prev.has_file || files.length > 0,
            files,
            owned: Boolean(ownedMap[pid]),
          };
        }
      }

      renderGrid(Object.values(itemsMap), ownedMap, Boolean(portal.isAdmin));
    }

    function renderGrid(items, ownedMap, isAdmin) {
      const grid = document.getElementById('productGrid');
      grid.innerHTML = '';

      for (const item of items) {
        const isOwned = Boolean(ownedMap[item.id]);
        const card = document.createElement('div');
        card.className = 'card';

        const mediaHtml = item.image_url
          ? '<img src="' + esc(item.image_url) + '" alt="' + esc(item.name) + '" />'
          : '<div class="media-fallback">' +
              '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2L2 7l10 5 10-5-10-5zm0 7.5L4.5 6 12 2.5 19.5 6 12 9.5zm-10 3.5l10 5 10-5v2.5l-10 5-10-5V13zm0 5l10 5 10-5v2.5l-10 5-10-5V18z"/></svg>' +
            '</div>';

        const filesList = Array.isArray(item.files) && item.files.length > 0
          ? item.files
          : (item.has_file ? [{ index: 0, label: 'Download File' }] : []);
        const hasMultipleFiles = filesList.length > 1;

        const menuItemsHtml = filesList
          .map(f =>
            '<button onclick="triggerDownload(\\'' + escAttr(item.id) + '\\', ' + Number(f.index || 0) + ', this)">' +
              esc(f.label) +
            '</button>'
          )
          .join('') +
          '<button onclick="copyProductId(\\'' + escAttr(item.id) + '\\')">Copy Product ID</button>';

        let actionsHtml = '';
        if (isOwned && isAdmin) {
          actionsHtml = hasMultipleFiles
            ? '<div class="split-dl">' +
                '<button class="dl-main" onclick="triggerDownload(\\'' + escAttr(item.id) + '\\', 0, this)">Download</button>' +
                '<button class="dl-caret" onclick="toggleDlMenu(event, \\'' + escAttr(item.id) + '\\')">' +
                  '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>' +
                '</button>' +
                '<div id="dlmenu-' + esc(item.id) + '" class="dl-menu">' + menuItemsHtml + '</div>' +
              '</div>' +
              '<button class="btn-edit" onclick="openEditModal(\\'' + escAttr(item.id) + '\\')">Edit</button>'
            : '<button class="dl-main solo" style="max-width:140px;" ' + (item.has_file ? '' : 'disabled ') +
                'onclick="triggerDownload(\\'' + escAttr(item.id) + '\\', 0, this)">Download</button>' +
              '<button class="btn-edit" onclick="openEditModal(\\'' + escAttr(item.id) + '\\')">Edit</button>';
        } else if (isOwned) {
          actionsHtml = hasMultipleFiles
            ? '<div class="split-dl wide">' +
                '<button class="dl-main" onclick="triggerDownload(\\'' + escAttr(item.id) + '\\', 0, this)">Download</button>' +
                '<button class="dl-caret" onclick="toggleDlMenu(event, \\'' + escAttr(item.id) + '\\')">' +
                  '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>' +
                '</button>' +
                '<div id="dlmenu-' + esc(item.id) + '" class="dl-menu">' + menuItemsHtml + '</div>' +
              '</div>'
            : '<button class="dl-main solo" style="width:100%;max-width:215px;" ' + (item.has_file ? '' : 'disabled ') +
                'onclick="triggerDownload(\\'' + escAttr(item.id) + '\\', 0, this)">Download</button>';
        } else if (isAdmin) {
          actionsHtml =
            '<button class="btn-edit wide" onclick="openEditModal(\\'' + escAttr(item.id) + '\\')">Edit</button>';
        }

        card.innerHTML =
          '<div class="card-media">' + mediaHtml + '</div>' +
          '<div class="card-content">' +
            '<h3 class="card-name">' + esc(item.name) + '</h3>' +
            '<div class="card-actions">' + actionsHtml + '</div>' +
          '</div>';

        grid.appendChild(card);
      }

      const curious = document.createElement('div');
      curious.className = 'curious-card';
      curious.onclick = () => {
        if (isAdmin) openNewProductModal();
        else setView('docs', document.querySelector('[data-view=docs]'));
      };
      curious.innerHTML =
        '<div class="curious-icon">' +
          '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l1.6 4.8L18.5 9.5l-4.9 1.7L12 16l-1.6-4.8L5.5 9.5l4.9-1.7L12 3z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z"/></svg>' +
        '</div>' +
        '<div class="curious-title">Curious for more?</div>' +
        '<div class="curious-sub">' +
          (isAdmin
            ? 'Click here to add a new product to Green Assets or manage existing licenses.'
            : 'Purchase any Green Assets product in-game to unlock instant downloads right here!') +
        '</div>';
      grid.appendChild(curious);
    }

    function toggleUserDropdown() {
      const el = document.getElementById('userDropdown');
      if (el) el.classList.toggle('open');
    }

    function toggleDlMenu(e, productId) {
      e.stopPropagation();
      const target = document.getElementById('dlmenu-' + productId);
      document.querySelectorAll('.dl-menu').forEach(m => {
        if (m !== target) m.classList.remove('open');
      });
      if (target) target.classList.toggle('open');
    }

    function copyProductId(productId) {
      navigator.clipboard?.writeText(productId);
      document.querySelectorAll('.dl-menu').forEach(m => m.classList.remove('open'));
    }

    async function triggerDownload(productId, fileIndex, btn) {
      document.querySelectorAll('.dl-menu').forEach(m => m.classList.remove('open'));
      const orig = btn ? btn.textContent : 'Download';
      if (btn && btn.classList.contains('dl-main')) {
        btn.disabled = true;
        btn.textContent = '...';
      }
      try {
        const resp = await fetch('/api/portal/download/' + encodeURIComponent(productId), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file_index: Number(fileIndex) || 0 })
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) {
          alert(data.detail || 'Access denied: you do not own this product.');
        } else {
          window.location.href = data.download_url;
        }
      } catch (_e) {
        alert('Download request failed.');
      } finally {
        if (btn && btn.classList.contains('dl-main')) {
          btn.disabled = false;
          btn.textContent = orig;
        }
      }
    }

    function openNewProductModal() {
      if (!portal?.isAdmin) return;
      document.getElementById('modalTitle').textContent = 'New Product';
      populateStoreSelect(document.getElementById('fStore'), portal.stores?.[0]?.store_id || '');
      document.getElementById('fProdId').value = '';
      document.getElementById('fName').value = '';
      document.getElementById('fPrice').value = '0';
      document.getElementById('fFile').value = '';
      document.getElementById('fDesc').value = '';
      document.getElementById('fStatus').textContent = '';
      document.getElementById('editModal').classList.add('open');
    }

    function openEditModal(productId) {
      if (!portal?.isAdmin) return;
      const meta = portal.catalog?.[productId] || {};
      const existingPaths = Array.isArray(meta.storage_paths) && meta.storage_paths.length > 0
        ? meta.storage_paths.join(', ')
        : (meta.storage_path || '');
      document.getElementById('modalTitle').textContent = 'Edit ' + (meta.name || productId);
      populateStoreSelect(document.getElementById('fStore'), meta.store_id || portal.stores?.[0]?.store_id || '');
      document.getElementById('fProdId').value = productId;
      document.getElementById('fName').value = meta.name || '';
      document.getElementById('fPrice').value = meta.price_robux ?? 0;
      document.getElementById('fFile').value = existingPaths;
      document.getElementById('fDesc').value = meta.description || '';
      document.getElementById('fStatus').textContent = '';
      document.getElementById('editModal').classList.add('open');
    }

    function closeEditModal() {
      document.getElementById('editModal').classList.remove('open');
    }

    async function saveProductModal() {
      const st = document.getElementById('fStatus');
      st.style.color = '#94a3b8';
      st.textContent = 'Saving...';
      const rawFiles = document.getElementById('fFile').value
        .split(/[\r\n,]+/)
        .map(s => s.trim())
        .filter(Boolean);

      const resp = await fetch('/api/portal/admin/products/upsert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          store_id: document.getElementById('fStore').value.trim(),
          product_id: document.getElementById('fProdId').value.trim(),
          name: document.getElementById('fName').value.trim(),
          price_robux: Number(document.getElementById('fPrice').value) || 0,
          storage_path: rawFiles[0] || '',
          storage_paths: rawFiles,
          description: document.getElementById('fDesc').value.trim(),
        })
      });
      const data = await resp.json();
      if (resp.ok && data.ok) {
        if (data.notifyStats && data.notifyStats.totalOwners > 0) {
          alert('Saved (' + data.product.product_id + ')! Notified ' + data.notifyStats.notified + '/' + data.notifyStats.totalOwners + ' owners via Discord DM.');
        }
        closeEditModal();
        await loadPortal();
      } else {
        st.style.color = '#f87171';
        st.textContent = data.detail || 'Save failed.';
      }
    }

    async function adminGrant() {
      const msg = document.getElementById('admActionMsg');
      msg.style.color = '#94a3b8';
      msg.textContent = 'Granting...';
      const resp = await fetch('/api/portal/admin/grant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          store_id: document.getElementById('admGuild').value.trim(),
          roblox_user: document.getElementById('admUser').value.trim(),
          product_id: document.getElementById('admProd').value.trim(),
        })
      });
      const data = await resp.json();
      msg.style.color = data.ok ? '#86efac' : '#f87171';
      msg.textContent = data.ok
        ? ('Granted ' + data.product_id + ' to ' + data.roblox_user_id + ' (DM sent: ' + (data.dmSent ? 'Yes' : 'No') + ')')
        : (data.detail || 'Error');
      if (data.ok) await loadPortal();
    }

    async function adminRevoke() {
      const msg = document.getElementById('admActionMsg');
      msg.style.color = '#94a3b8';
      msg.textContent = 'Revoking...';
      const resp = await fetch('/api/portal/admin/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          store_id: document.getElementById('admGuild').value.trim(),
          roblox_user: document.getElementById('admUser').value.trim(),
          product_id: document.getElementById('admProd').value.trim(),
        })
      });
      const data = await resp.json();
      msg.style.color = data.ok ? '#86efac' : '#f87171';
      msg.textContent = data.ok
        ? ('Revoked ' + data.product_id + ' from ' + data.roblox_user_id + ' (DM sent: ' + (data.dmSent ? 'Yes' : 'No') + ')')
        : (data.detail || 'Error');
      if (data.ok) await loadPortal();
    }

    async function logout() {
      await fetch('/auth/logout', { method: 'POST' });
      await loadPortal();
    }

    function esc(s) {
      return String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    function escAttr(s) {
      return String(s || '').replace(/['\\\\]/g, '\\\\$&');
    }

    loadPortal();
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
    store_id,
    name,
    price_robux,
    storage_path,
    storage_paths,
    description,
    guild_id,
    staff_roblox_id,
  } = req.body || {};

  const staffId = Number(staff_roblox_id);
  const adminGuilds = staffId ? await getAdminGuildsForRobloxId(staffId) : [];
  if (staffId && adminGuilds.length === 0) {
    return res.status(403).json({
      ok: false,
      detail: "User does not have Administrator permission in any bot server.",
    });
  }

  const targetGuildId =
    typeof guild_id === "string" && guild_id.trim()
      ? guild_id.trim()
      : adminGuilds[0]?.id || "";

  const store = await getOrCreateStoreForGuild(store_id || targetGuildId);
  if (!store) {
    return res.status(400).json({ ok: false, detail: "guild_id or store_id is required" });
  }

  const cleanExistingId = String(product_id || "").trim();
  const uniqueProductId = cleanExistingId || generateProductIdForStore(store.store_id);
  const existing = cleanExistingId ? await fetchProductMetadata(cleanExistingId, null) : {};

  const hasExplicitFiles =
    Array.isArray(storage_paths) ||
    (typeof storage_paths === "string" && storage_paths.trim().length > 0) ||
    (typeof storage_path === "string" && storage_path.trim().length > 0);

  const nextPaths = hasExplicitFiles
    ? normalizeStoragePaths(storage_paths, storage_path)
    : existing.storage_paths || [];

  const primaryPath = nextPaths[0] || "";
  const prevJoined = (existing.storage_paths || []).join("|");
  const nextJoined = nextPaths.join("|");
  const fileChanged = Boolean(cleanExistingId) && nextPaths.length > 0 && nextJoined !== prevJoined;

  const payload = {
    product_id: uniqueProductId,
    store_id: store.store_id,
    guild_id: store.guild_id,
    name: typeof name === "string" && name.trim() ? name.trim() : existing.name || uniqueProductId,
    price_robux:
      typeof price_robux === "number" && Number.isFinite(price_robux)
        ? Math.max(0, Math.floor(price_robux))
        : existing.price_robux ?? 0,
    storage_path: primaryPath,
    storage_paths: nextPaths,
    description: typeof description === "string" ? description.trim() : existing.description || "",
    updated_by_roblox_id: staffId || null,
    updated_at: new Date().toISOString(),
  };

  const { error } = await upsertProductRecord(payload);
  if (error) {
    await sendOwnerErrorDm("POST /products/upsert", error.message);
    return res.status(500).json({ ok: false, detail: error.message });
  }

  let notifyStats = { notified: 0, totalOwners: 0 };
  if (fileChanged) {
    notifyStats = await notifyProductOwnersOfUpdate(
      uniqueProductId,
      { ...payload, storage_path: primaryPath, file_path: nextPaths.join(", ") },
      "updated asset files"
    );
  }

  return res.json({
    ok: true,
    store,
    product: payload,
    notifyStats,
  });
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
