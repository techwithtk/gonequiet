import type { Confidence } from './types.js';

export interface Config {
  n8nUrl: string;
  n8nApiKey: string;
  /** Base used for workflow links in alerts and on the status page. */
  n8nPublicUrl: string;
  port: number;
  host: string;
  pollSeconds: number;
  stateFile: string;
  /** Instance timezone (n8n's GENERIC_TIMEZONE). The public API does not expose it. */
  timezone: string;
  graceSeconds: number;
  errorStreak: number;
  unreachableAfter: number;
  minConfidence: Exclude<Confidence, 'exact' | 'learning' | 'none'>;
  minSamples: number;
  backfill: number;
  ignore: string[];
  ignoreTag: string;
  outputCheck: string[];
  outputCheckTag: string;
  outputBaselineRuns: number;
  outputConsecutive: number;
  digestOver: number;
  publicUrl: string | null;
  basicAuth: string | null;
  webhookUrl: string | null;
  slackWebhookUrl: string | null;
  discordWebhookUrl: string | null;
  telegramBotToken: string | null;
  telegramChatId: string | null;
  telegramApiBase: string;
}

export class ConfigError extends Error {}

function int(env: NodeJS.ProcessEnv, key: string, def: number, min: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) {
    throw new ConfigError(`${key} must be a number >= ${min}, got "${raw}"`);
  }
  return Math.floor(n);
}

function list(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function opt(raw: string | undefined): string | null {
  const v = (raw ?? '').trim();
  return v === '' ? null : v;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const n8nUrl = (env.N8N_URL ?? '').trim().replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  const n8nApiKey = (env.N8N_API_KEY ?? '').trim();
  if (!n8nUrl) throw new ConfigError('N8N_URL is required, for example http://localhost:5678');
  if (!/^https?:\/\//.test(n8nUrl)) throw new ConfigError('N8N_URL must start with http:// or https://');
  if (!n8nApiKey) throw new ConfigError('N8N_API_KEY is required (n8n: Settings > n8n API > Create an API key)');

  // n8n's own default for GENERIC_TIMEZONE is America/New_York.
  const timezone = (env.GQ_TIMEZONE ?? env.GENERIC_TIMEZONE ?? 'America/New_York').trim();
  if (!isValidTimezone(timezone)) throw new ConfigError(`GQ_TIMEZONE "${timezone}" is not a valid IANA timezone`);

  const minConfidence = (env.GQ_MIN_CONFIDENCE ?? 'medium').trim().toLowerCase();
  if (minConfidence !== 'low' && minConfidence !== 'medium' && minConfidence !== 'high') {
    throw new ConfigError('GQ_MIN_CONFIDENCE must be low, medium or high');
  }

  const telegramBotToken = opt(env.GQ_TELEGRAM_BOT_TOKEN);
  const telegramChatId = opt(env.GQ_TELEGRAM_CHAT_ID);
  if ((telegramBotToken === null) !== (telegramChatId === null)) {
    throw new ConfigError('Telegram needs both GQ_TELEGRAM_BOT_TOKEN and GQ_TELEGRAM_CHAT_ID');
  }

  const basicAuth = opt(env.GQ_BASIC_AUTH);
  if (basicAuth !== null && !basicAuth.includes(':')) {
    throw new ConfigError('GQ_BASIC_AUTH must look like user:password');
  }

  return {
    n8nUrl,
    n8nApiKey,
    n8nPublicUrl: (opt(env.GQ_N8N_PUBLIC_URL) ?? n8nUrl).replace(/\/+$/, ''),
    port: int(env, 'GQ_PORT', 8377, 0),
    host: (env.GQ_HOST ?? '0.0.0.0').trim(),
    pollSeconds: int(env, 'GQ_POLL_SECONDS', 60, 5),
    stateFile: (env.GQ_STATE_FILE ?? './data/state.json').trim(),
    timezone,
    graceSeconds: int(env, 'GQ_GRACE_SECONDS', 120, 0),
    errorStreak: int(env, 'GQ_ERROR_STREAK', 3, 1),
    unreachableAfter: int(env, 'GQ_UNREACHABLE_AFTER', 3, 1),
    minConfidence,
    minSamples: int(env, 'GQ_MIN_SAMPLES', 8, 3),
    backfill: Math.min(int(env, 'GQ_BACKFILL', 100, 1), 250),
    ignore: list(env.GQ_IGNORE),
    ignoreTag: (env.GQ_IGNORE_TAG ?? 'gonequiet-ignore').trim(),
    outputCheck: list(env.GQ_OUTPUT_CHECK),
    outputCheckTag: (env.GQ_OUTPUT_CHECK_TAG ?? 'gonequiet-output').trim(),
    outputBaselineRuns: int(env, 'GQ_OUTPUT_BASELINE_RUNS', 5, 2),
    outputConsecutive: int(env, 'GQ_OUTPUT_CONSECUTIVE', 2, 1),
    digestOver: int(env, 'GQ_DIGEST_OVER', 5, 1),
    publicUrl: opt(env.GQ_PUBLIC_URL)?.replace(/\/+$/, '') ?? null,
    basicAuth,
    webhookUrl: opt(env.GQ_WEBHOOK_URL),
    slackWebhookUrl: opt(env.GQ_SLACK_WEBHOOK_URL),
    discordWebhookUrl: opt(env.GQ_DISCORD_WEBHOOK_URL),
    telegramBotToken,
    telegramChatId,
    telegramApiBase: (env.GQ_TELEGRAM_API_BASE ?? 'https://api.telegram.org').trim().replace(/\/+$/, ''),
  };
}

/** Does a workflow match an id-or-name list ("*" matches everything)? */
export function matchesList(listValues: string[], wf: { id: string; name: string }): boolean {
  if (listValues.includes('*')) return true;
  const name = wf.name.toLowerCase();
  return listValues.some((v) => v === wf.id || v.toLowerCase() === name);
}
