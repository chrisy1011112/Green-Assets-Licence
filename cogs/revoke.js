// cogs/revoke.js
const { SlashCommandBuilder, PermissionFlagsBits } = require("discord.js");

module.exports = {
  name: "revoke",
  data: new SlashCommandBuilder()
    .setName("revoke")
    .setDescription("Revoke a product license from a Roblox user")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt.setName("roblox_user").setDescription("Roblox Username or User ID").setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName("product_id").setDescription("Product ID").setRequired(true)
    ),

  async execute(interaction, ctx) {
    const { supabase, resolveRobloxUserId, fetchProductMetadata, deliverRevokeDm } = ctx;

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
  },
};
