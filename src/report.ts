/** Verdicts from a run, as terminal text, JSON, an HTML page and a share card. */
import { judge, VERDICTS, type ArmCounts, type Judgement, type Verdict } from "./stats.js";
import type { ArmName, RunResult } from "./run.js";

export interface RuleVerdict extends Judgement {
  agent: string;
  rule: string;
  n: number;
  text: string;
  with: ArmCounts;
  without: ArmCounts;
  none?: ArmCounts;
}

export interface Summary {
  run: RunResult;
  verdicts: RuleVerdict[];
  /** Per agent, rule IDs per verdict. */
  counts: Record<string, Record<Verdict, number>>;
  costUsd: number;
  seconds: number;
  errors: number;
}

function counts(result: RunResult, agent: string, rule: string, arm: ArmName): ArmCounts {
  const ts = result.trials.filter((t) => t.agent === agent && t.rule === rule && t.arm === arm);
  return { pass: ts.filter((t) => t.pass === true).length, n: ts.filter((t) => t.pass !== undefined).length, flaky: ts.filter((t) => t.flaky).length, errors: ts.filter((t) => t.error).length };
}

export function summarize(result: RunResult): Summary {
  const verdicts: RuleVerdict[] = [];
  const tested = [...new Set(result.trials.map((t) => t.rule))];
  for (const agent of result.agents)
    for (const r of result.rules.filter((x) => tested.includes(x.id))) {
      const w = counts(result, agent, r.id, "with");
      const wo = counts(result, agent, r.id, "without");
      const none = result.baseline ? counts(result, agent, r.id, "none") : undefined;
      verdicts.push({ agent, rule: r.id, n: r.n, text: r.text, with: w, without: wo, ...(none ? { none } : {}), ...judge(w, wo) });
    }
  const c: Summary["counts"] = {};
  for (const a of result.agents) c[a] = Object.fromEntries(VERDICTS.map((v) => [v.id, verdicts.filter((x) => x.agent === a && x.verdict === v.id).length])) as Record<Verdict, number>;
  return {
    run: result,
    verdicts,
    counts: c,
    costUsd: result.trials.reduce((s, t) => s + (t.costUsd ?? 0), 0),
    seconds: result.trials.reduce((s, t) => s + t.seconds, 0),
    errors: result.trials.filter((t) => t.error).length,
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const frac = (c: ArmCounts) => `${c.pass}/${c.n}`;

export interface TextStyle {
  plain: boolean;
  color: boolean;
}

/** The terminal report. */
export function renderText(s: Summary, style: TextStyle): string {
  const { run } = s;
  const paint = (code: string) => (t: string) => (style.color ? `\x1b[${code}m${t}\x1b[0m` : t);
  const bold = paint("1");
  const dim = paint("2");
  const dot = style.plain ? ", " : " · ";
  const out: string[] = [];
  for (const agent of run.agents) {
    const tested = s.verdicts.filter((v) => v.agent === agent);
    out.push(`${bold("ruleproof")}${dot}${run.entry}${dot}${run.rules.length} rules (${tested.length} tested)${dot}${agent}${dot}${run.trialsPerArm} trials per arm`, "");
    for (const v of VERDICTS) {
      const vs = tested.filter((x) => x.verdict === v.id);
      if (!vs.length) continue;
      const head = `  ${style.plain ? v.plain.padEnd(15) : `${v.symbol} ${v.word.padEnd(13)}`}${String(vs.length).padStart(3)}`;
      vs.forEach((x, i) => {
        const quote = `${x.rule} "${x.text.length > 46 ? `${x.text.slice(0, 45)}…` : x.text}"`;
        const nums = `with: ${frac(x.with)}  without: ${frac(x.without)}${x.none ? `  no rules: ${frac(x.none)}` : ""}`;
        const why = v.id === "inconclusive" || v.id === "inconsistent" ? dim(`  (${x.reason})`) : "";
        out.push(`${i === 0 ? head : " ".repeat(head.length)}   ${quote.padEnd(56)} ${nums}${why}`);
      });
    }
    out.push("");
  }
  const redundant = s.verdicts.filter((v) => v.verdict === "redundant" && v.agent === run.agents[0]);
  const saves = redundant.reduce((n, v) => n + (run.ruleTokens[v.rule] ?? 0), 0);
  out.push(`  Rules-file cost: ≈${run.rulesTokens.toLocaleString("en-US")} tokens per turn${redundant.length ? `${dot}removing redundant rules saves ≈${saves.toLocaleString("en-US")}` : ""}`);
  const lowConf = s.verdicts.some((v) => v.lowConfidence);
  if (lowConf) out.push(dim(`  Low confidence: under 10 trials per arm. 95% intervals are wide; --trials 10 or more narrows them.`));
  const reused = run.trials.filter((t) => t.cached).length;
  out.push(dim(`  ${run.trials.length}/${run.planned} trials${reused ? ` (${reused} reused from earlier runs)` : ""}${s.errors ? ` (${s.errors} failed, see logs)` : ""}${dot}${Math.round(s.seconds / 60)} agent-minutes${s.costUsd ? `${dot}$${s.costUsd.toFixed(2)} reported by the agent` : ""}`));
  if (run.stopped) out.push(`  Stopped early: ${run.stopped}. This report covers the finished trials.`);
  if (run.agents.length > 1) out.push("", renderCrossAgent(s, style));
  return out.join("\n");
}

/** A rule × agent table of verdicts. */
export function renderCrossAgent(s: Summary, style: TextStyle): string {
  const agents = s.run.agents;
  const rules = [...new Set(s.verdicts.map((v) => v.rule))];
  const cell = (v?: RuleVerdict) => (!v ? "—" : `${style.plain ? v.verdict : `${VERDICTS.find((x) => x.id === v.verdict)!.symbol} ${v.verdict}`} ${frac(v.with)}/${frac(v.without)}`);
  const width = 28;
  const lines = [`  ${"Rule".padEnd(10)}${agents.map((a) => a.padEnd(width)).join("")}`];
  for (const r of rules) lines.push(`  ${r.padEnd(10)}${agents.map((a) => cell(s.verdicts.find((v) => v.rule === r && v.agent === a)).padEnd(width)).join("")}`);
  const agree = rules.filter((r) => new Set(agents.map((a) => s.verdicts.find((v) => v.rule === r && v.agent === a)?.verdict)).size === 1).length;
  lines.push(`  Same verdict on every agent: ${agree} of ${rules.length} rules`);
  return lines.join("\n");
}

export function renderJson(s: Summary): string {
  return JSON.stringify(
    {
      id: s.run.id,
      entry: s.run.entry,
      agents: s.run.agents,
      trialsPerArm: s.run.trialsPerArm,
      planned: s.run.planned,
      finished: s.run.trials.length,
      stopped: s.run.stopped ?? null,
      costUsd: Math.round(s.costUsd * 10000) / 10000,
      rulesTokens: s.run.rulesTokens,
      counts: s.counts,
      verdicts: s.verdicts.map((v) => ({
        agent: v.agent,
        rule: v.rule,
        text: v.text,
        verdict: v.verdict,
        reason: v.reason,
        with: v.with,
        without: v.without,
        ...(v.none ? { none: v.none } : {}),
        withRate: v.withRate,
        withoutRate: v.withoutRate,
        withCi: v.withCi.map((x) => Math.round(x * 1000) / 1000),
        withoutCi: v.withoutCi.map((x) => Math.round(x * 1000) / 1000),
        p: Math.round(v.p * 10000) / 10000,
        lowConfidence: v.lowConfidence,
      })),
    },
    null,
    2,
  );
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The headline for the share card: honest, from the counts only. Never names the repository. */
export function headline(c: Record<Verdict, number>, entry: string): string {
  const name = entry.split("/").pop() ?? entry;
  const total = Object.values(c).reduce((a, b) => a + b, 0);
  const idle = c.redundant + c.ignored;
  if (total && idle * 2 >= total) return `${idle === total ? "None" : "Half"} of my ${name} ${idle === total ? "changes anything" : "does nothing"}`;
  return `${c.works} of ${total} rules in my ${name} change what the agent does`;
}

/** Share card (SVG, 1200×630): counts per verdict, no rule text, no repository name. */
export function renderCard(s: Summary): string {
  const agent = s.run.agents[0]!;
  const c = s.counts[agent]!;
  const rows = VERDICTS.filter((v) => c[v.id]).map((v, i) => {
    const color = { works: "#2da44e", redundant: "#8c959f", ignored: "#cf222e", inconsistent: "#bf8700", inconclusive: "#8250df" }[v.id];
    return `<rect x="80" y="${300 + i * 56}" width="24" height="24" rx="5" fill="${color}"/><text x="124" y="${320 + i * 56}" font-size="30" fill="#e6edf3">${c[v.id]} ${esc(v.word.toLowerCase())}</text>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" font-family="system-ui, -apple-system, Segoe UI, sans-serif">
<rect width="1200" height="630" fill="#0d1117"/>
<text x="80" y="150" font-size="56" font-weight="700" fill="#e6edf3">${esc(headline(c, s.run.entry))}</text>
<text x="80" y="215" font-size="28" fill="#9da7b3">${s.verdicts.filter((v) => v.agent === agent).length} rules tested on ${esc(agent)}, ${s.run.trialsPerArm} trials each with and without</text>
${rows.join("\n")}
<text x="80" y="590" font-size="24" fill="#9da7b3">ruleproof</text>
</svg>
`;
}

/** A self-contained HTML report: sortable, keyboard-accessible tables. */
export function renderHtml(s: Summary): string {
  const rows = s.verdicts
    .map((v) => {
      const meta = VERDICTS.find((x) => x.id === v.verdict)!;
      const ci = (x: [number, number]) => `${pct(x[0])}–${pct(x[1])}`;
      return `<tr><td>${esc(v.agent)}</td><td><code>${v.rule}</code></td><td>${esc(v.text)}</td><td data-sort="${VERDICTS.indexOf(meta)}">${meta.symbol} ${meta.word}${v.lowConfidence ? ' <span class="muted">(low confidence)</span>' : ""}</td><td data-sort="${v.withRate}">${frac(v.with)} <span class="muted">${ci(v.withCi)}</span></td><td data-sort="${v.withoutRate}">${frac(v.without)} <span class="muted">${ci(v.withoutCi)}</span></td>${s.run.baseline ? `<td>${v.none ? frac(v.none) : "—"}</td>` : ""}<td data-sort="${v.p}">${v.p.toFixed(3)}</td><td>${esc(v.reason)}</td></tr>`;
    })
    .join("\n");
  const head = ["Agent", "Rule", "Text", "Verdict", "With (95% CI)", "Without (95% CI)", ...(s.run.baseline ? ["No rules"] : []), "p", "Why"];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ruleproof report</title>
<style>
:root { --bg: #fff; --fg: #1b1f24; --muted: #59636e; --line: #d8dee4; --head: #f4f6f8; --accent: #0b5cad; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { --bg: #0d1117; --fg: #e6edf3; --muted: #9da7b3; --line: #2d333b; --head: #161b22; --accent: #6cb6ff; } }
body { margin: 0; padding: 24px 16px 48px; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1200px; margin: 0 auto; }
h1 { font-size: 26px; margin: 0 0 4px; }
.muted { color: var(--muted); }
.wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; margin-top: 16px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { background: var(--head); }
th button { all: unset; cursor: pointer; font-weight: 600; }
th button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
code { font: 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
</style>
</head>
<body>
<main>
<h1>ruleproof · ${esc(s.run.entry)}</h1>
<p class="muted">${esc(s.run.agents.join(", "))} · ${s.run.trialsPerArm} trials per arm · ${s.run.trials.length}/${s.run.planned} trials finished${s.run.stopped ? ` · stopped early: ${esc(s.run.stopped)}` : ""} · run ${esc(s.run.id)}</p>
<p>Each rule's probe ran with the full rules file and with that rule removed${s.run.baseline ? ", and with no rules file at all" : ""}. Works: at least 40 points better with the rule and Fisher p &lt; 0.1. Redundant: 80% or more either way. Ignored: 40% or less even with the rule. Fewer than 10 trials per arm is low confidence.</p>
<div class="wrap"><table id="t">
<thead><tr>${head.map((h, i) => `<th aria-sort="none"><button type="button" data-col="${i}">${h}</button></th>`).join("")}</tr></thead>
<tbody>
${rows}
</tbody>
</table></div>
<p class="muted">Rules-file cost: ≈${s.run.rulesTokens.toLocaleString("en-US")} tokens per turn.</p>
</main>
<script>
document.querySelectorAll("th button").forEach((b) => b.addEventListener("click", () => {
  const th = b.parentElement, col = Number(b.dataset.col), tbody = document.querySelector("#t tbody");
  const dir = th.getAttribute("aria-sort") === "ascending" ? "descending" : "ascending";
  document.querySelectorAll("th").forEach((x) => x.setAttribute("aria-sort", "none"));
  th.setAttribute("aria-sort", dir);
  const key = (tr) => { const td = tr.children[col]; const v = td.dataset.sort ?? td.textContent; return isNaN(Number(v)) ? v : Number(v); };
  [...tbody.rows].sort((a, b) => (key(a) > key(b) ? 1 : key(a) < key(b) ? -1 : 0) * (dir === "ascending" ? 1 : -1)).forEach((r) => tbody.appendChild(r));
}));
</script>
</body>
</html>
`;
}
