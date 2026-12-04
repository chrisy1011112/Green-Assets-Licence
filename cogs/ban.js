// cogs/ban.js
const { SlashCommandBuilder, PermissionFlagsBits } = require("discord.js");

module.exports = {
  name: "ban",
  data: new SlashCommandBuilder()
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

  async execute(interaction, ctx) {
    const { supabase, resolveRobloxUserId } = ctx;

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
  },
};
