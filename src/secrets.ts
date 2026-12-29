// Detects literal credentials in text. Memories are immutable, so a secret that gets in
// can only be removed by a manual break-glass procedure: reject it on the way in instead.
// References are fine: env var names, ${VARS}, file paths, and secret-manager URIs.

export type Finding = { rule: string; preview: string; line: number };

type Rule = { name: string; pattern: RegExp; group?: number; accept?: (value: string) => boolean };

const isReference = (v: string) =>
  /^[$<{%]/.test(v) || // $VAR, ${VAR}, <placeholder>, {{template}}, %VAR%
  /^[A-Z][A-Z0-9_]+$/.test(v) || // ENV_VAR_NAME
  /^(~|\.{0,2}\/)/.test(v) || // a path
  /^[a-z][a-z0-9+.-]*:\/\//.test(v) || // op://, vault://, keybase://
  /^(\*+|x+|\.\.\.)$/i.test(v);

const looksLikeSecretValue = (v: string) =>
  !isReference(v) && v.length >= 8 && ((/\d/.test(v) && /[a-z]/i.test(v)) || v.length >= 20);

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length);
  return bits;
}

// Ordered specific to generic: a span claimed by an earlier rule is not reported again.
const rules: Rule[] = [
  { name: "private_key", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/g },
  { name: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { name: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    name: "api_key",
    pattern: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|xox[abposr]-[A-Za-z0-9-]{10,})/g,
  },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  {
    name: "url_credentials",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:\/@]+:([^\s@\/]+)@/gi,
    group: 1,
    accept: (v) => !isReference(v),
  },
  {
    name: "assignment",
    pattern: /\b[A-Za-z0-9_]*(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?([^\s"'`,;]+)/gi,
    group: 1,
    accept: looksLikeSecretValue,
  },
  {
    name: "high_entropy",
    pattern: /[A-Za-z0-9_+=-]{32,}/g,
    accept: (v) => /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v) && entropy(v) >= 4,
  },
];

export function findSecrets(text: string): Finding[] {
  const findings: Finding[] = [];
  const claimed: Array<[number, number]> = [];
  for (const rule of rules) {
    for (const m of text.matchAll(rule.pattern)) {
      const value = m[rule.group ?? 0];
      if (value === undefined || (rule.accept && !rule.accept(value))) continue;
      const start = m.index + m[0].indexOf(value);
      const end = start + value.length;
      if (claimed.some(([s, e]) => start < e && end > s)) continue;
      claimed.push([start, end]);
      findings.push({ rule: rule.name, preview: `${value.slice(0, 4)}… (${value.length} chars)`, line: text.slice(0, start).split("\n").length });
    }
  }
  return findings;
}
