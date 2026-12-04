// cogs/index.js
const fs = require("fs");
const path = require("path");

/**
 * Every command file in cogs/ (except index.js) must export:
 *   { name: string, data: SlashCommandBuilder, execute: async (interaction, ctx) => void }
 */
function loadCogs() {
  const cogsDir = __dirname;
  const commands = [];

  const files = fs
    .readdirSync(cogsDir)
    .filter((f) => f.endsWith(".js") && f !== "index.js");

  for (const file of files) {
    try {
      const mod = require(path.join(cogsDir, file));
      if (!mod || typeof mod.execute !== "function" || !mod.data) {
        console.warn(`[Cogs] Skipping ${file} — missing exports (data, execute).`);
        continue;
      }
      commands.push({ ...mod, __file: file });
      console.log(`[Cogs] Loaded ${file} -> /${mod.data.name}`);
    } catch (err) {
      console.error(`[Cogs] Failed to load ${file}:`, err?.message || err);
    }
  }

  return commands;
}

function getAllCommandBuilders(commands) {
  return commands.map((c) => c.data).filter((d) => d && typeof d.toJSON === "function");
}

async function dispatchInteraction(interaction, commands, ctx) {
  if (!interaction.isChatInputCommand()) return false;
  const match = commands.find((c) => c.data.name === interaction.commandName);
  if (!match) return false;

  try {
    await match.execute(interaction, ctx);
  } catch (err) {
    await ctx.sendOwnerErrorDm(`cmd:${interaction.commandName}`, err);
    const msg = "An unexpected error occurred while running that command.";
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(msg).catch(() => {});
    } else {
      await interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
    }
  }
  return true;
}

module.exports = { loadCogs, getAllCommandBuilders, dispatchInteraction };
