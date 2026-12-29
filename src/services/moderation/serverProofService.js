// Audit of how well a server would hold up against a raid or a nuke, plus the fixes the bot
// can apply itself. runChecks only reads; planFixes changes nothing until a fix's run() is called.

import {
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleTriggerType,
  ChannelType,
  GuildMFALevel,
  GuildVerificationLevel,
  PermissionFlagsBits,
  PermissionsBitField,
} from 'discord.js';
import { resolveLogChannel, setLogChannel, setLoggingEnabled } from '../loggingService.js';

export const SCENARIOS = {
  raid: 'Raid (mass joins and spam)',
  nuke: 'Nuke (rogue or hacked admin, mod or bot)',
  response: 'Response (can you stop it and see it)',
};

// Permissions that let one account wreck a server.
const DESTRUCTIVE = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.KickMembers,
];

const isDestructive = (permissions) => DESTRUCTIVE.some((flag) => permissions.has(flag, false));

// Up to `limit` names, for showing which roles or bots caused a finding.
function nameList(items, limit = 5) {
  const names = items.slice(0, limit).map((item) => item.user?.username ?? item.name);
  const extra = items.length - names.length;
  return names.join(', ') + (extra > 0 ? ` and ${extra} more` : '');
}

/**
 * Run every check. `status` is 'pass', 'warn', 'fail' or 'unknown' (could not be read).
 * @param {object} input
 * @param {import('discord.js').Guild} input.guild
 * @param {object} input.config guild config from the database
 * @param {Array} input.members guild members (the full list when it could be fetched)
 * @param {Array|null} input.autoModRules AutoMod rules, or null when the bot cannot read them
 */
export function runChecks({ guild, config, members, autoModRules }) {
  const checks = [];
  const add = (scenario, weight, status, title, fix) => checks.push({ scenario, weight, status, title, fix });

  const everyone = guild.roles.everyone;
  const me = guild.members.me;
  const roles = [...guild.roles.cache.values()].filter((role) => role.id !== everyone.id);
  const channels = [...guild.channels.cache.values()];

  // Raid
  const level = guild.verificationLevel;
  add('raid', 3,
    level >= GuildVerificationLevel.High ? 'pass' : level === GuildVerificationLevel.Medium ? 'warn' : 'fail',
    'Verification level for new accounts',
    'Server Settings > Safety Setup: set verification level to High.');

  const gate = config?.verification?.enabled && !config.verification.autoVerify?.enabled;
  add('raid', 2, gate ? 'pass' : 'warn',
    'Verification gate before new members can talk',
    'Set up /verification and hide channels from unverified members.');

  if (autoModRules === null) {
    add('raid', 3, 'unknown', 'AutoMod rules', 'Give me Manage Server so I can read them.');
    add('raid', 2, 'unknown', 'Mention spam protection', 'Give me Manage Server so I can read it.');
  } else {
    const enabled = autoModRules.filter((rule) => rule.enabled);
    const has = (type) => enabled.some((rule) => rule.triggerType === type);
    add('raid', 3,
      has(AutoModerationRuleTriggerType.Spam) ? 'pass' : enabled.length ? 'warn' : 'fail',
      'AutoMod spam filter',
      'Server Settings > AutoMod: turn on "Block suspected spam content".');
    add('raid', 2, has(AutoModerationRuleTriggerType.MentionSpam) ? 'pass' : 'fail',
      'AutoMod mention spam limit',
      'Server Settings > AutoMod: turn on "Block mention spam".');
  }

  const canPingEveryone = everyone.permissions.has(PermissionFlagsBits.MentionEveryone, false)
    || channels.some((channel) => channel.permissionOverwrites?.cache.get(everyone.id)?.allow.has(PermissionFlagsBits.MentionEveryone));
  add('raid', 3, canPingEveryone ? 'fail' : 'pass',
    'Members cannot ping @everyone',
    'Remove "Mention @everyone" from the @everyone role and channel overrides.');

  add('raid', 1, everyone.permissions.has(PermissionFlagsBits.CreateInstantInvite, false) ? 'warn' : 'pass',
    'Invite creation is limited',
    'Remove "Create Invite" from @everyone.');

  // Nuke
  const everyoneDanger = isDestructive(everyone.permissions)
    || channels.some((channel) => {
      const allow = channel.permissionOverwrites?.cache.get(everyone.id)?.allow;
      return allow && isDestructive(allow);
    });
  add('nuke', 5, everyoneDanger ? 'fail' : 'pass',
    '@everyone has no destructive permissions',
    'Remove Manage/Ban/Kick/Administrator from @everyone and channel overrides.');

  const humansWithAdmin = members.filter((member) =>
    !member.user.bot && member.id !== guild.ownerId && member.permissions.has(PermissionFlagsBits.Administrator));
  add('nuke', 4,
    humansWithAdmin.length <= 2 ? 'pass' : humansWithAdmin.length <= 5 ? 'warn' : 'fail',
    `${humansWithAdmin.length} people besides the owner have Administrator`,
    'Keep Administrator to 2 people at most; give staff only what they need.');

  const adminBots = members.filter((member) =>
    member.user.bot && member.id !== me.id && member.permissions.has(PermissionFlagsBits.Administrator));
  add('nuke', 4,
    adminBots.length === 0 ? 'pass' : adminBots.length === 1 ? 'warn' : 'fail',
    adminBots.length ? `Other bots with Administrator: ${nameList(adminBots)}` : 'No other bots have Administrator',
    'Replace Administrator on bots with the specific permissions they use.');

  const webhookRoles = roles.filter((role) => !role.managed
    && role.permissions.has(PermissionFlagsBits.ManageWebhooks, false)
    && !role.permissions.has(PermissionFlagsBits.Administrator));
  add('nuke', 2, webhookRoles.length === 0 && !everyone.permissions.has(PermissionFlagsBits.ManageWebhooks, false) ? 'pass' : 'warn',
    webhookRoles.length ? `Roles that can create webhooks: ${nameList(webhookRoles)}` : 'Webhook creation is limited',
    'Remove "Manage Webhooks" from roles that do not need it.');

  add('nuke', 4, guild.mfaLevel === GuildMFALevel.Elevated ? 'pass' : 'fail',
    '2FA required for moderator actions',
    'The owner can turn this on under Server Settings > Safety Setup.');

  // Response
  const missing = [
    ['Ban Members', PermissionFlagsBits.BanMembers],
    ['Kick Members', PermissionFlagsBits.KickMembers],
    ['Moderate Members', PermissionFlagsBits.ModerateMembers],
    ['Manage Roles', PermissionFlagsBits.ManageRoles],
    ['Manage Channels', PermissionFlagsBits.ManageChannels],
  ].filter(([, flag]) => !me.permissions.has(flag)).map(([name]) => name);
  add('response', 4, missing.length === 0 ? 'pass' : missing.length <= 2 ? 'warn' : 'fail',
    missing.length ? `I am missing: ${missing.join(', ')}` : 'I have the permissions to act on attackers',
    'Grant those permissions to my role.');

  const above = roles.filter((role) =>
    role.id !== me.roles.highest.id && role.position > me.roles.highest.position && isDestructive(role.permissions));
  add('response', 4, above.length === 0 ? 'pass' : 'warn',
    above.length ? `Powerful roles above mine that I cannot act on: ${nameList(above)}` : 'My role is above every powerful role',
    'Drag my role above staff and bot roles you want me to act on.');

  add('response', 3, config?.logging?.enabled && resolveLogChannel(config, 'audit') ? 'pass' : 'fail',
    'Audit logging to a channel',
    'Set it up with /logging.');

  return checks;
}

const CREDIT = { pass: 1, warn: 0.5, fail: 0 };

// Weighted percentage of the checks that could be read; null when none could.
export function scoreChecks(checks) {
  const known = checks.filter((check) => check.status !== 'unknown');
  const total = known.reduce((sum, check) => sum + check.weight, 0);
  if (!total) return null;
  return Math.round((known.reduce((sum, check) => sum + check.weight * CREDIT[check.status], 0) / total) * 100);
}

export function gradeFor(score) {
  if (score >= 90) return 'A';
  if (score >= 75) return 'B';
  if (score >= 60) return 'C';
  if (score >= 40) return 'D';
  return 'F';
}

// Good enough that nothing needs doing: no failed or unreadable check and grade A.
export function isGoodToGo(checks) {
  return checks.every((check) => check.status === 'pass' || check.status === 'warn') && scoreChecks(checks) >= 90;
}

const AUTOMOD_RULES = [
  { type: AutoModerationRuleTriggerType.Spam, name: 'Block spam', label: 'Turn on the AutoMod spam filter' },
  {
    type: AutoModerationRuleTriggerType.MentionSpam,
    name: 'Block mention spam',
    label: 'Turn on the AutoMod mention limit (5 per message)',
    triggerMetadata: { mentionTotalLimit: 5 },
  },
];

const flagNames = (flags) => new PermissionsBitField(flags).toArray().join(', ');

/**
 * The changes the bot can safely make for this server. It never touches members, other bots'
 * Administrator or role order: those can lock staff out or break bots, so a person decides.
 * Takes the same input as runChecks, plus the database client.
 * @returns {Array<{label: string, run: () => Promise<void>}>}
 */
export function planFixes({ client, guild, config, autoModRules }) {
  const fixes = [];
  const add = (label, run) => fixes.push({ label, run });
  const reason = '/serverproof fix';
  const everyone = guild.roles.everyone;
  const me = guild.members.me;

  if (guild.verificationLevel < GuildVerificationLevel.High) {
    add('Set the verification level to High (new members wait 10 minutes before talking)',
      () => guild.setVerificationLevel(GuildVerificationLevel.High, reason));
  }

  if (autoModRules !== null) {
    for (const { type, name, label, triggerMetadata } of AUTOMOD_RULES) {
      const existing = autoModRules.filter((rule) => rule.triggerType === type);
      if (existing.some((rule) => rule.enabled)) continue;
      // Discord allows one rule of each of these types, so re-enable it if it is there.
      add(label, () => (existing.length
        ? existing[0].setEnabled(true, reason)
        : guild.autoModerationRules.create({
          name,
          eventType: AutoModerationRuleEventType.MessageSend,
          triggerType: type,
          triggerMetadata,
          actions: [{ type: AutoModerationActionType.BlockMessage }],
          enabled: true,
          reason,
        })));
    }
  }

  const unsafe = [PermissionFlagsBits.MentionEveryone, ...DESTRUCTIVE];
  const fromRole = [...unsafe, PermissionFlagsBits.CreateInstantInvite]
    .filter((flag) => everyone.permissions.has(flag, false));
  if (fromRole.length) {
    add(`Remove from @everyone: ${flagNames(fromRole)}`,
      () => everyone.setPermissions(new PermissionsBitField(everyone.permissions.bitfield).remove(fromRole), reason));
  }

  for (const channel of guild.channels.cache.values()) {
    const allow = channel.permissionOverwrites?.cache.get(everyone.id)?.allow;
    const flags = allow ? unsafe.filter((flag) => allow.has(flag, false)) : [];
    if (!flags.length) continue;
    const edits = Object.fromEntries(new PermissionsBitField(flags).toArray().map((name) => [name, null]));
    add(`Remove @everyone override in #${channel.name}: ${flagNames(flags)}`,
      () => channel.permissionOverwrites.edit(everyone, edits, { reason }));
  }

  for (const role of guild.roles.cache.values()) {
    if (role.id === everyone.id || role.managed || role.position >= me.roles.highest.position) continue;
    if (role.permissions.has(PermissionFlagsBits.Administrator)) continue;
    if (!role.permissions.has(PermissionFlagsBits.ManageWebhooks, false)) continue;
    add(`Remove Manage Webhooks from the ${role.name} role`, () => role.setPermissions(
      new PermissionsBitField(role.permissions.bitfield).remove(PermissionFlagsBits.ManageWebhooks), reason));
  }

  const logChannel = resolveLogChannel(config, 'audit');
  if (logChannel && guild.channels.cache.has(logChannel)) {
    if (!config.logging?.enabled) {
      add('Turn audit logging back on', async () => {
        if (!await setLoggingEnabled(client, guild.id, true)) throw new Error('Could not save the setting');
      });
    }
  } else {
    add('Create a private #server-logs channel and log events there', async () => {
      const staffRole = guild.roles.cache.get(config.modRole);
      const channel = await guild.channels.create({
        name: 'server-logs',
        type: ChannelType.GuildText,
        permissionOverwrites: [
          { id: everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
          {
            id: me.id,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks],
          },
          ...(staffRole
            ? [{ id: staffRole.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] }]
            : []),
        ],
        reason,
      });
      const saved = await setLogChannel(client, guild.id, 'audit', channel.id)
        && await setLoggingEnabled(client, guild.id, true);
      if (!saved) throw new Error('Created the channel but could not save the setting');
    });
  }

  return fixes;
}
