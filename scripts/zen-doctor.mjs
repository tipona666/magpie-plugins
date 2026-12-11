#!/usr/bin/env node
// `node scripts/zen-doctor.mjs [--dir <magpie config dir>] [--json] [--zh]`
//
// Prints the same health report the plugin's card action shows, for a terminal
// or a cron job. Reads only the files Magpie already has; never opens a socket.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildDoctorReport, formatDoctorReport } from "../packages/zen-free/doctor.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : "";
};

function defaultDir() {
  const candidates = [
    value("--dir"),
    process.env.MAGPIE_CONFIG_DIR ?? "",
    join(homedir(), ".config", "magpie"),
    join(process.env.APPDATA ?? "", "magpie"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (
      existsSync(join(dir, "settings.json")) ||
      existsSync(join(dir, "plugin-auth.json")) ||
      existsSync(join(dir, "providers.json"))
    ) {
      return dir;
    }
  }
  return candidates[0] ?? "";
}

const dir = defaultDir();
if (!dir) {
  console.error("No Magpie config directory found; pass --dir <path> or set MAGPIE_CONFIG_DIR.");
  process.exit(2);
}

const report = buildDoctorReport(dir);
if (flag("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(formatDoctorReport(report, flag("--zh") ? "zh" : "en"));
}

// A cooling or broken pool is worth a non-zero exit for cron/CI use.
process.exit(report.findings.length > 0 ? 1 : 0);
