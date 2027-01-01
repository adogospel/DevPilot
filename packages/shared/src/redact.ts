export function redactText(text: string): string {
  return text
    .replace(/(?:sk-[a-z0-9_-]{20,}|gh[pousr]_[a-z0-9_]{20,}|github_pat_[a-z0-9_]{20,}|xox[a-z]-[a-z0-9-]{15,})/giu, '[REDACTED]')
    .replace(/(\b(?:password|secret|token|authorization|api[_-]?key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|(?:bearer\s+)?[^\s,;}]+)/giu,
      '$1[REDACTED]');
}
