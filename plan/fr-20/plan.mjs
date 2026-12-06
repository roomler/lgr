#!/usr/bin/env bun
// The plan of FR-20's remaining work, as code. See plan/fr-20/README.md.
//
//   bun plan/fr-20/plan.mjs lint                     does the plan hold together?
//   bun plan/fr-20/plan.mjs waves                    the waves, with size, node hours and what each block waits for
//   bun plan/fr-20/plan.mjs ticket <id>              the text of a block's ticket
//   bun plan/fr-20/plan.mjs tracking                 the text of the ticket that holds them all
//   bun plan/fr-20/plan.mjs tickets [--apply]        hold the tracker against the plan; --apply writes what differs
//   bun plan/fr-20/plan.mjs ready <id> [--offline] [--mine] [--run]
//                                                    may a block start? 0 yes, 1 no, 3 not asked, 2 could not run.
//                                                    --run: may its run on real nodes be booked now?
//   bun plan/fr-20/plan.mjs take <id> --as <name>    the ready check, then the ticket is assigned and says who took it
//   bun plan/fr-20/plan.mjs owners <id> --pr <repo>#<n> | --files <path>...
//                                                    hold a change against the ownership map
//   bun plan/fr-20/plan.mjs tick <id> <line> --by script|verifier|node --evidence <text>
//                                                    tick a checklist line, with its evidence as a comment
//   bun plan/fr-20/plan.mjs done <id>                close a block whose every line is ticked, label what it unblocked
//   bun plan/fr-20/plan.mjs board [--post]           every block with its state and its ticks; --post edits the board comment
//   bun plan/fr-20/plan.mjs next [--apply]           which tickets carry the trigger label, by the plan and the tracker
//
// Nothing here calls a model. The tracker is GitHub, reached through `gh` with the token in GH_TOKEN.
// The shape follows Hive's own plan tooling (blocks as data, one ownership map, tickets rendered from both).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import BLOCKS, { PHASES, BOXES, OPEN, DECIDED } from "./blocks.mjs";
import OWNERS from "./owners.toml";

export const REPO = "gjovanov/lgr";
export const FEATURE = 159;
export const TRIGGER_LABEL = "ready-for-agent";
export const TRACKING_TITLE = "FR-20: build plan for the remaining work";
const marker = (id) => `<!-- fr20-block: ${id} -->`;
const BOARD_MARKER = "<!-- fr20-board -->";

// Planning constants, taken from Hive's plan/rates.mjs so that the two plans can be read side by side.
const UNIT_HOURS = 2;
const RATES = { max: 14, deep: 12, standard: 10, fast: 1.5, bulk: 1.5 };
const TIERS = ["max", "deep", "standard", "fast", "bulk"];
const MIXES = {
  standard: { deep: 0.25, standard: 0.65, fast: 0.1 },
  contract: { deep: 0.7, standard: 0.25, fast: 0.05 },
  critical: { max: 0.4, deep: 0.25, standard: 0.3, fast: 0.05 },
  platform: { deep: 0.35, standard: 0.6, fast: 0.05 },
  accept: { deep: 0.5, standard: 0.4, fast: 0.1 },
};
const CLASSES = {
  A: { low: 0.7, high: 1.3, says: "code over known contracts, proven by tests" },
  B: { low: 0.7, high: 1.6, says: "integration, a surface, or work that differs per operating system" },
  C: { low: 0.6, high: 2.0, says: "depends on real machines, a network, signing or another party" },
};
const WALL = { fixedHours: 1.5, hoursPerUnitPerWorker: 1.8 };
const CHECKERS = ["script", "verifier", "node", "person"];
const LAYERS = ["static", "unit", "contract", "integration", "end to end", "node", "soak", "live"];
const WORKFLOWS = ["block", "field-lane", "rollout", "parked"];
// An en dash and an em dash, by their code points, so that this file holds neither.
const DASHES = new RegExp("[" + String.fromCharCode(0x2013, 0x2014) + "]");

const sum = (a) => a.reduce((x, y) => x + y, 0);
const round = (x, step = 1) => Math.round(x / step) * step;
const money = (x) => "$" + (x >= 1000 ? round(x, 10).toLocaleString("en-US") : String(round(x, x >= 100 ? 5 : 1)));
const size = (x) => String(round(x, 0.5));
const dur = (h) => (h >= 24 ? round(h / 12, 0.5) + " build days" : round(h, 0.5) + " h");
const personTime = (m) => (m >= 90 ? round(m / 60, 0.5) + " h" : m + " min");
const percent = (x) => Math.round(x * 100) + " %";
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
const cell = (s) => String(s).replace(/\|/g, "\\|");
const and = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

// ---- the ownership map -------------------------------------------------------------------------

// A pattern is `<workspace>:<path>`. `**` stands for anything below, `*` for one name or a part of one.
const literal = (p) => p.replace(/\*.*$/, "");
const overlap = (a, b) => literal(a).startsWith(literal(b)) || literal(b).startsWith(literal(a));
const matcher = (p) => new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*") + "$", "i");
export function ownerOf(file) {
  const blocks = Object.entries(OWNERS.blocks).filter(([, o]) => (o.paths || []).some((p) => matcher(p).test(file))).map(([id]) => id);
  const shared = (OWNERS.shared || []).filter((s) => s.paths.some((p) => matcher(p).test(file)));
  return { blocks, shared };
}

// ---- load, check, estimate ---------------------------------------------------------------------

export function load() {
  const problems = [];
  const blocks = BLOCKS.map((b) => ({ deps: [], after: [], out: [], constraints: [], needs: [], open: [], refs: [], tests: [], nodes: [], boxes: [], closes: [], labels: [], ...b }));
  const byId = Object.fromEntries(blocks.map((b) => [b.id, b]));
  const seen = new Set();
  for (const b of blocks) {
    if (seen.has(b.id)) problems.push(`${b.id}: id used twice`);
    seen.add(b.id);
    for (const k of ["title", "goal", "area", "klass", "mix", "workflow"]) if (!b[k]) problems.push(`${b.id}: no ${k}`);
    if (!PHASES[b.phase]) problems.push(`${b.id}: unknown phase ${b.phase}`);
    if (!CLASSES[b.klass]) problems.push(`${b.id}: unknown class ${b.klass}`);
    if (!MIXES[b.mix]) problems.push(`${b.id}: unknown mix ${b.mix}`);
    if (!WORKFLOWS.includes(b.workflow)) problems.push(`${b.id}: unknown workflow ${b.workflow}`);
    if (!(b.tasks || []).length) problems.push(`${b.id}: no steps`);
    for (const [n] of b.tasks || []) if (!(n > 0) || (n * 2) % 1 !== 0) problems.push(`${b.id}: a step size has to be a multiple of 0.5`);
    if (!(b.done || []).length) problems.push(`${b.id}: no checklist`);
    for (const [by] of b.done || []) if (!CHECKERS.includes(by)) problems.push(`${b.id}: unknown checker ${by}`);
    if (b.workflow !== "parked" && !(b.done || []).some(([by]) => by === "script" || by === "node")) problems.push(`${b.id}: no checklist line that a script or a node can tick`);
    if (b.workflow === "field-lane" && !(b.done || []).some(([by]) => by === "node")) problems.push(`${b.id}: a field lane with no checklist line for a node`);
    if (!b.tests.length && b.workflow !== "parked") problems.push(`${b.id}: no tests`);
    for (const [layer] of b.tests) if (!LAYERS.includes(layer)) problems.push(`${b.id}: unknown test layer ${layer}`);
    if (!b.refs.length) problems.push(`${b.id}: no references`);
    if (!(b.lanes >= 1)) problems.push(`${b.id}: no lanes`);
    if (!(b.person >= 0)) problems.push(`${b.id}: no person time`);
    for (const d of [...b.deps, ...b.after]) if (!byId[d]) problems.push(`${b.id}: depends on unknown ${d}`);
    for (const x of [...b.boxes, ...b.closes]) if (!BOXES[x]) problems.push(`${b.id}: unknown box ${x} of the feature ticket`);
    for (const [name] of b.nodes) if (!(OWNERS.exclusive || []).some((e) => e.name === name)) problems.push(`${b.id}: unknown node resource ${name}`);
    if (Object.hasOwn(b, "owns")) problems.push(`${b.id}: the paths of a block are written in owners.toml, not in the block`);
    b.owns = (OWNERS.blocks[b.id] || {}).paths || [];
    if (!b.owns.length && b.workflow === "block") problems.push(`${b.id}: owns no path in owners.toml`);
  }
  for (const id of Object.keys(OWNERS.blocks)) if (!byId[id]) problems.push(`owners.toml: ${id} is not a block`);
  // every open box of the feature ticket is closed by exactly one block
  for (const box of Object.keys(BOXES)) {
    const n = blocks.filter((b) => b.closes.includes(box)).length;
    if (n !== 1) problems.push(`box ${box}: closed by ${n} blocks, has to be one`);
  }
  // cycles
  const state = {};
  const visit = (id, trail) => {
    if (state[id] === 2 || !byId[id]) return;
    if (state[id] === 1) return void problems.push(`cycle: ${[...trail, id].join(" > ")}`);
    state[id] = 1;
    for (const d of [...byId[id].deps, ...byId[id].after]) visit(d, [...trail, id]);
    state[id] = 2;
  };
  for (const b of blocks) visit(b.id, []);
  if (problems.length) throw new Error("The plan does not hold together:\n  " + problems.join("\n  "));

  // two blocks on one path are ordered by the plan: one starts after the other, or joins it
  const plan = { blocks, byId };
  for (const a of blocks) for (const b of blocks) {
    if (a.id >= b.id) continue;
    const both = a.owns.filter((p) => b.owns.some((q) => overlap(p, q)));
    if (both.length && !earlier(plan, a.id, true).has(b.id) && !earlier(plan, b.id, true).has(a.id)) problems.push(`${a.id} and ${b.id} would be built side by side on ${both[0]}`);
  }
  // text that must not reach a public tracker: the private names of nodes and organisations
  // Everything the tracker will show: each block, and the plan's own text with the rules of the ownership map.
  const texts = [...blocks.map((b) => [b.id, JSON.stringify({ ...b, owns: undefined })]), ["the plan's own text", JSON.stringify({ PHASES, BOXES, OPEN, DECIDED, shared: OWNERS.shared, exclusive: OWNERS.exclusive })]];
  const words = privateWords();
  if (words.length) {
    const re = new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "i");
    for (const [id, text] of texts) {
      const hit = re.exec(text);
      if (hit) problems.push(`${id}: names "${hit[1]}", which the tracker must not show`);
    }
  }
  for (const [id, text] of texts) {
    if (/\b\d{1,3}(\.\d{1,3}){3}\b/.test(text)) problems.push(`${id}: holds an address`);
    if (/(^|[\s(])@[a-z\d-]+/i.test(text.replace(/`[^`]*`/g, ""))) problems.push(`${id}: mentions somebody with @`);
    if (/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#\d+/i.test(text)) problems.push(`${id}: a closing keyword before a ticket number`);
    if (DASHES.test(text)) problems.push(`${id}: holds an en or em dash`);
  }
  if (problems.length) throw new Error("The plan does not hold together:\n  " + problems.join("\n  "));

  for (const b of blocks) {
    b.units = sum(b.tasks.map((t) => t[0]));
    b.hours = b.units * UNIT_HOURS;
    const mix = MIXES[b.mix];
    b.cost = sum(TIERS.filter((t) => mix[t]).map((t) => b.hours * mix[t] * RATES[t]));
    b.costLow = b.cost * CLASSES[b.klass].low;
    b.costHigh = b.cost * CLASSES[b.klass].high;
    b.hoursLow = b.hours * CLASSES[b.klass].low;
    b.hoursHigh = b.hours * CLASSES[b.klass].high;
    // The resources of one run are held together, so a block's time on real nodes is its longest hold.
    b.nodeHours = Math.max(0, ...b.nodes.map(([, h]) => h));
    b.wall = WALL.fixedHours + (b.units * WALL.hoursPerUnitPerWorker) / b.lanes;
  }
  const level = {};
  const of = (id) => (level[id] !== undefined ? level[id] : (level[id] = byId[id].deps.length ? 1 + Math.max(...byId[id].deps.map(of)) : 0));
  for (const b of blocks) b.wave = of(b.id);
  return plan;
}

// Every block that is merged before a block is. With `joins`, what the block joins counts as well.
export function earlier(plan, id, joins = false, seen = new Set()) {
  const b = plan.byId[id];
  for (const d of [...b.deps, ...(joins ? b.after : [])]) {
    if (seen.has(d)) continue;
    seen.add(d);
    earlier(plan, d, joins, seen);
  }
  return seen;
}

// The private file of the installation: real names of nodes, who holds one now, and words the tracker must not show.
// It lives outside every repository. Without it the tool still runs, and says what it could not ask.
export const privatePath = () => process.env.FR20_PRIVATE || path.join(os.homedir(), ".claude", "handoffs", "lgr", "fr20-hive", "landscape.json");
export function readPrivate() {
  try {
    return JSON.parse(fs.readFileSync(privatePath(), "utf8"));
  } catch {
    return null;
  }
}
const privateWords = () => (readPrivate() || {}).neverInTracker || [];

// ---- tickets -----------------------------------------------------------------------------------

export const titleOf = (b) => `FR-20 ${b.id} · ${b.title}`;
export const labelsOf = (b) => [b.workflow === "rollout" ? "acceptance" : "block", `area:${b.area}`, `wave:${b.wave}`, ...(b.done.some(([by]) => by === "node") ? ["nodes"] : []), ...(b.workflow === "parked" ? ["parked"] : [])];
const setByPlan = (name) => ["block", "acceptance", "tracking", "nodes", "parked"].includes(name) || /^(area|wave):/.test(name);

export function allLabels(plan) {
  const out = [
    ["block", "1d76db", "A block of a build plan: one ticket, one run"],
    ["acceptance", "5319e7", "Closed by use on real machines and by the person, not by tests alone"],
    ["tracking", "0e8a16", "Holds the blocks of a build plan as its sub-tickets"],
    ["nodes", "fbca04", "A line of its checklist is ticked by a script on a real node"],
    ["parked", "c2e0c6", "Not planned: waits for a decision on field evidence"],
    [TRIGGER_LABEL, "0e8a16", "Everything this ticket starts after is closed: a worker may take it"],
    ["contract-change", "d93f0b", "Asks for a change to the ownership map or to a shared path"],
  ];
  for (const area of [...new Set(plan.blocks.map((b) => b.area))].sort()) out.push([`area:${area}`, "ededed", `Part of the product: ${area}`]);
  for (let w = 0; w <= Math.max(...plan.blocks.map((b) => b.wave)); w++) out.push([`wave:${w}`, "bfd4f2", `Wave ${w} of a build plan: blocks of one wave can run side by side`]);
  return out.map(([name, color, description]) => ({ name, color, description }));
}

const SHAPES = {
  block: "**Workflow** `block` (`.hive/workflows/block.yaml`): a check that the block is ready, the swarm, CI, a review of the whole change by a reviewer in a fresh session, the merge under the standing rule, the next tickets labelled.",
  "field-lane": "**Workflow** `field-lane` (`.hive/workflows/field-lane.yaml`): the checks written and proven red on stubs, the harness built, the node booked, the run as a script on real machines with no session waiting on it, the read of every red cell, the green run recorded, the merge.",
  rollout: "**Workflow** `rollout` (`.hive/workflows/rollout.yaml`): a rehearsal on synthetic data, the gates only the person and the shop can answer, the day itself by a runbook, a watch over the first trading days.",
  parked: "**Not planned.** The feature's plan names this as an option that needs a decision on field evidence. The ticket holds what is known, and what evidence would start it.",
};

export function ticketBody(plan, b, numberOf = () => null) {
  const name = (id) => (numberOf(id) ? `#${numberOf(id)} · ` : "") + `${id} ${plan.byId[id].title}`;
  const out = [marker(b.id), "<!-- Generated from plan/fr-20/ by plan/fr-20/plan.mjs. Change the block in its source file, not here. -->", ""];
  out.push(`**Block ${b.id}** of the build plan for what is left of FR-20 (Refs #${FEATURE}) · ${PHASES[b.phase].name} · wave ${b.wave} · area \`${b.area}\``);
  if (b.closes.length || b.boxes.length) {
    const parts = [];
    if (b.closes.length) parts.push(`Closing this block ticks ${and(b.closes.map((x) => `**${x}**`))} in #${FEATURE}`);
    if (b.boxes.length) parts.push(`${b.closes.length ? "it" : "This block"} also serves ${and(b.boxes.map((x) => `**${x}**`))}`);
    out.push("", parts.join(", and ") + ".");
  }
  out.push("", "## Brief", "", `**Goal.** ${b.goal}`);
  if (b.out.length) out.push("", "**Not in this block**", ...b.out.map((x) => `- ${x}`));
  if (b.constraints.length) out.push("", "**Constraints**", ...b.constraints.map((x) => `- ${x}`));
  out.push("", "**Checklist.** Each line names who may tick it: a `script`, a `verifier` in a fresh session, a script on a real `node`, or the `person`.");
  out.push(...b.done.map(([by, text]) => `- [ ] \`${by}\` ${text}`));
  out.push("", "**References**", ...b.refs.map((x) => `- ${x}`));

  out.push("", "## Shape", "", `- ${SHAPES[b.workflow]}`);
  if (b.workflow !== "parked") {
    out.push(`- **Swarm** \`${b.workflow === "block" ? "block-delivery" : "lane-delivery"}\`: a coordinator and up to ${b.lanes} ${b.lanes === 1 ? "worker" : "workers at once"}, each in a worktree of its own, off the head of the main branch. A reviewer in a fresh session reads the change with the brief and nothing else.`);
    out.push(`- **Tiers** are chosen by route (\`.hive/routes.toml\`). The planning share of the agent-hours is ${TIERS.filter((k) => MIXES[b.mix][k]).map((k) => `\`${k}\` ${percent(MIXES[b.mix][k])}`).join(", ")}.${b.mix === "critical" ? " The paths of this block that are under a pin run at `max`." : ""}`);
    if (b.owns.length) {
      out.push(`- **Owns** ${b.owns.map((p) => `\`${p}\``).join(", ")}. A change in the name of this block touches these paths and the shared ones.`);
      const turns = plan.blocks.filter((x) => x.id !== b.id && x.owns.some((p) => b.owns.some((q) => overlap(p, q))));
      if (turns.length) out.push(`- **In turn**, one block after the other and never side by side: with ${and(turns.map((x) => x.id))}.`);
      out.push(`- **Check** \`bun plan/fr-20/plan.mjs owners ${b.id} --pr <repo>#<n>\` holds a change against the ownership map, \`plan/fr-20/owners.toml\`.`);
    } else out.push("- **Owns** no path of its own. A fix lands in the block that owns its path.");
    if (b.nodes.length) out.push(`- **Nodes**, each held by one run at a time and booked before the run: ${b.nodes.map(([n, h]) => `\`${n}\` for about ${h} h`).join(", ")}.`);
  }

  out.push("", "## Steps", "");
  out.push(table(["#", "Step", "Size"], [...b.tasks.map(([n, text], i) => [i + 1, cell(text), size(n)]), ["", "**All**", `**${size(b.units)}**`]]));
  out.push("", `Size 1 is one change of reviewable size: about 350 added lines with its tests, and ${UNIT_HOURS} agent-hours.`);

  if (b.tests.length) out.push("", "## Tests", "", table(["Layer", "Test"], b.tests.map(([layer, text]) => [`\`${layer}\``, cell(text)])));

  out.push("", "## Needs", "");
  out.push(b.deps.length ? `- **Starts after** (merged first): ${b.deps.map(name).join("; ")}.` : "- **Starts after** nothing.");
  if (b.after.length) out.push(`- **Joins with** (built side by side, joined when the other is merged): ${b.after.map(name).join("; ")}.`);
  for (const x of b.needs) out.push(`- ${x}`);

  out.push("", "## Estimate", "");
  const rows = [
    ["Size", `${size(b.units)} units`, ""],
    ["Agent-hours", `${Math.round(b.hours)}`, `${Math.round(b.hoursLow)} to ${Math.round(b.hoursHigh)}`],
    ["Cost, tiers by route", money(b.cost), `${money(b.costLow)} to ${money(b.costHigh)}`],
    ["Wall clock of the build", `${dur(b.wall)} with ${b.lanes} ${b.lanes === 1 ? "worker" : "workers at once"}`, ""],
  ];
  if (b.nodeHours) rows.push(["Hours on real nodes", `${b.nodeHours} h`, "a red cell adds a run"]);
  if (b.waitDays) rows.push(["Waiting, with no session open", `${b.waitDays} days`, ""]);
  rows.push(["The person", personTime(b.person), ""]);
  out.push(table(["", "Likely", "Range"], rows));
  out.push("", `Class ${b.klass}: ${CLASSES[b.klass].says}. Cost is API-equivalent money at list prices. On a subscription the same work is a share of a limit.`);

  if (b.open.length) {
    out.push("", "## Open points", "", table(["Question", "Recommendation"], b.open.map(([q, r]) => [cell(q), cell(r)])));
    out.push("", "A recommendation is taken when the block starts, unless the person answered otherwise on this ticket.");
  }
  return out.join("\n") + "\n";
}

const totals = (blocks) => ({ blocks: blocks.length, units: sum(blocks.map((b) => b.units)), hours: sum(blocks.map((b) => b.hours)), low: sum(blocks.map((b) => b.hoursLow)), high: sum(blocks.map((b) => b.hoursHigh)), cost: sum(blocks.map((b) => b.cost)), costLow: sum(blocks.map((b) => b.costLow)), costHigh: sum(blocks.map((b) => b.costHigh)), node: sum(blocks.map((b) => b.nodeHours)), person: sum(blocks.map((b) => b.person)) });

export function trackingBody(plan, numberOf = () => null) {
  const planned = plan.blocks.filter((b) => b.workflow !== "parked");
  const refOf = (b) => (numberOf(b.id) ? `#${numberOf(b.id)}` : `${b.id} ${b.title}`);
  const out = [marker("plan"), "<!-- Generated from plan/fr-20/ by plan/fr-20/plan.mjs. Change the plan in its source files, not here. -->", ""];
  out.push(`What is left of FR-20 (Refs #${FEATURE}), as ${planned.length} blocks of work. Each block is a ticket with its own brief, steps, tests, needs and estimate, and each open box of #${FEATURE} is ticked by exactly one of them. The plan is written in the terms of Hive, the control plane this work will later run on: blocks, waves, an ownership map, swarms, workflows and gates. Its source is \`plan/fr-20/\`, and the definitions it runs by are in \`.hive/\`.`);
  out.push("", "## Totals", "");
  const rows = PHASES.map((ph, n) => [ph, plan.blocks.filter((b) => b.phase === n && b.workflow !== "parked")]).filter(([, list]) => list.length).map(([ph, list]) => {
    const t = totals(list);
    return [`**${ph.name}**`, t.blocks, size(t.units), `${Math.round(t.hours)} (${Math.round(t.low)} to ${Math.round(t.high)})`, `${money(t.cost)} (${money(t.costLow)} to ${money(t.costHigh)})`, `${t.node} h`, personTime(t.person)];
  });
  const all = totals(planned);
  rows.push(["**All**", `**${all.blocks}**`, `**${size(all.units)}**`, `**${Math.round(all.hours)}** (${Math.round(all.low)} to ${Math.round(all.high)})`, `**${money(all.cost)}** (${money(all.costLow)} to ${money(all.costHigh)})`, `**${all.node} h**`, `**${personTime(all.person)}**`]);
  out.push(table(["Phase", "Blocks", "Size", "Agent-hours (range)", "Cost, tiers by route (range)", "Hours on real nodes", "The person"], rows));
  out.push("", `Size 1 is one change of reviewable size and ${UNIT_HOURS} agent-hours. Cost is API-equivalent money at list prices. Every number is an estimate until a block has run.`);

  out.push("", "## Blocks, by wave", "", "Blocks of one wave can run side by side. A block starts when what it starts after is merged, its paths are free and its node is booked.");
  for (let w = 0; w <= Math.max(...planned.map((b) => b.wave)); w++) {
    const list = planned.filter((b) => b.wave === w);
    out.push("", `**Wave ${w}** · ${list.length} ${list.length === 1 ? "block" : "blocks"} · ${Math.round(sum(list.map((b) => b.hours)))} agent-hours · ${sum(list.map((b) => b.nodeHours))} h on real nodes`, ...list.map((b) => `- ${refOf(b)}${b.closes.length ? ` · ticks ${and(b.closes)}` : ""}`));
  }
  const parked = plan.blocks.filter((b) => b.workflow === "parked");
  if (parked.length) out.push("", "**Parked** · options that wait for a decision on field evidence", ...parked.map((b) => `- ${refOf(b)}${b.closes.length ? ` · ${and(b.closes)}` : ""}`));

  // What sets the calendar: each of these is held by one run at a time.
  const queue = (OWNERS.exclusive || []).map((e) => {
    const users = planned.filter((b) => b.nodes.some(([n]) => n === e.name));
    return [`\`${e.name}\``, `${sum(users.map((b) => b.nodes.find(([n]) => n === e.name)[1]))} h`, users.map((b) => (numberOf(b.id) ? `#${numberOf(b.id)}` : b.id)).join(", "), cell(e.rule)];
  }).filter((r) => r[2]);
  const lanes = planned.filter((b) => b.workflow === "field-lane");
  out.push("", "## The queue for real nodes", "", "Agents can be added, and a node cannot: each line below is held by one run at a time. The hours are of green runs. A red cell adds a run.", "", table(["Held one at a time", "Hours", "By", "Rule"], queue));
  out.push("", `The lanes find faults in the product: every lane so far did. Each fault is a ticket and a change of its own, outside these blocks. The plan sets aside a quarter of the lanes' size for them: ${size(sum(lanes.map((b) => b.units)) * 0.25)} units more.`);

  // What only the person can give, ordered by how much waits behind it.
  const behind = (id) => planned.filter((x) => earlier(plan, x.id).has(id));
  const asks = planned.flatMap((b) => b.needs.filter((s) => /^Only the person provides: /.test(s)).map((s) => ({ b, text: s.replace(/^Only the person provides: /, ""), behind: behind(b.id) })));
  asks.sort((x, y) => y.behind.length - x.behind.length || x.b.wave - y.b.wave);
  if (asks.length) out.push("", "## Needs the person", "", "What no agent and no standing rule can provide, ordered by how much waits behind it. Each is a checklist line of its block.", "", table(["What", "For", "Waits behind it"], asks.map((a) => [cell(a.text), refOf(a.b), a.behind.length ? a.behind.map((x) => (numberOf(x.id) ? `#${numberOf(x.id)}` : x.id)).join(", ") : "nothing else"])));
  if (OPEN.length) out.push("", "## Open points of the plan", "", table(["Question", "Recommendation"], OPEN.map(([q, r]) => [cell(q), cell(r)])), "", "A recommendation stands unless the person answers otherwise on this ticket.");
  if (DECIDED.length) out.push("", "## Decided by the person", "", `What he decided since the plan was written. Each is recorded in #${FEATURE} as well.`, "", table(["Day", "Decision", "What it changed"], DECIDED.map(([day, what, changed]) => [day, cell(what), cell(changed)])));

  out.push("", "## The boxes of the feature ticket", "", table(["Box", "What is left", "Ticked by"], Object.entries(BOXES).map(([box, text]) => [`**${box}**`, cell(text), refOf(plan.blocks.find((b) => b.closes.includes(box)))])));

  out.push("", "## How the tickets are kept", "");
  out.push("- A milestone is a phase. `block` and `acceptance` say what kind of ticket it is, `wave:<n>` its wave and `area:<name>` the part of the product.");
  out.push("- `nodes` marks a block with a checklist line that a script ticks on a real node.");
  out.push(`- \`${TRIGGER_LABEL}\` is the trigger label. It is set on a ticket when everything it starts after is closed.`);
  out.push("- A block is changed in its source file under `plan/fr-20/`, never in its ticket. `bun plan/fr-20/plan.mjs tickets --apply` brings the tickets up to date and keeps their ticks.");
  out.push("- The board is the first comment below. It is edited in place by `bun plan/fr-20/plan.mjs board --post`, with no model call.");
  return out.join("\n") + "\n";
}

// ---- the tracker -------------------------------------------------------------------------------

const gh = (args, input) => execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
const api = (pathAndQuery, { method = "GET", fields = {}, raw = {} } = {}) => {
  const args = ["api", "-X", method, pathAndQuery];
  for (const [k, v] of Object.entries(fields)) args.push("-f", `${k}=${v}`);
  for (const [k, v] of Object.entries(raw)) args.push("-F", `${k}=${v}`);
  const text = gh(args);
  return text.trim() ? JSON.parse(text) : null;
};
const pages = (pathAndQuery) => JSON.parse(gh(["api", "--paginate", "--slurp", pathAndQuery])).flat();

// The tickets of the plan, as the tracker has them now. A ticket is known by the marker in its text.
export function trackerTickets() {
  const issues = pages(`repos/${REPO}/issues?state=all&labels=block&per_page=100`).concat(pages(`repos/${REPO}/issues?state=all&labels=acceptance&per_page=100`), pages(`repos/${REPO}/issues?state=all&labels=tracking&per_page=100`));
  const byBlock = {};
  for (const i of issues) {
    const m = /<!-- fr20-block: ([\w-]+) -->/.exec(i.body || "");
    if (m && !i.pull_request) byBlock[m[1]] = i;
  }
  return byBlock;
}
const plain = (text) => (text || "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
const unticked = (text) => plain(text).replace(/^([ \t]*- \[)[xX](\] )/gm, "$1 $2");
const withTicks = (body, shown) => {
  const ticked = new Set([...plain(shown).matchAll(/^[ \t]*- \[[xX]\] (.*)$/gm)].map((m) => m[1]));
  return body.replace(/^([ \t]*- \[) (\] )(.*)$/gm, (line, open, close, text) => (ticked.has(text.replace(/[ \t\r]+$/, "")) ? `${open}x${close}${text}` : line));
};
const ticksOf = (body) => ({ done: (plain(body).match(/^[ \t]*- \[[xX]\] /gm) || []).length, all: (plain(body).match(/^[ \t]*- \[[ xX]\] /gm) || []).length });

function syncTickets(plan, apply) {
  const say = (s) => console.log(s);
  // A pause after every write: the tracker limits how fast content may be created.
  let differs = 0;
  const write = (label, fn) => (differs++, apply ? (fn(), Bun.sleepSync(700), say(`  wrote   ${label}`)) : say(`  differs ${label}`));
  // labels and milestones
  const haveLabels = new Set(pages(`repos/${REPO}/labels?per_page=100`).map((l) => l.name));
  for (const l of allLabels(plan)) if (!haveLabels.has(l.name)) write(`label ${l.name}`, () => api(`repos/${REPO}/labels`, { method: "POST", fields: l }));
  let milestones = pages(`repos/${REPO}/milestones?state=all&per_page=100`);
  for (const ph of PHASES) if (!milestones.some((m) => m.title === ph.milestone)) write(`milestone ${ph.milestone}`, () => api(`repos/${REPO}/milestones`, { method: "POST", fields: { title: ph.milestone, description: ph.doneWhen } }));
  if (apply) milestones = pages(`repos/${REPO}/milestones?state=all&per_page=100`);
  const milestoneOf = (b) => (milestones.find((m) => m.title === PHASES[b.phase].milestone) || {}).number;

  let have = trackerTickets();
  const numberOf = (id) => (have[id] ? have[id].number : null);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fr20-plan-"));
  const bodyFile = (text) => {
    const f = path.join(tmp, "body.md");
    fs.writeFileSync(f, text);
    return f;
  };
  // create what is missing first, so that every ticket can name the others by number
  const want = [{ id: "plan", title: TRACKING_TITLE, labels: ["tracking"], body: () => trackingBody(plan, numberOf) }, ...plan.blocks.map((b) => ({ id: b.id, b, title: titleOf(b), labels: labelsOf(b), body: () => ticketBody(plan, b, numberOf) }))];
  for (const w of want) {
    if (have[w.id]) continue;
    write(`new ticket ${w.title}`, () => {
      const args = ["issue", "create", "--repo", REPO, "--title", w.title, "--body-file", bodyFile(w.body()), ...w.labels.flatMap((l) => ["--label", l])];
      if (w.b && PHASES[w.b.phase].milestone) args.push("--milestone", PHASES[w.b.phase].milestone);
      gh(args);
    });
  }
  // The tracker's list lags a few seconds behind a ticket it has just created: ask until it has them all.
  for (let n = 0; apply && n < 10; n++) {
    have = trackerTickets();
    if (want.every((w) => have[w.id])) break;
    Bun.sleepSync(3000);
  }
  for (const w of want) {
    const i = have[w.id];
    if (!i) continue;
    const body = withTicks(w.body(), i.body);
    const labels = i.labels.map((l) => l.name);
    const stale = labels.filter((n) => setByPlan(n) && !w.labels.includes(n));
    const missing = w.labels.filter((n) => !labels.includes(n));
    if (i.title !== w.title || unticked(i.body) !== unticked(body)) write(`text of #${i.number} ${w.id}`, () => gh(["issue", "edit", String(i.number), "--repo", REPO, "--title", w.title, "--body-file", bodyFile(body)]));
    if (stale.length || missing.length) write(`labels of #${i.number} ${w.id}`, () => gh(["issue", "edit", String(i.number), "--repo", REPO, ...missing.flatMap((l) => ["--add-label", l]), ...stale.flatMap((l) => ["--remove-label", l])]));
    if (w.b && (i.milestone ? i.milestone.number : null) !== (milestoneOf(w.b) ?? null) && milestoneOf(w.b)) write(`milestone of #${i.number} ${w.id}`, () => gh(["issue", "edit", String(i.number), "--repo", REPO, "--milestone", PHASES[w.b.phase].milestone]));
  }
  // relations: every block is a sub-ticket of the tracking ticket, and is shown as blocked by what it starts after
  const tracking = have.plan;
  if (tracking) {
    const subs = new Set(pages(`repos/${REPO}/issues/${tracking.number}/sub_issues?per_page=100`).map((s) => s.number));
    for (const b of plan.blocks) if (have[b.id] && !subs.has(have[b.id].number)) write(`sub-ticket #${have[b.id].number} ${b.id}`, () => api(`repos/${REPO}/issues/${tracking.number}/sub_issues`, { method: "POST", raw: { sub_issue_id: have[b.id].id } }));
    for (const b of plan.blocks) {
      if (!have[b.id]) continue;
      const now = new Set(pages(`repos/${REPO}/issues/${have[b.id].number}/dependencies/blocked_by?per_page=100`).map((s) => s.number));
      for (const d of b.deps) if (have[d] && !now.has(have[d].number)) write(`#${have[b.id].number} ${b.id} blocked by #${have[d].number} ${d}`, () => api(`repos/${REPO}/issues/${have[b.id].number}/dependencies/blocked_by`, { method: "POST", raw: { issue_id: have[d].id } }));
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (!differs) say("The tracker matches the plan.");
  else if (!apply) say("\nNothing was written. Run again with --apply.");
}

// The open pull requests of every workspace, with the block each names and the paths it touches.
const blockOfPull = (pull) => {
  const m = /^\s*Block:\s*([A-Z]\d+[a-z]?)\b/im.exec(pull.body || "") || /^fr20-([a-z]\d+[a-z]?)(?![a-z\d])/i.exec(pull.headRefName || "");
  return m ? m[1].toUpperCase() : null;
};
function openPulls() {
  const out = [];
  for (const [key, repo] of Object.entries(OWNERS.workspaces)) {
    let list = [];
    try {
      list = JSON.parse(gh(["pr", "list", "--repo", repo, "--state", "open", "--limit", "100", "--json", "number,title,body,headRefName,files,isDraft"]));
    } catch (e) {
      out.push({ key, repo, error: String(e.message).split("\n")[0] });
      continue;
    }
    for (const p of list) out.push({ key, repo, number: p.number, title: p.title, block: blockOfPull(p), draft: p.isDraft, files: (p.files || []).map((f) => `${key}:${f.path}`) });
  }
  return out;
}

function ready(plan, id, offline, mine = false, run = false) {
  const b = plan.byId[id];
  if (!b) throw new Error(`no block ${id}`);
  let problems = 0;
  const say = (ok, text) => {
    console.log(`  ${ok === null ? "    " : ok ? "ok  " : "NOT "} ${text}`);
    if (ok === false) problems++;
  };
  const have = offline ? {} : trackerTickets();
  console.log(`${titleOf(b)}${have[id] ? ` (#${have[id].number})` : ""}, wave ${b.wave}`);
  if (!offline) {
    console.log("\nTicket");
    const i = have[id];
    const taken = i && (i.assignees || []).length > 0;
    if (!i) say(false, "no ticket yet: run tickets --apply");
    else if (i.state === "closed") say(false, `#${i.number} is closed`);
    else if (b.workflow === "parked") say(false, `#${i.number} is parked: it starts on a decision, not on a label`);
    else if (taken && !mine) say(false, `#${i.number} is taken already. Pass --mine if this session took it`);
    else say(true, taken ? `#${i.number} is taken, by this session` : `#${i.number} is open and nobody has taken it`);
  }
  console.log("\nStarts after");
  if (!b.deps.length) say(true, "nothing");
  for (const d of b.deps) {
    if (offline) say(null, `${d} ${plan.byId[d].title}: not asked`);
    else if (!have[d]) say(false, `${d} ${plan.byId[d].title} has no ticket yet`);
    else say(have[d].state === "closed" && have[d].state_reason === "completed", `${d} ${plan.byId[d].title} (#${have[d].number}) is ${have[d].state === "closed" ? `closed as ${have[d].state_reason}` : "still open"}`);
  }
  console.log("\nPaths");
  say(true, b.owns.length ? `${b.owns.length} ${b.owns.length === 1 ? "pattern" : "patterns"} in owners.toml` : "none of its own");
  if (!offline) {
    const joined = new Set([...earlier(plan, id, true)].filter((x) => !earlier(plan, id).has(x)));
    for (const pull of openPulls()) {
      if (pull.error) { say(null, `${pull.repo}: not asked (${pull.error})`); continue; }
      if (pull.block === id) continue;
      const mine = pull.files.filter((f) => ownerOf(f).blocks.includes(id));
      if (!mine.length) continue;
      if (pull.block && joined.has(pull.block)) say(true, `${pull.repo}#${pull.number} of ${pull.block}, which this block joins, holds ${mine[0]}: leave that path alone until it is merged`);
      else say(false, `${pull.repo}#${pull.number}${pull.block ? ` of ${pull.block}` : ""} is in flight on ${mine[0]}${mine.length > 1 ? ` and ${mine.length - 1} more` : ""}`);
    }
  }
  if (b.nodes.length) {
    console.log("\nNodes");
    const priv = readPrivate();
    // A block is built on doubles and needs its node only for the run. So a held node does not stop the
    // build: it says until when the run has to wait. With --run, before a run is booked, it does stop.
    for (const [name, hours] of b.nodes) {
      const holds = priv ? (priv.holds || []).filter((h) => h.resource === name && new Date(h.until) > new Date()).sort((x, y) => new Date(x.until) - new Date(y.until)) : [];
      const last = holds[holds.length - 1];
      if (!priv) say(null, `${name} for about ${hours} h: not asked, no private landscape file at ${privatePath()}`);
      else if (!last) say(true, `${name} is free, for about ${hours} h`);
      else if (run) say(false, `${name} is held until ${last.until} (${holds.map((h) => h.by).join(", then ")})`);
      else say(null, `${name} is held until ${last.until}: the build may start, the run waits (${holds.length} ${holds.length === 1 ? "hold" : "holds"} ahead)`);
    }
  }
  const person = b.needs.filter((s) => /\bperson\b/i.test(s));
  if (person.length) console.log("\nOnly the person provides\n" + person.map((s) => `       ${s}`).join("\n"));
  if (b.open.length) console.log("\nOpen points, taken at the recommendation unless answered on the ticket\n" + b.open.map(([q, r]) => `       ${q}\n         -> ${r}`).join("\n"));
  console.log(problems ? `\n${id} may NOT start: ${problems} ${problems === 1 ? "thing" : "things"} in the way.` : offline ? `\n${id}: the plan allows it. The tracker was not asked.` : `\n${id} may start.`);
  return problems ? 1 : offline ? 3 : 0;
}

// Text that a tool of the plan is about to write into the tracker, held against what it must not show.
function mustBePublic(text) {
  const words = privateWords();
  if (!words.length) throw new Error(`no private landscape file at ${privatePath()}: without its list of words nothing is written to the tracker`);
  const hit = new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "i").exec(text);
  if (hit) throw new Error(`"${hit[1]}" must not reach the tracker`);
  if (/\b\d{1,3}(\.\d{1,3}){3}\b/.test(text)) throw new Error("an address must not reach the tracker");
  if (/(^|[\s(])@[a-z\d-]+/i.test(text.replace(/`[^`]*`/g, ""))) throw new Error("nobody is mentioned with @");
  if (/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#\d+/i.test(text)) throw new Error("no closing keyword before a ticket number");
  return text;
}
const flag = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);

// A session takes a block: the ready check, then the ticket is assigned and says who took it.
function take(plan, id, args) {
  const as = flag(args, "--as");
  if (!as) throw new Error('say who takes it: take <id> --as "<a name for this session>"');
  mustBePublic(as);
  const code = ready(plan, id, false);
  if (code !== 0) return code;
  const i = trackerTickets()[id];
  gh(["issue", "edit", String(i.number), "--repo", REPO, "--add-assignee", "@me"]);
  gh(["issue", "comment", String(i.number), "--repo", REPO, "--body", `Taken by the session "${as}". Its branches are named \`fr20-${id.toLowerCase()}-<what>\`, and each of its pull requests carries the line \`Block: ${id}\`.`]);
  console.log(`\n${id} is taken: #${i.number}.`);
  return 0;
}

// A line of a block's checklist is ticked by who may tick it, with its evidence as a comment.
function tick(plan, id, args) {
  const n = Number(args[0]);
  const by = flag(args, "--by");
  const evidence = flag(args, "--evidence");
  if (!plan.byId[id] || !(n >= 1) || !by || !evidence) throw new Error('tick <id> <line> --by script|verifier|node --evidence "<a link, or a sentence that says where the proof is>"');
  if (by === "person") throw new Error("a person line is ticked by the person on the ticket, or by the session the person spoke to, quoting what was said. No tool ticks it");
  const i = trackerTickets()[id];
  if (!i) throw new Error(`${id} has no ticket`);
  const lines = (i.body || "").replace(/\r\n?/g, "\n").split("\n");
  const boxes = lines.map((l, k) => [l, k]).filter(([l]) => /^[ \t]*- \[[ xX]\] /.test(l));
  const hit = boxes[n - 1];
  if (!hit) throw new Error(`#${i.number} has ${boxes.length} checklist lines`);
  const m = /^([ \t]*- \[)[ xX](\] `(\w+)` )(.*)$/.exec(hit[0]);
  if (!m) throw new Error(`line ${n} names nobody who may tick it`);
  if (m[3] !== by) throw new Error(`line ${n} is ticked by a ${m[3]}, not by a ${by}`);
  mustBePublic(evidence);
  lines[hit[1]] = `${m[1]}x${m[2]}${m[4]}`;
  const f = path.join(os.tmpdir(), `fr20-tick-${process.pid}.md`);
  fs.writeFileSync(f, lines.join("\n"));
  gh(["issue", "edit", String(i.number), "--repo", REPO, "--body-file", f]);
  fs.writeFileSync(f, `Line ${n} of the checklist, ticked by \`${by}\`: ${m[4]}\n\n**Evidence.** ${evidence}\n`);
  gh(["issue", "comment", String(i.number), "--repo", REPO, "--body-file", f]);
  fs.rmSync(f, { force: true });
  console.log(`#${i.number} ${id}: line ${n} ticked by ${by}.`);
  return 0;
}

// A block is done when every line of its checklist is ticked. Its ticket is closed, the feature's ticket
// is told which box that ticks, what it unblocked gets the trigger label, and the board is edited.
function done(plan, id) {
  const b = plan.byId[id];
  if (!b) throw new Error(`no block ${id}`);
  const i = trackerTickets()[id];
  if (!i) throw new Error(`${id} has no ticket`);
  if (i.state === "closed") throw new Error(`#${i.number} is closed already`);
  const open = [...plain(i.body).matchAll(/^[ \t]*- \[ \] (.*)$/gm)].map((m) => m[1]);
  if (open.length) {
    console.log(`#${i.number} ${id} is not done. Still open:\n${open.map((l) => `  - ${l}`).join("\n")}`);
    return 1;
  }
  gh(["issue", "close", String(i.number), "--repo", REPO, "--reason", "completed", "--comment", "Every line of the checklist is ticked, each with its evidence above."]);
  if (b.closes.length) gh(["issue", "comment", String(FEATURE), "--repo", REPO, "--body", `Block ${id} of the build plan is done: #${i.number}. It ticks ${and(b.closes.map((x) => `**${x}**`))} above.`]);
  console.log(`#${i.number} ${id} is closed.${b.closes.length ? ` #${FEATURE} was told that it ticks ${and(b.closes)}.` : ""}\n`);
  next(plan, true);
  board(plan, true);
  return 0;
}

function owners(plan, id, args) {
  const b = plan.byId[id];
  if (!b) throw new Error(`no block ${id}`);
  let files = [];
  const pr = args.indexOf("--pr");
  if (pr >= 0) {
    const [repoKey, number] = args[pr + 1].split("#");
    const repo = OWNERS.workspaces[repoKey] || repoKey;
    const key = Object.entries(OWNERS.workspaces).find(([, r]) => r === repo)?.[0];
    if (!key) throw new Error(`${repo} is no workspace of owners.toml`);
    files = JSON.parse(gh(["pr", "view", number, "--repo", repo, "--json", "files"])).files.map((f) => `${key}:${f.path}`);
  } else files = args.slice(args.indexOf("--files") + 1);
  let bad = 0;
  for (const f of files) {
    const o = ownerOf(f);
    if (o.blocks.includes(id)) console.log(`  ok   ${f}`);
    else if (o.shared.length) console.log(`  ok   ${f}  (shared: ${o.shared[0].rule})`);
    else if (o.blocks.length) { console.log(`  NOT  ${f}  belongs to ${and(o.blocks)}`); bad++; }
    else console.log(`  note ${f}  is outside the plan: say in the pull request why this block touches it`);
  }
  console.log(bad ? `\n${bad} ${bad === 1 ? "path belongs" : "paths belong"} to another block.` : `\n${files.length} ${files.length === 1 ? "path" : "paths"} held against the map: no block is crossed.`);
  return bad ? 1 : 0;
}

// The state of a block, read from the tracker: its ticket, its ticks and the pull requests that name it.
function states(plan) {
  const have = trackerTickets();
  const pulls = openPulls().filter((p) => !p.error);
  return plan.blocks.map((b) => {
    const i = have[b.id];
    const mine = pulls.filter((p) => p.block === b.id);
    const depsDone = b.deps.every((d) => have[d] && have[d].state === "closed" && have[d].state_reason === "completed");
    let state = "todo";
    if (!i) state = "no ticket";
    else if (i.state === "closed") state = i.state_reason === "completed" ? "done" : "dropped";
    else if (b.workflow === "parked") state = "parked";
    else if (mine.some((p) => !p.draft)) state = "in review";
    else if (mine.length || (i.assignees || []).length || i.labels.some((l) => l.name === "in-progress")) state = "doing";
    else if (!depsDone) state = "blocked";
    else state = "ready";
    return { b, i, state, pulls: mine, ticks: i ? ticksOf(i.body) : { done: 0, all: b.done.length }, depsDone };
  });
}

function board(plan, post) {
  const parkedLast = (r) => (r.b.workflow === "parked" ? 1 : 0);
  const rows = states(plan).sort((x, y) => parkedLast(x) - parkedLast(y) || x.b.wave - y.b.wave || x.b.id.localeCompare(y.b.id));
  const mark = { done: "done", "in review": "in review", doing: "doing", ready: "**ready**", blocked: "blocked", parked: "parked", todo: "todo", dropped: "dropped", "no ticket": "no ticket" };
  const lines = [BOARD_MARKER, `**Board** · ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC · written by \`plan.mjs board --post\`, with no model call`, ""];
  const planned = rows.filter((r) => r.b.workflow !== "parked");
  const count = (s) => planned.filter((r) => r.state === s).length;
  lines.push(`${count("done")} of ${planned.length} blocks done · ${count("in review")} in review · ${count("doing")} being built · ${count("ready")} ready · ${count("blocked")} blocked`, "");
  lines.push(table(["Wave", "Block", "State", "Ticks", "Waits for", "Change"], rows.map((r) => [
    r.b.workflow === "parked" ? "" : r.b.wave,
    r.i ? `#${r.i.number} ${r.b.id} ${cell(r.b.title)}` : `${r.b.id} ${cell(r.b.title)}`,
    mark[r.state],
    `${r.ticks.done}/${r.ticks.all}`,
    r.state === "blocked" ? r.b.deps.filter((d) => !(rows.find((x) => x.b.id === d) || {}).depsDone || (rows.find((x) => x.b.id === d) || {}).state !== "done").join(", ") : r.b.nodes.length && r.state !== "done" ? r.b.nodes.map(([n]) => `\`${n}\``).join(", ") : "",
    r.pulls.map((p) => `${p.repo === REPO ? "" : p.repo}#${p.number}`).join(" "),
  ])));
  const text = lines.join("\n") + "\n";
  console.log(text);
  if (!post) return 0;
  const tracking = rows.length && trackerTickets().plan;
  if (!tracking) throw new Error("no tracking ticket yet: run tickets --apply first");
  const mineComment = pages(`repos/${REPO}/issues/${tracking.number}/comments?per_page=100`).find((c) => (c.body || "").includes(BOARD_MARKER));
  const f = path.join(os.tmpdir(), `fr20-board-${process.pid}.md`);
  fs.writeFileSync(f, text);
  if (mineComment) gh(["api", "-X", "PATCH", `repos/${REPO}/issues/comments/${mineComment.id}`, "-F", `body=@${f}`]);
  else gh(["issue", "comment", String(tracking.number), "--repo", REPO, "--body-file", f]);
  fs.rmSync(f, { force: true });
  console.log(`board ${mineComment ? "edited in place" : "posted"} on #${tracking.number}`);
  return 0;
}

function next(plan, apply) {
  for (const r of states(plan)) {
    if (!r.i || r.i.state === "closed") continue;
    const has = r.i.labels.some((l) => l.name === TRIGGER_LABEL);
    const want = r.b.workflow !== "parked" && r.depsDone;
    if (has === want) continue;
    console.log(`${apply ? "set" : "would set"} #${r.i.number} ${r.b.id}: ${want ? "+" : "-"}${TRIGGER_LABEL}`);
    if (apply) gh(["issue", "edit", String(r.i.number), "--repo", REPO, want ? "--add-label" : "--remove-label", TRIGGER_LABEL]);
  }
  return 0;
}

function wavesText(plan) {
  const out = [];
  for (let w = 0; w <= Math.max(...plan.blocks.map((b) => b.wave)); w++) {
    const list = plan.blocks.filter((b) => b.wave === w && b.workflow !== "parked");
    if (!list.length) continue;
    out.push(`Wave ${w}`);
    for (const b of list) out.push(`  ${b.id.padEnd(4)} ${b.title.padEnd(64).slice(0, 64)} ${size(b.units).padStart(4)} u ${String(b.nodeHours || "").padStart(3)}${b.nodeHours ? " h node" : "       "}  ${b.deps.length ? "after " + b.deps.join(" ") : ""}${b.closes.length ? `  [ticks ${b.closes.join(" ")}]` : ""}`);
  }
  const t = totals(plan.blocks.filter((b) => b.workflow !== "parked"));
  out.push("", `${t.blocks} blocks · ${size(t.units)} units · ${Math.round(t.hours)} agent-hours (${Math.round(t.low)} to ${Math.round(t.high)}) · ${money(t.cost)} (${money(t.costLow)} to ${money(t.costHigh)}) · the person ${personTime(t.person)}`);
  for (const e of OWNERS.exclusive || []) {
    const users = plan.blocks.filter((b) => b.workflow !== "parked" && b.nodes.some(([n]) => n === e.name));
    if (users.length) out.push(`  ${e.name.padEnd(24)} ${String(sum(users.map((b) => b.nodes.find(([n]) => n === e.name)[1]))).padStart(3)} h  ${users.map((b) => b.id).join(" ")}`);
  }
  return out.join("\n");
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    const plan = load();
    // Without the private file the plan was not held against the words the tracker must not show.
    const writes = ["take", "tick", "done"].includes(cmd) || args.includes("--apply") || args.includes("--post");
    if (writes && !readPrivate()) throw new Error(`no private landscape file at ${privatePath()}: nothing is written to the tracker without it`);
    let code = 0;
    if (cmd === "lint") console.log(`The plan holds together: ${plan.blocks.length} blocks, ${Object.keys(BOXES).length} boxes, ${Object.keys(OWNERS.blocks).length} owners.${readPrivate() ? "" : " The private file was not found, so private names were not looked for."}`);
    else if (cmd === "waves") console.log(wavesText(plan));
    else if (cmd === "ticket") console.log(ticketBody(plan, plan.byId[args[0]] || (() => { throw new Error(`no block ${args[0]}`); })()));
    else if (cmd === "tracking") console.log(trackingBody(plan));
    else if (cmd === "tickets") syncTickets(plan, args.includes("--apply"));
    else if (cmd === "ready") code = ready(plan, args[0], args.includes("--offline"), args.includes("--mine"), args.includes("--run"));
    else if (cmd === "take") code = take(plan, args[0], args.slice(1));
    else if (cmd === "tick") code = tick(plan, args[0], args.slice(1));
    else if (cmd === "done") code = done(plan, args[0]);
    else if (cmd === "owners") code = owners(plan, args[0], args.slice(1));
    else if (cmd === "board") code = board(plan, args.includes("--post"));
    else if (cmd === "next") code = next(plan, args.includes("--apply"));
    else { console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 21).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); code = cmd ? 2 : 0; }
    process.exit(code);
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(2);
  }
}
