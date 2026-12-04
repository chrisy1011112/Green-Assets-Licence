// cogs/grant.js
const { SlashCommandBuilder, PermissionFlagsBits } = require("discord.js");

module.exports = {
  name: "grant",
  data: new SlashCommandBuilder()
    .setName("grant")
    .setDescription("Grant a product license to a Roblox user")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt.setName("roblox_user").setDescription("Roblox Username or User ID").setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName("product_id").setDescription("Product ID").setRequired(true)
    ),

  async execute(interaction, ctx) {
    const {
      supabase,
      resolveRobloxUserId,
      fetchProductMetadata,
      createOneTimeDownloadLink,
      deliverProductDm,
    } = ctx;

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
    const oneTimeDownloadUrl = await createOneTimeDownloadLink(robloxId, productId, resolvedMeta);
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
  },
};
