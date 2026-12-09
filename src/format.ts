/** "45 s", "12 min", "3.5 h", "2 days" */
export function humanDuration(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < 90_000) return `${Math.max(1, Math.round(abs / 1000))} s`;
  if (abs < 90 * 60_000) return `${Math.round(abs / 60_000)} min`;
  if (abs < 36 * 3_600_000) {
    const h = abs / 3_600_000;
    return `${h >= 10 ? Math.round(h) : Math.round(h * 10) / 10} h`;
  }
  const d = abs / 86_400_000;
  return `${d >= 10 ? Math.round(d) : Math.round(d * 10) / 10} days`;
}

/** "2026-12-08 14:05 UTC" style timestamp in a given timezone. */
export function stamp(ms: number, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${get('timeZoneName')}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}
