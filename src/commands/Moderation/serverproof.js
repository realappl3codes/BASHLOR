import {
  SlashCommandBuilder,
  PermissionFlagsBits,
  MessageFlags,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../utils/errorHandler.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import {
  SCENARIOS,
  runChecks,
  planFixes,
  scoreChecks,
  gradeFor,
  isGoodToGo,
} from '../../services/moderation/serverProofService.js';

const LABELS = { fail: 'FAIL', warn: 'WARN', unknown: 'NOT CHECKED' };
const COLORS = { A: 'success', B: 'success', C: 'warning', D: 'warning', F: 'error' };
// Discord rejects field values over 1024 characters.
const FIELD_LIMIT = 1024;
const FIX_BUTTON_ID = 'serverproof_fix';
const BUTTON_TIMEOUT_MS = 5 * 60_000;
const fixingGuilds = new Set();

// Join lines into one field value, saying how many did not fit.
function fitLines(lines) {
  let text = '';
  for (const [index, line] of lines.entries()) {
    if (text.length + line.length > FIELD_LIMIT - 30) {
      return `${text}...and ${lines.length - index} more.`;
    }
    text += `${line}\n`;
  }
  return text;
}

function describeScenario(checks) {
  const problems = checks
    .filter((check) => check.status !== 'pass')
    .sort((a, b) => b.weight - a.weight)
    .map((check) => `**${LABELS[check.status]}** ${check.title}\n${check.fix}`);
  return problems.length ? fitLines(problems) : 'All checks passed.';
}

// Read the server as it is right now.
async function inspect(client, guild) {
  await Promise.all([guild.fetch(), guild.roles.fetch(), guild.channels.fetch(), guild.members.fetchMe({ force: true })]);

  // Discord rate limits full member requests, so only ask when the cache is incomplete.
  let partialMembers = false;
  const members = guild.members.cache?.size >= guild.memberCount
    ? guild.members.cache
    : await guild.members.fetch({ time: 30_000 }).catch((error) => {
      logger.warn('ServerProof could not fetch all members', { guildId: guild.id, error: error.message });
      partialMembers = true;
      return guild.members.cache;
    });
  const autoModRules = await guild.autoModerationRules.fetch()
    .then((rules) => [...rules.values()])
    .catch(() => null);
  const config = await getGuildConfig(client, guild.id);

  const input = { client, guild, config, members: [...members.values()], autoModRules };
  return { checks: runChecks(input), fixes: planFixes(input), partialMembers };
}

function buildReport({ checks, partialMembers }, extraNotes = [], extraFields = []) {
  const score = scoreChecks(checks);
  const grade = gradeFor(score);
  const good = isGoodToGo(checks);

  const fields = Object.entries(SCENARIOS).map(([key, name]) => {
    const own = checks.filter((check) => check.scenario === key);
    const scenarioScore = scoreChecks(own);
    return {
      name: `${name}: ${scenarioScore === null ? 'not checked' : `${scenarioScore}/100`}`,
      value: describeScenario(own),
    };
  });

  const notes = [
    good ? '**You are good to go.**' : '**Not good to go yet.**',
    ...extraNotes,
    'This is a settings audit, not a live attack.',
    'I have no automatic anti-raid or anti-nuke: your staff and Discord AutoMod have to stop an attack.',
  ];
  if (partialMembers) notes.push('I could not load every member, so admin counts may be low.');

  return createEmbed({
    title: `Server Proof: grade ${grade} (${score}/100)`,
    description: notes.join('\n'),
    color: COLORS[grade],
  }).addFields(...fields, ...extraFields);
}

// The fixes change server-wide settings, so Manage Server or a mod role is not enough.
function canApplyFixes(interaction) {
  return interaction.guild.ownerId === interaction.user.id
    || Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator));
}

async function applyFixes(client, guild) {
  // Plan again from the current state: the report may be minutes old.
  const { fixes } = await inspect(client, guild);
  const done = [];
  const failed = [];
  for (const fix of fixes) {
    try {
      await fix.run();
      done.push(fix.label);
    } catch (error) {
      logger.warn('ServerProof fix failed', { guildId: guild.id, fix: fix.label, error: error.message });
      failed.push(`${fix.label} (${error.message})`);
    }
  }
  return { done, failed };
}

async function handleFixClick(button, interaction, client) {
  const { guild } = interaction;
  await button.deferUpdate();

  if (fixingGuilds.has(guild.id)) {
    await button.followUp({ content: 'A fix is already running for this server.', flags: MessageFlags.Ephemeral });
    return;
  }

  fixingGuilds.add(guild.id);
  try {
    await interaction.editReply({ components: [] });
    const { done, failed } = await applyFixes(client, guild);
    logger.info('ServerProof applied fixes', { guildId: guild.id, userId: interaction.user.id, done, failed });

    const result = await inspect(client, guild);
    const good = isGoodToGo(result.checks);
    const extraFields = [];
    if (done.length) extraFields.push({ name: 'What I changed', value: fitLines(done) });
    if (failed.length) extraFields.push({ name: 'What I could not change', value: fitLines(failed) });
    const notes = good ? [] : ['What is still listed below needs you to do it.'];

    await interaction.editReply({ embeds: [buildReport(result, notes, extraFields)], components: [] });
  } finally {
    fixingGuilds.delete(guild.id);
  }
}

export default {
  data: new SlashCommandBuilder()
    .setName('serverproof')
    .setDescription('Test how well this server would hold up against a raid or nuke, and fix weak spots')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false),
  category: 'moderation',
  // The report lists weak spots, so it must stay private: prefix replies are public.
  slashOnly: true,

  async execute(interaction, config, client) {
    const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    if (!deferSuccess) {
      logger.warn('ServerProof interaction defer failed', {
        userId: interaction.user.id,
        guildId: interaction.guildId,
        commandName: 'serverproof',
      });
      return;
    }

    try {
      const report = await inspect(client, interaction.guild);
      const fixable = !isGoodToGo(report.checks) && report.fixes.length > 0;
      const allowed = fixable && canApplyFixes(interaction);

      const extraFields = fixable
        ? [{ name: 'What I can do for you', value: fitLines(report.fixes.map((fix) => fix.label)) }]
        : [];
      const notes = fixable && !allowed ? ['An administrator can run this command to have me fix things.'] : [];
      const components = allowed
        ? [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(FIX_BUTTON_ID).setLabel('Let the bot do it for you').setStyle(ButtonStyle.Success),
        )]
        : [];

      await InteractionHelper.safeEditReply(interaction, {
        embeds: [buildReport(report, notes, extraFields)],
        components,
      });
      if (!allowed) return;

      const message = await interaction.fetchReply();
      const button = await message.awaitMessageComponent({
        filter: (click) => click.customId === FIX_BUTTON_ID && click.user.id === interaction.user.id,
        time: BUTTON_TIMEOUT_MS,
      }).catch(() => null);

      if (!button) {
        await interaction.editReply({ components: [] }).catch(() => {});
        return;
      }
      await handleFixClick(button, interaction, client);
    } catch (error) {
      logger.error('ServerProof command error:', error);
      await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'I could not finish the server check. Please try again.' });
    }
  },
};
