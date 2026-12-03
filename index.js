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

const PORT = process.env.PORT || 3000;
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const API_SECRET = process.env.API_SECRET;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
const app = express();
app.use(express.json());

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages],
});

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
      name: "Asset Path",
      value: `\`${filePath}\``,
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
  const resp = await fetch("https://users.roblox.com/v1/usernames/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usernames: [trimmed], excludeBannedUsers: false }),
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  return data?.data?.[0]?.id || null;
}

async function deliverProductDm(recipientRobloxId, recipientUsername, buyerRobloxId, productId, productInfo) {
  const { data: linkRow } = await supabase
    .from("linked_accounts")
    .select("discord_user_id")
    .eq("roblox_user_id", Number(recipientRobloxId))
    .maybeSingle();

  if (!linkRow?.discord_user_id) {
    return { dmSent: false, reason: "not_linked" };
  }

  try {
    const user = await client.users.fetch(String(linkRow.discord_user_id));
    const isGift = buyerRobloxId && String(buyerRobloxId) !== String(recipientRobloxId);
    const embed = createLicenseEmbed({
      title: isGift ? "Gift License Delivered" : "License Delivered",
      description: isGift
        ? `You received a license gift for **${productInfo?.name || productId}**.`
        : `Thank you for your license for **${productInfo?.name || productId}**.`,
      color: isGift ? 0x3b82f6 : 0x22c55e,
      productId,
      productName: productInfo?.name,
      buyerRobloxId,
      recipientRobloxId,
      recipientUsername,
      filePath: productInfo?.file_path,
      priceRobux: productInfo?.price_robux,
    });
    await user.send({
      embeds: [embed],
    });
    return { dmSent: true };
  } catch (err) {
    return { dmSent: false, reason: err?.message || "dm_failed" };
  }
}

app.get("/link-status", requireAuth, async (req, res) => {
  const robloxUserId = Number(req.query.roblox_user_id);
  if (!robloxUserId) return res.json({ linked: false });

  const { data } = await supabase
    .from("linked_accounts")
    .select("discord_user_id")
    .eq("roblox_user_id", robloxUserId)
    .maybeSingle();

  return res.json({ linked: Boolean(data?.discord_user_id) });
});

app.get("/owned", requireAuth, async (req, res) => {
  const robloxUserId = Number(req.query.roblox_user_id);
  if (!robloxUserId) return res.json({ product_ids: [] });

  const { data, error } = await supabase
    .from("licenses")
    .select("product_id")
    .eq("roblox_user_id", robloxUserId);

  if (error) {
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
    return res.status(500).json({ ok: false, detail: error.message });
  }

  const dmResult = await deliverProductDm(
    targetId,
    recipient_roblox_username,
    roblox_user_id,
    String(product_id),
    product_info
  );

  return res.json({ ok: true, dm: dmResult });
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
];

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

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
      return interaction.editReply(`Failed to check linked account: ${linkErr.message}`);
    }

    if (!linkRow?.roblox_user_id) {
      return interaction.editReply("You haven't linked a Roblox account yet. Run `/link <roblox_user>` first.");
    }

    const { data: licenseRows, error: licErr } = await supabase
      .from("licenses")
      .select("product_id, created_at")
      .eq("roblox_user_id", Number(linkRow.roblox_user_id))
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
      return interaction.editReply(`Failed to grant license: ${error.message}`);
    }

    const dmResult = await deliverProductDm(robloxId, rawUser, null, productId, { name: productId });
    return interaction.editReply(
      `Granted \`${productId}\` to \`${robloxId}\`. DM sent: **${dmResult.dmSent ? "Yes" : "No"}**.`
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
      return interaction.editReply(`Failed to unban user: ${error.message}`);
    }

    return interaction.editReply(`Unbanned Roblox user \`${robloxId}\`.`);
  }
});

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag}`);
  if (DISCORD_TOKEN && CLIENT_ID) {
    const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
    await rest.put(Routes.applicationCommands(CLIENT_ID), {
      body: slashCommands.map((c) => c.toJSON()),
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

if (DISCORD_TOKEN) {
  client.login(DISCORD_TOKEN);
}
