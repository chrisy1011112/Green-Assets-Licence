// cogs/timeout.js
const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } = require("discord.js");

module.exports = {
  name: "timeout",
  data: new SlashCommandBuilder()
    .setName("timeout")
    .setDescription("Timeout a member (in minutes)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption((o) => o.setName("user").setDescription("Member to timeout").setRequired(true))
    .addIntegerOption((o) =>
      o
        .setName("minutes")
        .setDescription("Duration in minutes (1-40320)")
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(40320)
    )
    .addStringOption((o) => o.setName("reason").setDescription("Reason").setRequired(false)),

  async execute(interaction) {
    const target = interaction.options.getUser("user", true);
    const minutes = interaction.options.getInteger("minutes", true);
    const reason = interaction.options.getString("reason") || "No reason provided";

    if (!interaction.guild) {
      return interaction.reply({ content: "Server-only command.", ephemeral: true });
    }

    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (!member) {
      return interaction.reply({ content: "That user is not in this server.", ephemeral: true });
    }
    if (!member.moderatable) {
      return interaction.reply({
        content: "I cannot timeout that member (role hierarchy).",
        ephemeral: true,
      });
    }

    await member.timeout(minutes * 60 * 1000, reason);

    const embed = new EmbedBuilder()
      .setTitle("Member Timed Out")
      .setColor(0xf59e0b)
      .addFields(
        { name: "User", value: `<@${target.id}> (\`${target.id}\`)`, inline: true },
        { name: "Duration", value: `${minutes} minute(s)`, inline: true },
        { name: "Moderator", value: `<@${interaction.user.id}>`, inline: true },
        { name: "Reason", value: reason, inline: false }
      )
      .setTimestamp()
      .setFooter({ text: "Green Assets Moderation" });

    return interaction.reply({ embeds: [embed] });
  },
};
