const crypto = require('crypto');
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
  ROBLOX_CLIENT_ID,
  ROBLOX_CLIENT_SECRET,
  ROBLOX_REDIRECT_URI,
  DISCORD_TOKEN,
  DISCORD_CLIENT_ID
} = process.env;

const DEFAULT_PRODUCT_ID = 'green-assets-licence';

// --- STARTUP ENV VALIDATION ---
const REQUIRED_ENV = [
  'SUPABASE_URL',
  'SUPABASE_SECRET_KEY',
  'ROBLOX_API_SECRET',
  'ROBLOX_CLIENT_ID',
  'ROBLOX_CLIENT_SECRET',
  'ROBLOX_REDIRECT_URI',
  'DISCORD_TOKEN',
  'DISCORD_CLIENT_ID'
];

const missingEnv = REQUIRED_ENV.filter((key) => !process.env[key] || !String(process.env[key]).trim());
if (missingEnv.length > 0) {
  console.error(`[FATAL] Missing required Render environment variables: ${missingEnv.join(', ')}`);
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL.trim(), SUPABASE_SECRET_KEY.trim());

function formatDbError(err) {
  if (!err) return 'Unknown database error';
  return JSON.stringify({
    message: err.message || '',
    code: err.code || null,
    status: err.status || null,
    details: err.details || null,
    hint: err.hint || null
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION] Something broke asynchronously:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION] Fatal crash:', err);
});

// --- 1. EXPRESS API + ROBLOX OAUTH CALLBACK ---
const app = express();
app.use(express.json());

app.get('/', (_req, res) => {
  res.status(200).json({
    service: 'Green-Assets-Licence',
    status: 'online',
    auth_mode: 'roblox_oauth2'
  });
});

app.get('/health', async (_req, res) => {
  const { error } = await supabase.from('licenses').select('id').limit(1);
  if (error) {
    console.error('[HEALTH CHECK FAILED] Supabase unreachable:', formatDbError(error));
    return res.status(503).json({ ok: false, broken: 'supabase', error: error.message || error.code });
  }
  return res.status(200).json({ ok: true });
});

app.get('/oauth/callback', async (req, res) => {
  const { code, state, error: oauthError, error_description: oauthErrorDesc } = req.query;

  if (oauthError) {
    console.error('[OAUTH CALLBACK] Roblox returned error:', oauthError, oauthErrorDesc);
    return res
      .status(400)
      .send(`Something broke during Roblox login: ${oauthError}${oauthErrorDesc ? ` (${oauthErrorDesc})` : ''}`);
  }

  if (!code || !state) {
    console.error('[OAUTH CALLBACK] Missing code or state in query:', req.query);
    return res.status(400).send('Something broke: Missing code or state parameter from Roblox.');
  }

  try {
    const { data: pending, error: pendingErr } = await supabase
      .from('pending_links')
      .select('discord_user_id')
      .eq('state', String(state))
      .single();

    if (pendingErr || !pending) {
      console.error('[OAUTH CALLBACK] pending_links lookup failed:', formatDbError(pendingErr));
      return res
        .status(400)
        .send('Something broke: Invalid or expired login link (or pending_links table mismatch). Run /link again in Discord.');
    }

    const tokenRes = await fetch('https://apis.roblox.com/oauth/v1/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: ROBLOX_CLIENT_ID.trim(),
        client_secret: ROBLOX_CLIENT_SECRET.trim(),
        grant_type: 'authorization_code',
        code: String(code),
        redirect_uri: ROBLOX_REDIRECT_URI.trim()
      })
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      console.error(`[OAUTH CALLBACK] Roblox token exchange failed (${tokenRes.status}):`, errText);
      return res
        .status(502)
        .send(`Something broke exchanging Roblox login token (HTTP ${tokenRes.status}). Check Render logs for details.`);
    }

    const tokenJson = await tokenRes.json();
    const userRes = await fetch('https://apis.roblox.com/oauth/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` }
    });

    if (!userRes.ok) {
      const errText = await userRes.text();
      console.error(`[OAUTH CALLBACK] Roblox userinfo failed (${userRes.status}):`, errText);
      return res
        .status(502)
        .send(`Something broke fetching your Roblox profile (HTTP ${userRes.status}). Check Render logs.`);
    }

    const userInfo = await userRes.json();
    const robloxUserId = Number(userInfo.sub);
    const robloxUsername = String(userInfo.preferred_username || userInfo.name || robloxUserId);

    if (!robloxUserId) {
      console.error('[OAUTH CALLBACK] Missing userInfo.sub:', userInfo);
      return res.status(502).send('Something broke: Roblox did not return a valid user ID.');
    }

    const { error: linkErr } = await supabase.from('linked_accounts').upsert({
      discord_user_id: pending.discord_user_id,
      roblox_user_id: robloxUserId,
      roblox_username: robloxUsername,
      linked_at: new Date().toISOString()
    });

    if (linkErr) {
      console.error('[OAUTH CALLBACK] linked_accounts upsert failed:', formatDbError(linkErr));
      return res
        .status(500)
        .send(`Something broke saving your link to Supabase: ${linkErr.message || linkErr.code || 'check Render logs'}`);
    }

    const { error: delErr } = await supabase.from('pending_links').delete().eq('state', String(state));
    if (delErr) {
      console.warn('[OAUTH CALLBACK] Non-fatal warning deleting used pending_links row:', formatDbError(delErr));
    }

    console.log(`[OAUTH SUCCESS] Linked Discord ${pending.discord_user_id} -> ${robloxUsername} (${robloxUserId})`);
    return res
      .status(200)
      .send(`Connected! Your Discord is now linked to Roblox account ${robloxUsername} (${robloxUserId}). You can close this tab.`);
  } catch (err) {
    console.error('[OAUTH CALLBACK] Unexpected crash:', err);
    return res.status(500).send(`Something broke unexpectedly: ${err.message}`);
  }
});

app.post('/verify', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${ROBLOX_API_SECRET.trim()}`) {
      console.warn('[VERIFY] Unauthorized request rejected');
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
      console.error('[VERIFY] Supabase query failed:', formatDbError(error));
      return res.status(500).json({ valid: false, reason: 'db_error', detail: error.message || error.code });
    }

    const valid = Array.isArray(data) && data.length > 0;
    return res.status(200).json({ valid, reason: valid ? 'active' : 'not_licensed' });
  } catch (err) {
    console.error('[VERIFY] Unexpected crash:', err);
    return res.status(500).json({ valid: false, reason: 'server_error', detail: err.message });
  }
});

app.listen(PORT, () => console.log(`Green-Assets-Licence API running on port ${PORT}`));

// --- 2. DISCORD BOT ---
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const commands = [
  new SlashCommandBuilder()
    .setName('link')
    .setDescription('Get a Roblox login link to verify your account'),
  new SlashCommandBuilder()
    .setName('licenses')
    .setDescription('List active licensed products for yourself or another user (Admin)')
    .addUserOption((o) => o.setName('discord_user').setDescription('Discord user to check (Admin only)')),
  new SlashCommandBuilder()
    .setName('grant')
    .setDescription('Admin: Grant a Green-Assets-Licence to a linked Discord user')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption((o) => o.setName('discord_user').setDescription('Discord user').setRequired(true))
    .addStringOption((o) => o.setName('product').setDescription(`Product ID (default: ${DEFAULT_PRODUCT_ID})`)),
  new SlashCommandBuilder()
    .setName('revoke')
    .setDescription('Admin: Revoke all active licenses for a Discord user')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption((o) => o.setName('discord_user').setDescription('Discord user').setRequired(true))
].map((c) => c.toJSON());

client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  try {
    const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN.trim());
    await rest.put(Routes.applicationCommands(DISCORD_CLIENT_ID.trim()), { body: commands });
    console.log('Slash commands registered.');
  } catch (err) {
    console.error('[DISCORD STARTUP] Failed to register slash commands:', err);
  }
});

client.on('error', (err) => {
  console.error('[DISCORD CLIENT ERROR] Something broke in Discord connection:', err);
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    if (interaction.commandName === 'link') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const state = crypto.randomBytes(16).toString('hex');
      const { error } = await supabase.from('pending_links').insert({
        state,
        discord_user_id: interaction.user.id
      });

      if (error) {
        console.error('[/link] Supabase pending_links insert failed:', formatDbError(error));
        return interaction.editReply(
          `Something broke saving your login session: \`${error.message || error.code || 'check Render logs'}\` (make sure \`pending_links\` has the \`state\` column).`
        );
      }

      const authUrl = new URL('https://apis.roblox.com/oauth/v1/authorize');
      authUrl.searchParams.set('client_id', ROBLOX_CLIENT_ID.trim());
      authUrl.searchParams.set('redirect_uri', ROBLOX_REDIRECT_URI.trim());
      authUrl.searchParams.set('scope', 'openid profile');
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('state', state);

      return interaction.editReply(
        `Click here to log in with Roblox and link your account:\n${authUrl.toString()}`
      );
    }

    if (interaction.commandName === 'licenses') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const requestedUser = interaction.options.getUser('discord_user');
      const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);

      if (requestedUser && requestedUser.id !== interaction.user.id && !isAdmin) {
        return interaction.editReply('Only administrators can view licenses for other users.');
      }

      const targetUser = requestedUser || interaction.user;

      const [{ data: linked, error: linkErr }, { data: rows, error: licErr }] = await Promise.all([
        supabase
          .from('linked_accounts')
          .select('roblox_user_id, roblox_username')
          .eq('discord_user_id', targetUser.id)
          .single(),
        supabase
          .from('licenses')
          .select('product_id, roblox_user_id, created_at')
          .eq('discord_user_id', targetUser.id)
          .eq('status', 'active')
      ]);

      if (linkErr && linkErr.code !== 'PGRST116') {
        console.error('[/licenses] Supabase linked_accounts lookup failed:', formatDbError(linkErr));
        return interaction.editReply(
          `Something broke checking linked account: \`${linkErr.message || linkErr.code || 'check Render logs'}\``
        );
      }

      if (licErr) {
        console.error('[/licenses] Supabase licenses lookup failed:', formatDbError(licErr));
        return interaction.editReply(
          `Something broke fetching licenses: \`${licErr.message || licErr.code || 'check Render logs'}\``
        );
      }

      const linkedLine = linked
        ? `**Linked Roblox:** ${linked.roblox_username} (\`${linked.roblox_user_id}\`)`
        : '**Linked Roblox:** Not linked yet (run `/link`)';

      if (!rows || rows.length === 0) {
        return interaction.editReply(
          `Licenses for <@${targetUser.id}>\n${linkedLine}\n**Active Products:** None`
        );
      }

      const uniqueProducts = [...new Set(rows.map((r) => r.product_id))];
      const productList = uniqueProducts.map((p) => `• \`${p}\``).join('\n');

      return interaction.editReply(
        `Licenses for <@${targetUser.id}>\n${linkedLine}\n**Active Products (${uniqueProducts.length}):**\n${productList}`
      );
    }

    if (interaction.commandName === 'grant') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const targetUser = interaction.options.getUser('discord_user', true);
      const product = interaction.options.getString('product') || DEFAULT_PRODUCT_ID;

      const { data: linked, error: linkErr } = await supabase
        .from('linked_accounts')
        .select('roblox_user_id, roblox_username')
        .eq('discord_user_id', targetUser.id)
        .single();

      if (linkErr || !linked) {
        if (linkErr && linkErr.code !== 'PGRST116') {
          console.error('[/grant] Supabase linked_accounts lookup failed:', formatDbError(linkErr));
          return interaction.editReply(
            `Something broke checking linked accounts: \`${linkErr.message || linkErr.code || 'check Render logs'}\``
          );
        }
        return interaction.editReply(`<@${targetUser.id}> hasn't logged in with Roblox via \`/link\` yet.`);
      }

      const { error } = await supabase.from('licenses').insert({
        discord_user_id: targetUser.id,
        roblox_user_id: linked.roblox_user_id,
        product_id: product,
        status: 'active'
      });

      if (error) {
        console.error('[/grant] Supabase licenses insert failed:', formatDbError(error));
        return interaction.editReply(
          `Something broke granting license: \`${error.message || error.code || 'check Render logs'}\``
        );
      }

      return interaction.editReply(
        `Granted **${product}** license to <@${targetUser.id}> (**${linked.roblox_username}** / \`${linked.roblox_user_id}\`).`
      );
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
        console.error('[/revoke] Supabase licenses update failed:', formatDbError(error));
        return interaction.editReply(
          `Something broke revoking license: \`${error.message || error.code || 'check Render logs'}\``
        );
      }

      return interaction.editReply(`Revoked active licenses for <@${targetUser.id}>.`);
    }
  } catch (err) {
    console.error(`[/${interaction.commandName}] Unexpected command crash:`, err);
    const msg = `Something broke while running \`/${interaction.commandName}\`: \`${err.message}\``;
    if (interaction.deferred || interaction.replied) {
      return interaction.editReply(msg).catch(() => {});
    }
    return interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

client.login(DISCORD_TOKEN.trim()).catch((err) => {
  console.error('[FATAL] Discord bot failed to log in:', err);
  process.exit(1);
});
