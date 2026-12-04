// cogs/lookup-add.js
const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } = require("discord.js");

module.exports = {
  name: "lookup-add",
  data: new SlashCommandBuilder()
    .setName("lookup-add")
    .setDescription("Add a Discord user to the Roblox lookup table")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption((opt) =>
      opt.setName("user").setDescription("Discord user to add").setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName("notes").setDescription("Optional note (e.g. Staff, Owner)").setRequired(false)
    ),

  async execute(interaction, ctx) {
    const { supabase } = ctx;

    await interaction.deferReply({ ephemeral: true });
    const targetUser = interaction.options.getUser("user", true);
    const notes = interaction.options.getString("notes") || "";

    const { data: upsertedRow, error } = await supabase
      .from("discord_user_lookup")
      .upsert(
        { discord_user_id: targetUser.id, notes },
        { onConflict: "discord_user_id" }
      )
      .select("discord_user_id, roblox_user_id, roblox_username, lookup_status, notes")
      .single();

    if (error) {
      return interaction.editReply(`Failed to add user to lookup table: ${error.message}`);
    }

    const isLinked = upsertedRow?.lookup_status === "linked" && upsertedRow?.roblox_user_id;
    const embed = new EmbedBuilder()
      .setTitle("Discord User Lookup Updated")
      .setColor(isLinked ? 0x22c55e : 0xf59e0b)
      .addFields(
        { name: "Discord User", value: `<@${targetUser.id}> (\`${targetUser.id}\`)`, inline: true },
        {
          name: "Status",
          value: isLinked ? "Linked" : `Unlinked (\`${upsertedRow?.lookup_status || "unlinked"}\`)`,
          inline: true,
        },
        {
          name: "Roblox Account",
          value: isLinked
            ? `${upsertedRow.roblox_username || "Unknown"} (\`${upsertedRow.roblox_user_id}\`)`
            : "Not linked yet (user must run `/link`)",
          inline: false,
        }
      )
      .setTimestamp()
      .setFooter({ text: "Green Assets Licence System" });

    if (notes) embed.addFields({ name: "Notes", value: notes, inline: false });

    return interaction.editReply({ embeds: [embed] });
  },
};
