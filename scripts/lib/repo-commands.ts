// `pnpm repo:commands` (P5.7): the pure part. Which repository of the organization a name means,
// and the commands a demo repository runs (the same as local mode's, DEMO_SETUPS).
import type { Demo } from "./break-scenarios";
import { DEMO_SETUPS, type DemoSetup } from "./heal-local";

/** The installed repository named `fullName` (GitHub compares names case-insensitively). */
export function pickRepository<T extends { fullName: string }>(
  repositories: readonly T[],
  fullName: string,
): T | null {
  const wanted = fullName.trim().toLowerCase();
  return repositories.find((repo) => repo.fullName.toLowerCase() === wanted) ?? null;
}

/** A demo's commands and JUnit glob, or null for a demo without a setup. */
export function demoCommands(demo: string): Pick<DemoSetup, "commands" | "junitGlob"> | null {
  const setup = DEMO_SETUPS[demo as Demo];
  return setup === undefined ? null : { commands: setup.commands, junitGlob: setup.junitGlob };
}
