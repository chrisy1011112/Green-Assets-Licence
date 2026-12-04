// cogs/unban.js
const { SlashCommandBuilder, PermissionFlagsBits } = require("discord.js");

module.exports = {
  name: "unban",
  data: new SlashCommandBuilder()
    .setName("unban")
    .setDescription("Remove a Roblox user from the ban list")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((opt) =>
      opt.setName("roblox_user").setDescription("Roblox Username or User ID").setRequired(true)
    ),

  async execute(interaction, ctx) {
    const { supabase, resolveRobloxUserId } = ctx;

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
  },
};
