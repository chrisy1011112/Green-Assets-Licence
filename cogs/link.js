// cogs/link.js
const { SlashCommandBuilder, EmbedBuilder } = require("discord.js");

module.exports = {
  name: "link",
  data: new SlashCommandBuilder()
    .setName("link")
    .setDescription("Link your Discord account to your Roblox account")
    .addStringOption((opt) =>
      opt.setName("roblox_user").setDescription("Your Roblox Username or User ID").setRequired(true)
    ),

  async execute(interaction, ctx) {
    const { supabase, BASE_URL, resolveRobloxUserId, sendOwnerErrorDm } = ctx;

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
  },
};
