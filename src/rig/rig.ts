import create from "zustand";
import { Metadata } from "@owlbear-rodeo/sdk";

import { Dice, isDice } from "../types/Dice";
import { isDie } from "../types/Die";
import { DiceType } from "../types/DiceType";
import { getPluginId } from "../plugin/getPluginId";

/**
 * Probability rig ("lock") rules.
 *
 * A rule says: "with probability `p`% the value of a die must satisfy
 * `value <op> n`, otherwise it must NOT satisfy it".
 * The chosen value is decided BEFORE the dice are thrown and the physics
 * simulation is then steered so that the face with that value ends up facing
 * up. The final number is always read from the face of the 3D die.
 */
export type RigOp = "lt" | "le" | "gt" | "ge" | "eq";

export interface RigRule {
  on: boolean;
  op: RigOp;
  n: number;
  /** Chance in percent (0-100) that the roll lands inside the range */
  p: number;
}

/** Rules keyed by player id. The key "*" is used for everyone without a personal rule */
export type RigRules = Record<string, RigRule>;

export const DEFAULT_RULE: RigRule = { on: false, op: "le", n: 10, p: 70 };

export const RIG_KEY = getPluginId("rig");

const OPS: string[] = ["lt", "le", "gt", "ge", "eq"];

/** Highest face value for a die type (all dice start at 1) */
export function getDieMax(type: DiceType): number {
  switch (type) {
    case "D4":
      return 4;
    case "D6":
      return 6;
    case "D8":
      return 8;
    case "D10":
      return 10;
    case "D12":
      return 12;
    case "D20":
      return 20;
    case "D100":
      return 100;
    default:
      return 20;
  }
}

/**
 * The inclusive range of values `[min, max]` that satisfy the rule for a die
 * with `max` faces. Returns `null` when the rule doesn't change anything
 * (rule is off, range is empty or the range covers every face).
 */
export function getRigRange(
  rule: RigRule | undefined,
  max: number
): [number, number] | null {
  if (!rule || !rule.on) {
    return null;
  }
  const n = Math.round(rule.n);
  let a = 1;
  let b = max;
  switch (rule.op) {
    case "lt":
      b = Math.min(max, n - 1);
      break;
    case "le":
      b = Math.min(max, n);
      break;
    case "gt":
      a = Math.max(1, n + 1);
      break;
    case "ge":
      a = Math.max(1, n);
      break;
    default:
      a = Math.max(1, n);
      b = Math.min(max, n);
  }
  if (a > b || (a === 1 && b === max)) {
    return null;
  }
  return [a, b];
}

function randomInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

/** Pick the value a die must land on, or `null` to leave the die unrigged */
export function pickRiggedValue(
  rule: RigRule | undefined,
  max: number
): number | null {
  const range = getRigRange(rule, max);
  if (!rule || !range) {
    return null;
  }
  const [a, b] = range;
  const chance = Math.max(0, Math.min(100, rule.p));
  if (Math.random() * 100 < chance) {
    return randomInt(a, b);
  }
  // Pick uniformly from the values outside of the range
  const outside = max - (b - a + 1);
  const k = randomInt(1, outside);
  return k < a ? k : k + (b - a + 1);
}

/** Convert a rolled number (1..max) to the number written in the locator name */
function toLocatorValue(type: DiceType, value: number): number | null {
  if (type === "D100") {
    return null;
  }
  if (type === "D10") {
    return value === 10 ? 0 : value;
  }
  return value;
}

/** A classic d100: one D100 (tens) and one D10 (ones) summed together */
function isD100Pair(dice: Dice): boolean {
  if (
    dice.dice.length === 2 &&
    (dice.combination === undefined || dice.combination === "SUM")
  ) {
    const a = dice.dice[0];
    const b = dice.dice[1];
    return isDie(a) && isDie(b) && a.type === "D100" && b.type === "D10";
  }
  return false;
}

function walk(
  dice: Dice,
  rule: RigRule,
  out: Record<string, number>,
  only?: string[]
) {
  if (isD100Pair(dice)) {
    const tens = dice.dice[0];
    const ones = dice.dice[1];
    if (isDie(tens) && isDie(ones)) {
      if (only && !(only.includes(tens.id) && only.includes(ones.id))) {
        return;
      }
      const total = pickRiggedValue(rule, 100);
      if (total !== null) {
        const o = total % 10;
        out[ones.id] = o;
        out[tens.id] = total === 100 ? 0 : total - o;
      }
    }
    return;
  }
  for (const dieOrDice of dice.dice) {
    if (isDie(dieOrDice)) {
      if (only && !only.includes(dieOrDice.id)) {
        continue;
      }
      const value = pickRiggedValue(rule, getDieMax(dieOrDice.type));
      if (value !== null) {
        const locator = toLocatorValue(dieOrDice.type, value);
        if (locator !== null) {
          out[dieOrDice.id] = locator;
        }
      }
    } else if (isDice(dieOrDice)) {
      walk(dieOrDice, rule, out, only);
    }
  }
}

/**
 * Decide the target locator number (the number printed on the face that must
 * end up facing up) for every die of a roll. Dice that are not rigged are
 * left out of the result.
 */
export function assignTargets(
  dice: Dice,
  rule: RigRule | undefined,
  only?: string[]
): Record<string, number> {
  const out: Record<string, number> = {};
  if (rule && rule.on) {
    walk(dice, rule, out, only);
  }
  return out;
}

interface RigState {
  rules: RigRules;
  playerId: string | null;
  role: "GM" | "PLAYER" | null;
  setRules: (rules: RigRules) => void;
  setIdentity: (id: string, role: "GM" | "PLAYER") => void;
}

export const useRigStore = create<RigState>()((set) => ({
  rules: {},
  playerId: null,
  role: null,
  setRules: (rules) => set({ rules }),
  setIdentity: (playerId, role) => set({ playerId, role }),
}));

/** The rule that applies to the current player, if any */
export function getRuleForMe(): RigRule | undefined {
  const { rules, playerId } = useRigStore.getState();
  if (!playerId) {
    return undefined;
  }
  // A personal rule wins, otherwise the rule for everyone (including the GM)
  return rules[playerId] || rules["*"];
}

/** Read the rig rules from the room metadata (with validation) */
export function readRules(metadata: Metadata): RigRules {
  const raw = metadata[RIG_KEY];
  const rules: RigRules = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const v = value as Partial<RigRule> | null;
      if (
        v &&
        typeof v === "object" &&
        typeof v.on === "boolean" &&
        typeof v.n === "number" &&
        typeof v.p === "number" &&
        OPS.includes(String(v.op))
      ) {
        rules[key] = { on: v.on, op: v.op as RigOp, n: v.n, p: v.p };
      }
    }
  }
  return rules;
}
