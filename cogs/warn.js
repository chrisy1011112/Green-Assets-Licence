// cogs/warn.js
const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } = require("discord.js");

module.exports = {
  name: "warn",
  data: new SlashCommandBuilder()
    .setName("warn")
    .setDescription("Send a warning DM to a member")
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption((o) => o.setName("user").setDescription("Member to warn").setRequired(true))
    .addStringOption((o) =>
      o.setName("reason").setDescription("Warning reason").setRequired(true)
    ),

  async execute(interaction) {
    const target = interaction.options.getUser("user", true);
    const reason = interaction.options.getString("reason", true);

    try {
      const dm = new EmbedBuilder()
        .setTitle("Warning Received")
        .setDescription(
          `You received a warning in **${interaction.guild?.name || "Green Assets"}**.\n\n**Reason:** ${reason}`
        )
        .setColor(0xf59e0b)
        .setTimestamp()
        .setFooter({ text: "Green Assets Moderation" });
      await target.send({ embeds: [dm] });
    } catch (_e) {
      // DMs closed — still report
    }

    return interaction.reply({
      content: `Warned <@${target.id}> for: **${reason}**`,
      ephemeral: true,
    });
  },
};
