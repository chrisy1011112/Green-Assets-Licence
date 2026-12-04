// cogs/purge.js
const { SlashCommandBuilder, PermissionFlagsBits } = require("discord.js");

module.exports = {
  name: "purge",
  data: new SlashCommandBuilder()
    .setName("purge")
    .setDescription("Delete recent messages in this channel")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addIntegerOption((o) =>
      o
        .setName("count")
        .setDescription("How many messages (1-100)")
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(100)
    ),

  async execute(interaction) {
    const count = interaction.options.getInteger("count", true);

    if (!interaction.channel) {
      return interaction.reply({ content: "Cannot purge here.", ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });
    const deleted = await interaction.channel.bulkDelete(count, true);
    return interaction.editReply(`Deleted **${deleted.size}** message(s).`);
  },
};
