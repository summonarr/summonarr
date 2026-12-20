import { translatorFor } from "@/lib/i18n/server-locale";
import { discordUserOf, type CommandContext, type CommandInteraction } from "../types";
import { editOriginal, interactionLocale, interactionTranslatorSync } from "../reply";
import { holdsAutoApproveRole, loadDiscordCommandSettings } from "../request-gates";
import { handleIssueCommand } from "./issue";
import { handleLinkCommand } from "./link";
import { handleRecentCommand } from "./recent";
import { handleRequestCommand } from "./request";
import { handleStatusCommand } from "./status";
import { handleWatchlistCommand } from "./watchlist";

// Slash-command registry: command name → handler. An unknown name is a silent
// no-op (the deferred reply is left as is), exactly as the old else-if chain.
const COMMAND_HANDLERS: Record<string, (ctx: CommandContext) => Promise<void>> = {
  request: handleRequestCommand,
  status: handleStatusCommand,
  link: handleLinkCommand,
  watchlist: handleWatchlistCommand,
  issue: handleIssueCommand,
  recent: handleRecentCommand,
};

export async function handleCommand(interaction: CommandInteraction): Promise<void> {
  const appId = interaction.application_id;
  const token = interaction.token;
  const data = interaction.data;
  const discordUser = discordUserOf(interaction);
  // Every pending row and result button is keyed on the interaction id and the
  // invoker: a payload missing either is refused rather than keyed on
  // `undefined`, where two such interactions would share one row.
  if (!discordUser || typeof interaction.id !== "string" || interaction.id.length === 0) {
    await editOriginal(appId, token, { content: interactionTranslatorSync(interaction)("notify.bot.unexpected") }).catch(() => {});
    return;
  }
  const interactionId = interaction.id;
  const discordUserId = discordUser.id;
  const discordUsername = discordUser.username;
  const commandName = data.name;

  const channelId = interaction.channel_id;
  const memberRoles: string[] = interaction.member?.roles ?? [];
  const locale = await interactionLocale(interaction, discordUserId);
  const t = translatorFor(locale);

  // A failed read here propagates: the caller's timeout wrapper reports it to the user.
  // One query for the three keys: each command would otherwise take three of
  // the pool's connections before any rate limit runs.
  const settings = await loadDiscordCommandSettings();
  const welcomeChannelId = settings.welcomeChannelId;
  const requireLinked = settings.requireLinked;
  const isExemptByRole = holdsAutoApproveRole(settings.autoApproveRoles, memberRoles);

  if (welcomeChannelId && channelId) {
    const inWelcome = channelId === welcomeChannelId;
    if (commandName === "link" && !inWelcome) {
      await editOriginal(appId, token, { content: t("notify.bot.linkWelcomeOnly") }).catch(() => {});
      return;
    }
    // The welcome channel is for /link alone; every other command is refused there.
    if (commandName !== "link" && inWelcome) {
      await editOriginal(appId, token, { content: t("notify.bot.commandNotHere", { command: commandName }) }).catch(() => {});
      return;
    }
  }

  const ctx: CommandContext = {
    interaction, t, locale, appId, token, interactionId, discordUserId, discordUsername, data, requireLinked, isExemptByRole,
  };

  try {
    const handler = Object.hasOwn(COMMAND_HANDLERS, commandName) ? COMMAND_HANDLERS[commandName] : undefined;
    if (handler) await handler(ctx);
  } catch (err) {
    console.error("[interactions] handleCommand error:", err);
    await editOriginal(appId, token, { content: t("notify.bot.unexpected") }).catch(() => {});
  }
}
