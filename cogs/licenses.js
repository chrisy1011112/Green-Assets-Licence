// cogs/licenses.js
const { SlashCommandBuilder, EmbedBuilder } = require("discord.js");

module.exports = {
  name: "licenses",
  data: new SlashCommandBuilder()
    .setName("licenses")
    .setDescription("View all product licenses linked to your Roblox account"),

  async execute(interaction, ctx) {
    const { supabase, BASE_URL, resolveRobloxForDiscord } = ctx;

    await interaction.deferReply({ ephemeral: true });

    const linked = await resolveRobloxForDiscord(interaction.user.id);
    if (!linked?.roblox_user_id) {
      return interaction.editReply(
        "You haven't linked a Roblox account yet. Run `/link <roblox_user>` first."
      );
    }

    const { data: licenseRows, error: licErr } = await supabase
      .from("licenses")
      .select("product_id, created_at")
      .eq("roblox_user_id", linked.roblox_user_id)
      .order("created_at", { ascending: false });

    if (licErr) {
      return interaction.editReply(`Failed to fetch licenses: ${licErr.message}`);
    }

    const formattedList =
      licenseRows && licenseRows.length > 0
        ? licenseRows
            .map((row) => {
              const dateLabel = row.created_at
                ? ` (${new Date(row.created_at).toISOString().slice(0, 10)})`
                : "";
              return `• \`${row.product_id}\`${dateLabel}`;
            })
            .join("\n")
        : "No active licenses found for this Roblox account.";

    const embed = new EmbedBuilder()
      .setTitle("Your Active Licenses")
      .setDescription(`${formattedList}\n\nDownload owned assets: ${BASE_URL}/dashboard`)
      .setColor(0x3b82f6)
      .addFields({
        name: "Roblox User ID",
        value: `\`${linked.roblox_user_id}\``,
        inline: true,
      })
      .setTimestamp()
      .setFooter({ text: "Green Assets Licence System" });

    return interaction.editReply({ embeds: [embed] });
  },
};
