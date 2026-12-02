const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const {
  Client,
  GatewayIntentBits,
  MessageFlags,
  AttachmentBuilder,
  EmbedBuilder,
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

const COLORS = {
  SUCCESS: 0x2ecc71,
  INFO: 0x3498db,
  WARNING: 0xf39c12,
  ERROR: 0xe74c3c
};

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

// --- LOAD PRODUCTS.JSON ---
function loadProducts() {
  const productsPath = path.join(__dirname, 'products.json');
  if (!fs.existsSync(productsPath)) {
    console.warn('[PRODUCTS] products.json not found; using empty catalog.');
    return {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(productsPath, 'utf8'));
    return parsed.products || {};
  } catch (err) {
    console.error('[PRODUCTS] Failed to parse products.json:', err);
    return {};
  }
}

function getProductAttachment(productId) {
  const products = loadProducts();
  const product = products[productId];
  if (!product || !product.file_path) return { product, attachment: null, missingFile: null };

  const resolvedPath = path.resolve(__dirname, product.file_path);
  if (!fs.existsSync(resolvedPath)) {
    return { product, attachment: null, missingFile: product.file_path };
  }

  return {
    product,
    attachment: new AttachmentBuilder(resolvedPath, { name: path.basename(resolvedPath) }),
    missingFile: null
  };
}

function buildEmbed({
  title,
  description,
  color = COLORS.INFO,
  fields = [],
  thumbnail = null,
  footer = 'Green-Assets-Licence'
}) {
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(color)
    .setTimestamp();

  if (description) embed.setDescription(description);
  if (fields.length > 0) embed.addFields(fields);
  if (thumbnail) embed.setThumbnail(thumbnail);
  if (footer) embed.setFooter({ text: footer });

  return embed;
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

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

async function dmProductToDiscordUser(
  discordUserId,
  productId,
  robloxUsername,
  robloxUserId,
  sourceLabel = 'License Granted'
) {
  const { product, attachment } = getProductAttachment(productId);
  if (!product || !attachment) return false;

  try {
    const user = await client.users.fetch(discordUserId);
    await user.send({
      embeds: [
        buildEmbed({
          title: `${sourceLabel}: ${product.name || productId}`,
          description: product.description || 'Your licensed asset file is attached below.',
          color: COLORS.SUCCESS,
          fields: [
            { name: 'Product ID', value: `\`${productId}\``, inline: true },
            { name: 'Roblox Account', value: `${robloxUsername} (\`${robloxUserId}\`)`, inline: true }
          ]
        })
      ],
      files: [attachment]
    });
    return true;
  } catch (err) {
    console.warn(`[DM DELIVERY] Could not DM Discord user ${discordUserId} for ${productId}:`, err.message);
    return false;
  }
}

// --- 1. EXPRESS API + ROBLOX OAUTH + ROBUX PURCHASE WEBHOOK ---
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

app.get('/link-status', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${ROBLOX_API_SECRET.trim()}`) {
      return res.status(401).json({ linked: false, reason: 'unauthorized' });
    }

    const robloxUserId = Number(req.query.roblox_user_id);
    if (!robloxUserId) {
      return res.status(400).json({ linked: false, reason: 'missing_roblox_user_id' });
    }

    const { data, error } = await supabase
      .from('linked_accounts')
      .select('discord_user_id, roblox_username')
      .eq('roblox_user_id', robloxUserId)
      .single();

    if (error && error.code !== 'PGRST116') {
      console.error('[LINK-STATUS] Supabase lookup failed:', formatDbError(error));
      return res.status(500).json({ linked: false, reason: 'db_error' });
    }

    if (!data) {
      return res.status(200).json({ linked: false, reason: 'not_linked' });
    }

    return res.status(200).json({
      linked: true,
      discord_user_id: data.discord_user_id,
      roblox_username: data.roblox_username
    });
  } catch (err) {
    console.error('[LINK-STATUS] Unexpected crash:', err);
    return res.status(500).json({ linked: false, reason: 'server_error' });
  }
});

app.post('/purchase', async (req, res) => {
  try {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${ROBLOX_API_SECRET.trim()}`) {
      console.warn('[PURCHASE] Unauthorized request rejected');
      return res.status(401).json({ ok: false, reason: 'unauthorized' });
    }

    const robloxUserId = Number(req.body.roblox_user_id);
    const robloxUsername = String(req.body.roblox_username || robloxUserId);
    const productId = String(req.body.product_id || '').trim();
    const receiptId = String(req.body.receipt_id || '').trim();

    if (!robloxUserId || !productId || !receiptId) {
      return res.status(400).json({ ok: false, reason: 'missing_fields' });
    }

    // 1. Require linked Discord account before allowing purchase
    const { data: linked, error: linkErr } = await supabase
      .from('linked_accounts')
      .select('discord_user_id, roblox_username')
      .eq('roblox_user_id', robloxUserId)
      .single();

    if (linkErr && linkErr.code !== 'PGRST116') {
      console.error('[PURCHASE] Linked account check failed:', formatDbError(linkErr));
      return res.status(500).json({ ok: false, reason: 'db_error', detail: linkErr.message || linkErr.code });
    }

    if (!linked || !linked.discord_user_id) {
      return res.status(403).json({
        ok: false,
        reason: 'not_linked',
        message: 'You must link your Roblox account with /link in Discord before purchasing.'
      });
    }

    // 2. Prevent duplicate grants for the same Roblox receipt
    const { data: existingReceipt, error: receiptCheckErr } = await supabase
      .from('licenses')
      .select('id')
      .eq('receipt_id', receiptId)
      .limit(1);

    if (receiptCheckErr) {
      console.error('[PURCHASE] Receipt lookup failed:', formatDbError(receiptCheckErr));
      return res.status(500).json({ ok: false, reason: 'db_error', detail: receiptCheckErr.message || receiptCheckErr.code });
    }

    if (Array.isArray(existingReceipt) && existingReceipt.length > 0) {
      return res.status(200).json({ ok: true, status: 'already_processed', linked: true });
    }

    // 3. Insert active license
    const { error: insertErr } = await supabase.from('licenses').insert({
      discord_user_id: linked.discord_user_id,
      roblox_user_id: robloxUserId,
      product_id: productId,
      receipt_id: receiptId,
      status: 'active'
    });

    if (insertErr) {
      console.error('[PURCHASE] Supabase insert failed:', formatDbError(insertErr));
      return res.status(500).json({ ok: false, reason: 'db_error', detail: insertErr.message || insertErr.code });
    }

    // 4. DM the buyer their product file
    const dmSent = await dmProductToDiscordUser(
      linked.discord_user_id,
      productId,
      linked.roblox_username || robloxUsername,
      robloxUserId,
      'Robux Purchase Confirmed'
    );

    console.log(`[PURCHASE SUCCESS] Roblox ${robloxUsername} (${robloxUserId}) bought '${productId}' (receipt: ${receiptId})`);
    return res.status(200).json({
      ok: true,
      linked: true,
      dm_sent: dmSent
    });
  } catch (err) {
    console.error('[PURCHASE] Unexpected crash:', err);
    return res.status(500).json({ ok: false, reason: 'server_error', detail: err.message });
  }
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
        .send('Something broke: Invalid or expired login link. Run /link again in Discord.');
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

    // Attach discord_user_id to any existing active licenses for this Roblox user if needed
    const { data: claimedLicenses } = await supabase
      .from('licenses')
      .update({ discord_user_id: pending.discord_user_id })
      .eq('roblox_user_id', robloxUserId)
      .is('discord_user_id', null)
      .eq('status', 'active')
      .select('product_id');

    if (Array.isArray(claimedLicenses) && claimedLicenses.length > 0) {
      const uniqueClaimed = [...new Set(claimedLicenses.map((r) => r.product_id))];
      for (const productId of uniqueClaimed) {
        await dmProductToDiscordUser(
          pending.discord_user_id,
          productId,
          robloxUsername,
          robloxUserId,
          'License Synced'
        );
      }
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
const commands = [
  new SlashCommandBuilder()
    .setName('link')
    .setDescription('Get a Roblox login link to verify your account'),
  new SlashCommandBuilder()
    .setName('profile')
    .setDescription('View Discord and linked Roblox profile info for yourself or another user')
    .addUserOption((o) => o.setName('discord_user').setDescription('Discord user to view')),
  new SlashCommandBuilder()
    .setName('licenses')
    .setDescription('List active licensed products for yourself or another user (Admin)')
    .addUserOption((o) => o.setName('discord_user').setDescription('Discord user to check (Admin only)')),
  new SlashCommandBuilder()
    .setName('download')
    .setDescription('Download the asset file for a product you own')
    .addStringOption((o) =>
      o
        .setName('product')
        .setDescription('Product ID to download')
        .setRequired(true)
        .setAutocomplete(true)
    ),
  new SlashCommandBuilder()
    .setName('grant')
    .setDescription('Admin: Grant a license and send the product file to a linked Discord user')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption((o) => o.setName('discord_user').setDescription('Discord user').setRequired(true))
    .addStringOption((o) =>
      o
        .setName('product')
        .setDescription(`Product ID (default: ${DEFAULT_PRODUCT_ID})`)
        .setAutocomplete(true)
    ),
  new SlashCommandBuilder()
    .setName('revoke')
    .setDescription('Admin: Revoke active licenses for a Discord user')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption((o) => o.setName('discord_user').setDescription('Discord user').setRequired(true))
    .addStringOption((o) =>
      o
        .setName('product')
        .setDescription('Optional single product ID to revoke')
        .setAutocomplete(true)
    )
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
  if (interaction.isAutocomplete()) {
    const focused = interaction.options.getFocused().toLowerCase();
    const products = loadProducts();
    const choices = Object.entries(products)
      .filter(([id, info]) => id.includes(focused) || (info.name && info.name.toLowerCase().includes(focused)))
      .slice(0, 25)
      .map(([id, info]) => ({ name: `${info.name || id} (${id})`, value: id }));
    return interaction.respond(choices).catch(() => {});
  }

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
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Link Session Failed',
              description: `Something broke saving your login session: \`${error.message || error.code || 'check Render logs'}\`.`,
              color: COLORS.ERROR
            })
          ]
        });
      }

      const authUrl = new URL('https://apis.roblox.com/oauth/v1/authorize');
      authUrl.searchParams.set('client_id', ROBLOX_CLIENT_ID.trim());
      authUrl.searchParams.set('redirect_uri', ROBLOX_REDIRECT_URI.trim());
      authUrl.searchParams.set('scope', 'openid profile');
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('state', state);

      return interaction.editReply({
        embeds: [
          buildEmbed({
            title: 'Link Your Roblox Account',
            description: `[Click here to sign in with Roblox](${authUrl.toString()}) and connect your account to Green-Assets-Licence.`,
            color: COLORS.INFO,
            fields: [
              { name: 'Permissions Requested', value: '`openid`, `profile` (User ID & Username only)', inline: true },
              { name: 'Next Step', value: 'Complete login in your browser, then run `/profile` or `/download`.', inline: true }
            ]
          })
        ]
      });
    }

    if (interaction.commandName === 'profile') {
      await interaction.deferReply();

      const targetUser = interaction.options.getUser('discord_user') || interaction.user;

      const { data: linked, error: linkErr } = await supabase
        .from('linked_accounts')
        .select('roblox_user_id, roblox_username, linked_at')
        .eq('discord_user_id', targetUser.id)
        .single();

      if (linkErr && linkErr.code !== 'PGRST116') {
        console.error('[/profile] Supabase linked_accounts lookup failed:', formatDbError(linkErr));
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Database Error',
              description: `Something broke checking linked account: \`${linkErr.message || linkErr.code || 'check Render logs'}\``,
              color: COLORS.ERROR
            })
          ]
        });
      }

      const avatarUrl = targetUser.displayAvatarURL({ size: 256 });
      const robloxUrl = linked ? `https://www.roblox.com/users/${linked.roblox_user_id}/profile` : null;

      return interaction.editReply({
        embeds: [
          buildEmbed({
            title: `${targetUser.username}'s Profile`,
            description: `Identity details for <@${targetUser.id}>`,
            color: linked ? COLORS.SUCCESS : COLORS.WARNING,
            thumbnail: avatarUrl,
            fields: [
              { name: 'Discord User', value: `${targetUser.tag} (<@${targetUser.id}>)`, inline: true },
              { name: 'Discord ID', value: `\`${targetUser.id}\``, inline: true },
              { name: '\u200B', value: '\u200B', inline: true },
              {
                name: 'Roblox User',
                value: linked ? `[**${linked.roblox_username}**](${robloxUrl})` : 'Not linked yet (run `/link`)',
                inline: true
              },
              {
                name: 'Roblox ID',
                value: linked ? `\`${linked.roblox_user_id}\`` : 'N/A',
                inline: true
              },
              { name: '\u200B', value: '\u200B', inline: true }
            ]
          })
        ]
      });
    }

    if (interaction.commandName === 'licenses') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const requestedUser = interaction.options.getUser('discord_user');
      const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);

      if (requestedUser && requestedUser.id !== interaction.user.id && !isAdmin) {
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Permission Denied',
              description: 'Only administrators can view licenses for other users.',
              color: COLORS.ERROR
            })
          ]
        });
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
          .select('product_id')
          .eq('discord_user_id', targetUser.id)
          .eq('status', 'active')
      ]);

      if (linkErr && linkErr.code !== 'PGRST116') {
        console.error('[/licenses] Supabase linked_accounts lookup failed:', formatDbError(linkErr));
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Database Error',
              description: `Something broke checking linked account: \`${linkErr.message || linkErr.code || 'check Render logs'}\``,
              color: COLORS.ERROR
            })
          ]
        });
      }

      if (licErr) {
        console.error('[/licenses] Supabase licenses lookup failed:', formatDbError(licErr));
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Database Error',
              description: `Something broke fetching licenses: \`${licErr.message || licErr.code || 'check Render logs'}\``,
              color: COLORS.ERROR
            })
          ]
        });
      }

      const products = loadProducts();
      const uniqueProducts = rows ? [...new Set(rows.map((r) => r.product_id))] : [];
      const productList =
        uniqueProducts.length > 0
          ? uniqueProducts
              .map((id) => (products[id]?.name ? `• **${products[id].name}** (\`${id}\`)` : `• \`${id}\``))
              .join('\n')
          : 'None';

      return interaction.editReply({
        embeds: [
          buildEmbed({
            title: `Licenses for ${targetUser.username}`,
            description: `Account overview for <@${targetUser.id}>`,
            color: uniqueProducts.length > 0 ? COLORS.SUCCESS : COLORS.INFO,
            thumbnail: targetUser.displayAvatarURL({ size: 256 }),
            fields: [
              {
                name: 'Linked Roblox Account',
                value: linked ? `**${linked.roblox_username}** (\`${linked.roblox_user_id}\`)` : 'Not linked yet (run `/link`)',
                inline: false
              },
              {
                name: `Active Products (${uniqueProducts.length})`,
                value: productList,
                inline: false
              }
            ]
          })
        ]
      });
    }

    if (interaction.commandName === 'download') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const productId = interaction.options.getString('product', true).trim();

      const { data, error } = await supabase
        .from('licenses')
        .select('id')
        .eq('discord_user_id', interaction.user.id)
        .eq('product_id', productId)
        .eq('status', 'active')
        .limit(1);

      if (error) {
        console.error('[/download] Supabase licenses lookup failed:', formatDbError(error));
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Database Error',
              description: `Something broke checking your license: \`${error.message || error.code || 'check Render logs'}\``,
              color: COLORS.ERROR
            })
          ]
        });
      }

      if (!data || data.length === 0) {
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Not Licensed',
              description: `You do not have an active license for \`${productId}\`.`,
              color: COLORS.WARNING
            })
          ]
        });
      }

      const { product, attachment, missingFile } = getProductAttachment(productId);
      if (!product) {
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Unknown Product',
              description: `Product \`${productId}\` is not configured in \`products.json\`.`,
              color: COLORS.ERROR
            })
          ]
        });
      }
      if (!attachment) {
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Missing Product File',
              description: `Something broke: Product file \`${missingFile}\` is missing on the server.`,
              color: COLORS.ERROR
            })
          ]
        });
      }

      return interaction.editReply({
        embeds: [
          buildEmbed({
            title: `Download Ready: ${product.name || productId}`,
            description: product.description || 'Your licensed asset file is attached below.',
            color: COLORS.SUCCESS,
            fields: [
              { name: 'Product ID', value: `\`${productId}\``, inline: true },
              { name: 'File', value: `\`${path.basename(product.file_path)}\``, inline: true }
            ]
          })
        ],
        files: [attachment]
      });
    }

    if (interaction.commandName === 'grant') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const targetUser = interaction.options.getUser('discord_user', true);
      const productId = (interaction.options.getString('product') || DEFAULT_PRODUCT_ID).trim();

      const { data: linked, error: linkErr } = await supabase
        .from('linked_accounts')
        .select('roblox_user_id, roblox_username')
        .eq('discord_user_id', targetUser.id)
        .single();

      if (linkErr || !linked) {
        if (linkErr && linkErr.code !== 'PGRST116') {
          console.error('[/grant] Supabase linked_accounts lookup failed:', formatDbError(linkErr));
          return interaction.editReply({
            embeds: [
              buildEmbed({
                title: 'Database Error',
                description: `Something broke checking linked accounts: \`${linkErr.message || linkErr.code || 'check Render logs'}\``,
                color: COLORS.ERROR
              })
            ]
          });
        }
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'User Not Linked',
              description: `<@${targetUser.id}> hasn't logged in with Roblox via \`/link\` yet.`,
              color: COLORS.WARNING
            })
          ]
        });
      }

      const { error } = await supabase.from('licenses').insert({
        discord_user_id: targetUser.id,
        roblox_user_id: linked.roblox_user_id,
        product_id: productId,
        status: 'active'
      });

      if (error) {
        console.error('[/grant] Supabase licenses insert failed:', formatDbError(error));
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Grant Failed',
              description: `Something broke granting license: \`${error.message || error.code || 'check Render logs'}\``,
              color: COLORS.ERROR
            })
          ]
        });
      }

      const { product, attachment, missingFile } = getProductAttachment(productId);
      let deliveryNote = 'No file configured in `products.json`.';
      let fallbackFiles = [];

      if (product && !attachment) {
        deliveryNote = `Warning: File \`${missingFile}\` was not found in \`files/\`.`;
      } else if (product && attachment) {
        try {
          await targetUser.send({
            embeds: [
              buildEmbed({
                title: `New License Granted: ${product.name || productId}`,
                description: product.description || 'You have been granted access to a new product.',
                color: COLORS.SUCCESS,
                fields: [
                  { name: 'Product ID', value: `\`${productId}\``, inline: true },
                  { name: 'Roblox Account', value: `${linked.roblox_username} (\`${linked.roblox_user_id}\`)`, inline: true }
                ]
              })
            ],
            files: [attachment]
          });
          deliveryNote = `Sent \`${path.basename(product.file_path)}\` via DM.`;
        } catch (dmErr) {
          console.warn(`[/grant] Could not DM user ${targetUser.id}:`, dmErr.message);
          deliveryNote = 'DMs closed — attached file below instead (user can also run `/download`).';
          fallbackFiles = [attachment];
        }
      }

      return interaction.editReply({
        embeds: [
          buildEmbed({
            title: 'License Granted',
            description: `Granted **${product?.name || productId}** to <@${targetUser.id}>.`,
            color: COLORS.SUCCESS,
            thumbnail: targetUser.displayAvatarURL({ size: 256 }),
            fields: [
              { name: 'Product ID', value: `\`${productId}\``, inline: true },
              { name: 'Roblox Account', value: `${linked.roblox_username} (\`${linked.roblox_user_id}\`)`, inline: true },
              { name: 'File Delivery', value: deliveryNote, inline: false }
            ]
          })
        ],
        files: fallbackFiles
      });
    }

    if (interaction.commandName === 'revoke') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const targetUser = interaction.options.getUser('discord_user', true);
      const productFilter = interaction.options.getString('product')?.trim();

      let query = supabase
        .from('licenses')
        .update({ status: 'revoked' })
        .eq('discord_user_id', targetUser.id)
        .eq('status', 'active');

      if (productFilter) {
        query = query.eq('product_id', productFilter);
      }

      const { error } = await query;

      if (error) {
        console.error('[/revoke] Supabase licenses update failed:', formatDbError(error));
        return interaction.editReply({
          embeds: [
            buildEmbed({
              title: 'Revoke Failed',
              description: `Something broke revoking license: \`${error.message || error.code || 'check Render logs'}\``,
              color: COLORS.ERROR
            })
          ]
        });
      }

      return interaction.editReply({
        embeds: [
          buildEmbed({
            title: 'License Revoked',
            description: productFilter
              ? `Revoked active **${productFilter}** license for <@${targetUser.id}>.`
              : `Revoked all active licenses for <@${targetUser.id}>.`,
            color: COLORS.WARNING,
            thumbnail: targetUser.displayAvatarURL({ size: 256 }),
            fields: [
              { name: 'User', value: `<@${targetUser.id}>`, inline: true },
              { name: 'Scope', value: productFilter ? `\`${productFilter}\`` : 'All active products', inline: true }
            ]
          })
        ]
      });
    }
  } catch (err) {
    console.error(`[/${interaction.commandName}] Unexpected command crash:`, err);
    const errorEmbed = buildEmbed({
      title: 'Command Error',
      description: `Something broke while running \`/${interaction.commandName}\`: \`${err.message}\``,
      color: COLORS.ERROR
    });
    if (interaction.deferred || interaction.replied) {
      return interaction.editReply({ embeds: [errorEmbed] }).catch(() => {});
    }
    return interaction.reply({ embeds: [errorEmbed], flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

client.login(DISCORD_TOKEN.trim()).catch((err) => {
  console.error('[FATAL] Discord bot failed to log in:', err);
  process.exit(1);
});
