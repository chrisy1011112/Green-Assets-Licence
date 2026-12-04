// cogs/kick.js
const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } = require("discord.js");

module.exports = {
  name: "kick",
  data: new SlashCommandBuilder()
    .setName("kick")
    .setDescription("Kick a member from the server")
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
    .addUserOption((o) => o.setName("user").setDescription("Member to kick").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason").setRequired(false)),

  async execute(interaction) {
    const target = interaction.options.getUser("user", true);
    const reason = interaction.options.getString("reason") || "No reason provided";

    if (!interaction.guild) {
      return interaction.reply({ content: "Server-only command.", ephemeral: true });
    }

    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (!member) {
      return interaction.reply({ content: "That user is not in this server.", ephemeral: true });
    }
    if (!member.kickable) {
      return interaction.reply({
        content: "I cannot kick that member (role hierarchy).",
        ephemeral: true,
      });
    }

    await member.kick(reason);

    const embed = new EmbedBuilder()
      .setTitle("Member Kicked")
      .setColor(0xef4444)
      .addFields(
        { name: "User", value: `<@${target.id}> (\`${target.id}\`)`, inline: true },
        { name: "Moderator", value: `<@${interaction.user.id}>`, inline: true },
        { name: "Reason", value: reason, inline: false }
      )
      .setTimestamp()
      .setFooter({ text: "Green Assets Moderation" });

    return interaction.reply({ embeds: [embed] });
  },
};
