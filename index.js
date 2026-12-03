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

const missingEnv = [];
if (!SUPABASE_URL) missingEnv.push("SUPABASE_URL");
if (!SUPABASE_SERVICE_KEY) missingEnv.push("SUPABASE_SERVICE_KEY");
if (!API_SECRET) missingEnv.push("API_SECRET");
if (!DISCORD_TOKEN) missingEnv.push("DISCORD_TOKEN");
if (!CLIENT_ID) missingEnv.push("CLIENT_ID");
if (!OWNER_DISCORD_ID) missingEnv.push("OWNER_DISCORD_ID");

if (missingEnv.length > 0) {
  console.warn("[Startup] Missing or optional env vars:", missingEnv.join(", "));
}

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

async function resolveDiscordUserIdForRoblox(robloxUserId) {
  const numId = Number(robloxUserId);
  if (!numId) return null;

  const { data: lookupRow, error: lookupErr } = await supabase
    .from("discord_user_lookup")
    .select("discord_user_id")
    .eq("roblox_user_id", numId)
    .not("discord_user_id", "is", null)
    .maybeSingle();

  if (lookupErr) {
    await sendOwnerErrorDm("resolveDiscordUserIdForRoblox:lookup", lookupErr.message);
  } else if (lookupRow?.discord_user_id) {
    return String(lookupRow.discord_user_id);
  }

  const { data: linkRow, error: linkErr } = await supabase
    .from("linked_accounts")
    .select("discord_user_id")
    .eq("roblox_user_id", numId)
    .maybeSingle();

  if (linkErr) {
    await sendOwnerErrorDm("resolveDiscordUserIdForRoblox:linked", linkErr.message);
    return null;
  }

  return linkRow?.discord_user_id ? String(linkRow.discord_user_id) : null;
}

async function getAdminGuildsForRobloxId(robloxUserId) {
  const numId = Number(robloxUserId);
  if (!numId || !discordReady || !client?.isReady()) {
    return [];
  }

  const discordUserId = await resolveDiscordUserIdForRoblox(numId);
  if (!discordUserId) {
    return [];
  }

  const adminGuilds = [];

  for (const guild of client.guilds.cache.values()) {
    try {
      const member = await guild.members.fetch(discordUserId);
      if (member && member.permissions.has(PermissionFlagsBits.Administrator)) {
        adminGuilds.push({
          id: guild.id,
          name: guild.name,
        });
      }
    } catch (_err) {
      // User is not a member of this guild
    }
  }

  return adminGuilds;
}

async function fetchProductMetadata(productId, productInfo) {
  let dbEntry = null;
  try {
    const { data, error } = await supabase
      .from("products")
      .select("product_id, name, price_robux, storage_path, description, guild_id")
      .eq("product_id", String(productId))
      .maybeSingle();

    if (error) {
      await sendOwnerErrorDm("fetchProductMetadata:db", error.message);
    } else if (data) {
      dbEntry = data;
    }
  } catch (err) {
    await sendOwnerErrorDm("fetchProductMetadata:db", err);
  }

  let catalogEntry = null;
  if (!dbEntry) {
    try {
      const resp = await fetch(PRODUCTS_URL);
      if (resp.ok) {
        const json = await resp.json();
        catalogEntry = json?.products?.[productId] || null;
      } else {
        await sendOwnerErrorDm("fetchProductMetadata", `HTTP ${resp.status} from ${PRODUCTS_URL}`);
      }
    } catch (err) {
      await sendOwnerErrorDm("fetchProductMetadata", err);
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
      value: `[Download Now (Single Use)](<${oneTimeDownloadUrl}>)\nExpires in ${DOWNLOAD_TTL_HOURS}h • Can only be used once.`,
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

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "Green Assets Licence System",
    discordReady,
  });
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
    await sendOwnerErrorDm("GET /catalog:github", err);
  }

  const { data: dbRows, error } = await supabase
    .from("products")
    .select("product_id, name, price_robux, storage_path, description, guild_id");

  if (error) {
    await sendOwnerErrorDm("GET /catalog:db", error.message);
    return res.status(500).json({ ok: false, detail: error.message });
  }

  for (const row of dbRows || []) {
    combined[row.product_id] = {
      ...(combined[row.product_id] || {}),
      name: row.name,
      price_robux: row.price_robux,
      storage_path: row.storage_path,
      description: row.description || "",
      guild_id: row.guild_id || null,
    };
  }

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
  const targetGuildId =
    typeof guild_id === "string" && guild_id.trim()
      ? guild_id.trim()
      : existing.guild_id || adminGuilds[0]?.id || null;

  if (targetGuildId && adminGuilds.length > 0) {
    const allowedForGuild = adminGuilds.some((g) => String(g.id) === String(targetGuildId));
    if (!allowedForGuild) {
      return res.status(403).json({
        ok: false,
        detail: `User is not a Discord Admin for store server ${targetGuildId}.`,
      });
    }
  }

  const payload = {
    product_id: cleanId,
    name: typeof name === "string" && name.trim() ? name.trim() : existing.name || cleanId,
    price_robux:
      typeof price_robux === "number" && Number.isFinite(price_robux)
        ? Math.max(0, Math.floor(price_robux))
        : existing.price_robux ?? 0,
    storage_path:
      typeof storage_path === "string" && storage_path.trim()
        ? storage_path.trim()
        : existing.storage_path || "",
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

  return res.json({ ok: true, product: payload });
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

  const storedPath = String(row.download_url || "").trim();
  let redirectTarget = storedPath;

  if (!/^https?:\/\//i.test(storedPath)) {
    const { data: signed, error: signErr } = await supabase.storage
      .from(STORAGE_BUCKET)
      .createSignedUrl(storedPath, 60, { download: true });

    if (signErr || !signed?.signedUrl) {
      await sendOwnerErrorDm("createSignedUrl", signErr?.message || `Failed to sign ${storedPath}`);
      return res.status(500).send("Could not generate download link.");
    }
    redirectTarget = signed.signedUrl;
  }

  const nowIso = new Date().toISOString();
  const { data: updated, error: updateErr } = await supabase
    .from("one_time_downloads")
    .update({ used_at: nowIso })
    .eq("token", token)
    .is("used_at", null)
    .select("token")
    .maybeSingle();

  if (updateErr) {
    await sendOwnerErrorDm("GET /download/:token consume", updateErr.message);
    return res.status(500).send("Could not process download link.");
  }

  if (!updated) {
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
        .setDescription("Your Discord account is now linked to your Roblox account.")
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

      const { data: linkRow, error: linkErr } = await supabase
        .from("linked_accounts")
        .select("roblox_user_id, roblox_username")
        .eq("discord_user_id", interaction.user.id)
        .maybeSingle();

      if (linkErr) {
        await sendOwnerErrorDm("slash:/licenses link lookup", linkErr.message);
        return interaction.editReply(`Failed to check linked account: ${linkErr.message}`);
      }

      if (!linkRow?.roblox_user_id) {
        return interaction.editReply(
          "You haven't linked a Roblox account yet. Run `/link <roblox_user>` first."
        );
      }

      const { data: licenseRows, error: licErr } = await supabase
        .from("licenses")
        .select("product_id, created_at")
        .eq("roblox_user_id", Number(linkRow.roblox_user_id))
        .order("created_at", { ascending: false });

      if (licErr) {
        await sendOwnerErrorDm("slash:/licenses query", licErr.message);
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
        .setDescription(formattedList)
        .setColor(0x3b82f6)
        .addFields({
          name: "Roblox User ID",
          value: `\`${linkRow.roblox_user_id}\``,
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
        await sendOwnerErrorDm("slash:/grant", error.message);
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
        `Granted \`${productId}\` to \`${robloxId}\`. DM sent: **${dmResult.dmSent ? "Yes" : "No"}**${
          oneTimeDownloadUrl ? `\nOne-time link: <${oneTimeDownloadUrl}>` : ""
        }`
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
        await sendOwnerErrorDm("slash:/revoke", error.message);
        return interaction.editReply(`Failed to revoke license: ${error.message}`);
      }

      return interaction.editReply(
        `Revoked \`${productId}\` from \`${robloxId}\`. In-game sync will update within 20 seconds.`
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
        await sendOwnerErrorDm("slash:/ban", error.message);
        return interaction.editReply(`Failed to ban user: ${error.message}`);
      }

      return interaction.editReply(
        `Banned \`${robloxId}\` (allow with license: **${allowWithLicense ? "Yes" : "No"}**). Reason: *${reason}*.`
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
        await sendOwnerErrorDm("slash:/unban", error.message);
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
        await sendOwnerErrorDm("slash:/lookup-add", error.message);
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
