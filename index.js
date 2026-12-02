const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const {
  Client,
  GatewayIntentBits,
  MessageFlags,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits
} = require('discord.js');

const {
  PORT = 3000,
  SUPABASE_URL,
  SUPABASE_SECRET_KEY,
  ROBLOX_API_SECRET,
  DISCORD_TOKEN,
  DISCORD_CLIENT_ID
} = process.env;

const DEFAULT_PRODUCT_ID = 'green-assets-licence';
const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY);

function formatDbError(err) {
  if (!err) return 'Unknown error';
  return JSON.stringify({
    message: err.message || '',
    code: err.code || null,
    status: err.status || null,
    details: err.details || null,
    hint: err.hint || null
  });
}

// --- 1. EXPRESS API FOR ROBLOX ---
const app = express();
app.use(express.json());

app.get('/', (_req, res) => {
  res.status(200).json({ service: 'Green-Assets-Licence', status: 'online' });
});

app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true });
});

app.post('/verify', async (req, res) => {
  const auth = req.headers.authorization || '';
  if (auth !== `Bearer ${ROBLOX_API_SECRET}`) {
    return res.status(401).json({ valid: false, reason: 'unauthorized' });
  }

  const robloxUserId = Number(req.body.roblox_user_id);
  const productId = String(req.body.product_id || DEFAULT_PRODUCT_ID);
  if (!robloxUserId) {
    return res.status(400).json({ valid: false, reason: 'missing_roblox_user_id' });
  }

  const { data, error } = await supabase
    .from('licenses')
    .select('id')
    .eq('roblox_user_id', robloxUserId)
    .eq('product_id', productId)
    .eq('status', 'active')
    .limit(1);

  if (error) {
    console.error('Verify DB error:', formatDbError(error));
    return res.status(500).json({ valid: false, reason: 'db_error' });
  }

  const valid = Array.isArray(data) && data.length > 0;
  return res.status(200).json({ valid, reason: valid ? 'active' : 'not_licensed' });
});

app.listen(PORT, () => console.log(`Green-Assets-Licence API running on port ${PORT}`));

// --- 2. DISCORD BOT ---
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const commands = [
  new SlashCommandBuilder()
    .setName('link')
    .setDescription('Start linking your Roblox account')
    .addStringOption(o => o.setName('username').setDescription('Your Roblox username').setRequired(true)),
  new SlashCommandBuilder()
    .setName('confirm')
    .setDescription('Confirm the verification code in your Roblox profile bio'),
  new SlashCommandBuilder()
    .setName('grant')
    .setDescription('Admin: Grant a Green-Assets-Licence to a user')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption(o => o.setName('discord_user').setDescription('Discord user').setRequired(true))
    .addIntegerOption(o => o.setName('roblox_id').setDescription('Roblox numeric UserId').setRequired(true))
    .addStringOption(o => o.setName('product').setDescription(`Product ID (default: ${DEFAULT_PRODUCT_ID})`)),
  new SlashCommandBuilder()
    .setName('revoke')
    .setDescription('Admin: Revoke all active licenses for a Discord user')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption(o => o.setName('discord_user').setDescription('Discord user').setRequired(true))
].map(c => c.toJSON());

client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(DISCORD_CLIENT_ID), { body: commands });
  console.log('Slash commands registered.');
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === 'link') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const username = interaction.options.getString('username', true).trim();

    try {
      const rbxRes = await fetch('https://users.roblox.com/v1/usernames/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernames: [username], excludeBannedUsers: true })
      });
      const rbxJson = await rbxRes.json();
      const user = rbxJson.data && rbxJson.data[0];

      if (!user) {
        return interaction.editReply(`Could not find Roblox user **${username}**.`);
      }

      const code = `RBX-${Math.floor(1000 + Math.random() * 9000)}`;
      const { error } = await supabase.from('pending_links').upsert({
        discord_user_id: interaction.user.id,
        roblox_user_id: user.id,
        roblox_username: user.name,
        verification_code: code
      });

      if (error) {
        console.error('Supabase pending_links upsert error:', formatDbError(error));
        return interaction.editReply(`Database error creating link request: ${error.message || error.code || 'check Render logs'}`);
      }

      return interaction.editReply(
        `Found **${user.name}** (\`${user.id}\`).\n1. Paste \`${code}\` anywhere in your Roblox **About/Bio**.\n2. Run \`/confirm\` here.`
      );
    } catch (err) {
      console.error('/link unexpected error:', err);
      return interaction.editReply('Unexpected error while processing `/link`.');
    }
  }

  if (interaction.commandName === 'confirm') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { data: pending, error: selectError } = await supabase
      .from('pending_links')
      .select('*')
      .eq('discord_user_id', interaction.user.id)
      .single();

    if (selectError || !pending) {
      if (selectError && selectError.code !== 'PGRST116') {
        console.error('Supabase pending_links select error:', formatDbError(selectError));
      }
      return interaction.editReply('No pending link found. Run `/link <username>` first.');
    }

    const profileRes = await fetch(`https://users.roblox.com/v1/users/${pending.roblox_user_id}`);
    const profile = await profileRes.json();

    if (!profile.description || !profile.description.includes(pending.verification_code)) {
      return interaction.editReply(
        `Code \`${pending.verification_code}\` was not found in **${pending.roblox_username}**'s bio yet.`
      );
    }

    const { error: deleteError } = await supabase
      .from('pending_links')
      .delete()
      .eq('discord_user_id', interaction.user.id);

    if (deleteError) {
      console.error('Supabase pending_links delete error:', formatDbError(deleteError));
    }

    return interaction.editReply(
      `Verified! Your Discord is linked to **${pending.roblox_username}** (\`${pending.roblox_user_id}\`). You can remove the code from your bio now.`
    );
  }

  if (interaction.commandName === 'grant') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const targetUser = interaction.options.getUser('discord_user', true);
    const robloxId = interaction.options.getInteger('roblox_id', true);
    const product = interaction.options.getString('product') || DEFAULT_PRODUCT_ID;

    const { error } = await supabase.from('licenses').insert({
      discord_user_id: targetUser.id,
      roblox_user_id: robloxId,
      product_id: product,
      status: 'active'
    });

    if (error) {
      console.error('Supabase licenses insert error:', formatDbError(error));
      return interaction.editReply(`Failed to grant license in database: ${error.message || error.code || 'check Render logs'}`);
    }
    return interaction.editReply(`Granted **${product}** license to <@${targetUser.id}> (Roblox ID: \`${robloxId}\`).`);
  }

  if (interaction.commandName === 'revoke') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const targetUser = interaction.options.getUser('discord_user', true);

    const { error } = await supabase
      .from('licenses')
      .update({ status: 'revoked' })
      .eq('discord_user_id', targetUser.id)
      .eq('status', 'active');

    if (error) {
      console.error('Supabase licenses revoke error:', formatDbError(error));
      return interaction.editReply(`Failed to revoke license: ${error.message || error.code || 'check Render logs'}`);
    }
    return interaction.editReply(`Revoked active licenses for <@${targetUser.id}>.`);
  }
});

client.login(DISCORD_TOKEN);
