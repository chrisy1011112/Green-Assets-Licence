require("dotenv").config();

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

const GITHUB_OWNER = process.env.GITHUB_OWNER || "chrisy1011112";
const GITHUB_REPO = process.env.GITHUB_REPO || "Green-Assets-Licence";
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || "main";
const GITHUB_PRODUCTS_URL =
  process.env.GITHUB_PRODUCTS_URL ||
  `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}/products.json`;

const ADMIN_DISCORD_IDS = new Set(
  String(process.env.ADMIN_DISCORD_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);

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
  const hasGuildAdmin = Boolean(
    interaction.memberPermissions &&
      interaction.memberPermissions.has(PermissionFlagsBits.Administrator)
  );
  const inAllowList = ADMIN_DISCORD_IDS.has(interaction.user.id);
  return hasGuildAdmin || inAllowList;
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
