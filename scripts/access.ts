// CLI to toggle farmer-portal features. Run via `npm run access -- <args>` (see USAGE below).
import "dotenv/config";
import type { AccessMode, Feature } from "../src/generated/prisma/enums";
import { prisma } from "../src/lib/prisma";
import {
  getFeatureState,
  setFeatureState,
  type FeatureAccessState
} from "../src/lib/access";

const FEATURES: Record<string, Feature> = {
  registration: "REGISTRATION",
  updates: "UPDATES"
};

const USAGE = `
Usage: npm run access -- <command>

  status                              Show the current state of both features

  <feature> on                        Open the feature to everyone
  <feature> off                       Close the feature for everyone
  <feature> only <civilId...>         Open it ONLY to these civil IDs (replaces the list)
  <feature> add <civilId...>          Add civil IDs to the allow-list (switches to "only" mode)
  <feature> remove <civilId...>       Remove civil IDs from the allow-list
  <feature> block <civilId...>        Shut these civil IDs out, whatever the mode is (the rest are unaffected)
  <feature> unblock <civilId...>      Lift the block for these civil IDs

  block <civilId...>                  Same as "all block": shut these civil IDs out of everything
  unblock <civilId...>                Same as "all unblock"

<feature> is one of:
  registration   first-time declarations
  updates        edits to an existing declaration
  all            both of the above (e.g. "all off" closes the farmer portal before the audits)

A blocked civil ID stays blocked when a feature is switched on, off or restricted; only "unblock" lifts it.
Once an investigator has saved audit data for a declaration, or closed it, the farmer can no longer edit it
whatever these switches say. Superusers are never locked out by the switches.

Examples:
  npm run access -- all off
  npm run access -- registration off
  npm run access -- updates only 287010112345 290050598765
  npm run access -- block 287010112345 290050598765
  npm run access -- unblock 287010112345
  npm run access -- registration on
`;

function fail(message: string): never {
  console.error(`Error: ${message}\n${USAGE}`);
  process.exit(1);
}

function parseCivilIds(args: string[]): string[] {
  if (args.length === 0) fail("provide at least one civil ID.");
  const bad = args.filter((id) => !/^\d{12}$/.test(id));
  if (bad.length) fail(`civil IDs must be exactly 12 digits: ${bad.join(", ")}`);
  return Array.from(new Set(args));
}

function describe(state: FeatureAccessState): string {
  const labels: Record<AccessMode, string> = {
    ALL: "ON  (everyone)",
    OFF: "OFF (nobody)",
    SPECIFIC: `ONLY (${state.civilIds.length} civil ID${state.civilIds.length === 1 ? "" : "s"})`
  };
  const ids =
    state.mode === "SPECIFIC" && state.civilIds.length
      ? `\n      ${state.civilIds.join("\n      ")}`
      : "";
  const blocked = state.blockedCivilIds.length
    ? `\n      BLOCKED (${state.blockedCivilIds.length}):\n      ${state.blockedCivilIds.join("\n      ")}`
    : "";
  return labels[state.mode] + ids + blocked;
}

async function printStatus() {
  for (const [name, feature] of Object.entries(FEATURES)) {
    console.log(`${name.padEnd(13)} ${describe(await getFeatureState(feature))}`);
  }
}

async function main() {
  let [first, second, ...rest] = process.argv.slice(2);

  if (!first || first === "status") {
    await printStatus();
    return;
  }

  // "block 123..." / "unblock 123..." on their own mean "all block" / "all unblock".
  if (first === "block" || first === "unblock") {
    rest = second === undefined ? [] : [second, ...rest];
    second = first;
    first = "all";
  }

  // "all" applies the action to both features (e.g. `all off` freezes the farmer portal before the audits).
  const targets = first === "all" ? Object.entries(FEATURES) : FEATURES[first] ? [[first, FEATURES[first]] as const] : [];
  if (targets.length === 0) fail(`unknown command or feature "${first}".`);

  for (const [name, feature] of targets) {
    const current = await getFeatureState(feature);
    const blockedCivilIds = current.blockedCivilIds;
    let next: FeatureAccessState;

    switch (second) {
      case "on":
        next = { mode: "ALL", civilIds: [], blockedCivilIds };
        break;
      case "off":
        next = { mode: "OFF", civilIds: [], blockedCivilIds };
        break;
      case "only":
        next = { mode: "SPECIFIC", civilIds: parseCivilIds(rest), blockedCivilIds };
        break;
      case "add":
        next = {
          mode: "SPECIFIC",
          civilIds: Array.from(new Set([...current.civilIds, ...parseCivilIds(rest)])),
          blockedCivilIds
        };
        break;
      case "remove": {
        const remove = new Set(parseCivilIds(rest));
        next = {
          mode: "SPECIFIC",
          civilIds: current.civilIds.filter((id) => !remove.has(id)),
          blockedCivilIds
        };
        break;
      }
      case "block":
        next = {
          mode: current.mode,
          civilIds: current.civilIds,
          blockedCivilIds: Array.from(new Set([...blockedCivilIds, ...parseCivilIds(rest)]))
        };
        break;
      case "unblock": {
        const lift = new Set(parseCivilIds(rest));
        next = {
          mode: current.mode,
          civilIds: current.civilIds,
          blockedCivilIds: blockedCivilIds.filter((id) => !lift.has(id))
        };
        break;
      }
      default:
        fail(`unknown action "${second ?? ""}".`);
    }

    await setFeatureState(feature, next);
    console.log(`${name} -> ${describe(next)}`);
    if (next.mode === "SPECIFIC" && next.civilIds.length === 0) {
      console.log("Note: the allow-list is empty, so nobody currently has access.");
    }
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
