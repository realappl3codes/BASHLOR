import { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../utils/errorHandler.js';
import { SCENARIOS, runChecks, scoreChecks, gradeFor } from '../../services/moderation/serverProofService.js';

const LABELS = { fail: 'FAIL', warn: 'WARN', unknown: 'NOT CHECKED' };
const COLORS = { A: 'success', B: 'success', C: 'warning', D: 'warning', F: 'error' };
// Discord rejects field values over 1024 characters.
const FIELD_LIMIT = 1024;

function describeScenario(checks) {
  const problems = checks
    .filter((check) => check.status !== 'pass')
    .sort((a, b) => b.weight - a.weight);
  if (!problems.length) return 'All checks passed.';

  let text = '';
  for (const [index, check] of problems.entries()) {
    const line = `**${LABELS[check.status]}** ${check.title}\n${check.fix}\n`;
    if (text.length + line.length > FIELD_LIMIT - 30) {
      return `${text}...and ${problems.length - index} more.`;
    }
    text += line;
  }
  return text;
}

export default {
  data: new SlashCommandBuilder()
    .setName('serverproof')
    .setDescription('Test how well this server would hold up against a raid or nuke (changes nothing)')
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
      const { guild } = interaction;
      await guild.members.fetchMe();

      let partialMembers = false;
      const members = await guild.members.fetch({ time: 30_000 }).catch((error) => {
        logger.warn('ServerProof could not fetch all members', { guildId: guild.id, error: error.message });
        partialMembers = true;
        return guild.members.cache;
      });
      const autoModRules = await guild.autoModerationRules.fetch()
        .then((rules) => [...rules.values()])
        .catch(() => null);

      const checks = runChecks({ guild, config, members: [...members.values()], autoModRules });
      const score = scoreChecks(checks);
      const grade = gradeFor(score);

      const fields = Object.entries(SCENARIOS).map(([key, name]) => {
        const own = checks.filter((check) => check.scenario === key);
        const scenarioScore = scoreChecks(own);
        return {
          name: `${name}: ${scenarioScore === null ? 'not checked' : `${scenarioScore}/100`}`,
          value: describeScenario(own),
        };
      });

      const notes = [
        'This is a settings audit, not a live attack. Nothing was changed.',
        'I have no automatic anti-raid or anti-nuke: your staff and Discord AutoMod have to stop an attack.',
      ];
      if (partialMembers) notes.push('I could not load every member, so admin counts may be low.');

      const embed = createEmbed({
        title: `Server Proof: grade ${grade} (${score}/100)`,
        description: notes.join('\n'),
        color: COLORS[grade],
      }).addFields(fields);

      await InteractionHelper.safeEditReply(interaction, { embeds: [embed] });
    } catch (error) {
      logger.error('ServerProof command error:', error);
      await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'I could not finish the server check. Please try again.' });
    }
  },
};
