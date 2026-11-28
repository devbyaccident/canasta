// The rules form, shared by the "Create room" panel and the host's in-lobby
// editor. Fields are generated from RULE_KNOBS so the lobby and the server
// always agree on ranges.

import { RULE_KNOBS, THRESHOLD_LIMITS, normalizeRules } from "../shared/rules/rules.js";

const GAME = /targetScore|handSize/;
const BONUS = /Canasta|redThree|goingOut/;
const SHAPE = /minNaturals|maxMeldSize|canastaSize/;

/**
 * Build number inputs for every knob inside `root`.
 * Returns `{ read, set }`; `read()` gives a normalised rules object and
 * rewrites the inputs with the clamped values it will send.
 */
export function mountRuleFields(root, initial) {
  root.replaceChildren();
  const inputs = new Map();

  const group = (legend) => {
    const set = document.createElement("fieldset");
    set.className = "rule-group";
    const title = document.createElement("legend");
    title.textContent = legend;
    set.append(title);
    root.append(set);
    return set;
  };

  const field = (into, label, key, value, min, max) => {
    const wrap = document.createElement("label");
    wrap.className = "field rule-field";
    const span = document.createElement("span");
    span.textContent = label;
    const input = document.createElement("input");
    input.type = "number";
    input.inputMode = "numeric";
    input.min = String(min);
    input.max = String(max);
    input.step = "10";
    input.value = String(value);
    wrap.append(span, input);
    into.append(wrap);
    inputs.set(key, input);
  };

  const game = group("Game");
  for (const knob of RULE_KNOBS.filter((k) => GAME.test(k.key))) {
    field(game, knob.label, knob.key, initial[knob.key], knob.min, knob.max);
  }

  const open = group("Opens at");
  THRESHOLD_LIMITS.forEach((limit, i) => {
    field(open, limit.label, `boardThresholds.${i}`, initial.boardThresholds[i], limit.min, limit.max);
  });

  const bonuses = group("Bonuses");
  for (const knob of RULE_KNOBS.filter((k) => BONUS.test(k.key))) {
    field(bonuses, knob.label, knob.key, initial[knob.key], knob.min, knob.max);
  }

  // Switch, not a number: doubles red-three points for a team holding all four.
  const redDouble = document.createElement("label");
  redDouble.className = "field rule-field switch-field";
  const redText = document.createElement("span");
  redText.textContent = "Double red threes when a team has all four";
  const switchInput = document.createElement("input");
  switchInput.type = "checkbox";
  switchInput.checked = initial.redThreeDoubled === true;
  redDouble.append(redText, switchInput);
  bonuses.append(redDouble);
  inputs.set("redThreeDoubled", switchInput);

  const shapes = group("Meld shapes");
  for (const knob of RULE_KNOBS.filter((k) => SHAPE.test(k.key))) {
    field(shapes, knob.label, knob.key, initial[knob.key], knob.min, knob.max);
  }
  // A second meld shape: same-suit sequences beside same-rank sets.
  const runs = document.createElement("label");
  runs.className = "field rule-field switch-field";
  const runsText = document.createElement("span");
  runsText.textContent = "Allow runs (same-suit sequences)";
  const runsInput = document.createElement("input");
  runsInput.type = "checkbox";
  runsInput.checked = initial.runsAllowed === true;
  runs.append(runsText, runsInput);
  shapes.append(runs);
  inputs.set("runsAllowed", runsInput);

  const set = (rules) => {
    const clean = normalizeRules(rules).rules;
    for (const [key, input] of inputs) {
      const value = key.startsWith("boardThresholds.")
        ? clean.boardThresholds[Number(key.split(".")[1])]
        : clean[key];
      if (document.activeElement === input) continue;
      if (input.type === "checkbox") input.checked = value === true;
      else input.value = String(value);
    }
  };

  const read = () => {
    const raw = { boardThresholds: [] };
    for (const [key, input] of inputs) {
      if (input.type === "checkbox") {
        raw[key] = input.checked;
        continue;
      }
      const value = Number(input.value);
      if (key.startsWith("boardThresholds.")) raw.boardThresholds[Number(key.split(".")[1])] = value;
      else raw[key] = value;
    }
    const { rules } = normalizeRules(raw);
    // Show the clamped values, so what you see is what you will play.
    set(rules);
    return rules;
  };

  return { read, set };
}

/** One-line summary used by non-hosts and the table. */
export function describeRules(rules) {
  const r = normalizeRules(rules).rules;
  const [a, b, c] = r.boardThresholds;
  const reds = r.redThreeDoubled ? " · red 3s double ×4" : "";
  const runs = r.runsAllowed ? " · runs on" : "";
  return `Target ${r.targetScore} · hand ${r.handSize} · opens ${a}/${b}/${c}${reds}${runs}`;
}