#!/usr/bin/env node
/**
 * aegis-serve — legacy compatibility launcher, unavailable in Public Alpha.
 *
 * The serve handler remains in the source tree for compatibility and focused
 * tests, but this launcher is not part of the supported package surface and
 * must never bind a listener for the first Alpha.
 *
 * `aegis serve` (bin/aegis.js) fails closed in the same way.
 */

async function main() {
  process.stderr.write(
    "aegis-serve is not a supported Public Pre-Alpha execution entrypoint; " +
      "use `aegis run --goal \"...\"` and `aegis await-approval <exec_id>`\n",
  );
  process.exitCode = 2;
}

main().catch((err) => {
  process.stderr.write(`aegis-serve: ${err?.stack ?? err?.message ?? String(err)}\n`);
  process.exit(1);
});
