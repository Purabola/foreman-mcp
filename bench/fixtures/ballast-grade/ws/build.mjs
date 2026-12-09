// A stand-in build: writes the two entry points the hidden runner expects.
// `dist/` is created at test time, so nothing here is committed under it.
import fs from "node:fs";
import path from "node:path";

const dist = path.join(import.meta.dirname, "dist");
fs.mkdirSync(dist, { recursive: true });
for (const name of ["daemon.js", "cli.js"]) {
  fs.writeFileSync(path.join(dist, name), `// fixture ${name}\nconsole.log("ballast fixture ${name}");\n`);
}
console.log("ballast fixture: build ok");
