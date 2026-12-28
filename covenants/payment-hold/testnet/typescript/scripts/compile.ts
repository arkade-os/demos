import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@arkade-os/sdk/compiler";

const contractsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../contracts");

for (const name of ["payment_hold", "asset_payment_hold"]) {
  const entry = `${name}.ark`;
  const source = readFileSync(resolve(contractsDir, entry), "utf8");
  const output = await compile(
    { entry, files: { [entry]: source } },
    { singleOperatorKey: true, debug: true },
  );
  if (output.diagnostics.length > 0) {
    const formatted = output.diagnostics.map((d) => `[${d.severity}] ${entry}: ${d.message}`);
    throw new Error(`Compiler diagnostics failed:\n${formatted.join("\n")}`);
  }
  writeFileSync(
    resolve(contractsDir, `${name}.json`),
    `${JSON.stringify(output.artifact, null, 2)}\n`,
  );
  if (output.debug) {
    writeFileSync(
      resolve(contractsDir, `${name}.debug.json`),
      `${JSON.stringify(output.debug, null, 2)}\n`,
    );
  }
  console.log(
    `Compiled ${entry} -> ${name}.json (${Object.keys(output.program.functions).join(", ")})`,
  );
}
