// cogs/ping.js
const { SlashCommandBuilder, EmbedBuilder } = require("discord.js");

module.exports = {
  name: "ping",
  data: new SlashCommandBuilder().setName("ping").setDescription("Check bot latency"),

  async execute(interaction, ctx) {
    const { client } = ctx;
    const sent = Date.now();
    await interaction.deferReply();
    const roundtrip = Date.now() - sent;

    const embed = new EmbedBuilder()
      .setTitle("Pong!")
      .setColor(0x22c55e)
      .addFields(
        { name: "Round-trip", value: `${roundtrip}ms`, inline: true },
        { name: "WebSocket", value: `${client.ws.ping}ms`, inline: true },
        { name: "Uptime", value: `${Math.floor(client.uptime / 1000)}s`, inline: true }
      )
      .setTimestamp();

    return interaction.editReply({ embeds: [embed] });
  },
};
