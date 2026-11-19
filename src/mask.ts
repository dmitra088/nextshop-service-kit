/**
 * "priya@example.com" → "pr***@example.com", for logs: enough to recognise an address, not enough to collect one.
 * Every log line that carries an email goes through it.
 */
export function maskEmail(email: string | null | undefined): string {
  if (!email) return "(none)";
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email.slice(0, Math.min(2, at))}***${email.slice(at)}`;
}
