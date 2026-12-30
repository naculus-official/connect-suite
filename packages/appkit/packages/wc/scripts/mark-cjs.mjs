// The package is `"type": "module"`, so Node reads Stencil's CommonJS output in
// dist/cjs as ESM and `require()` fails. A nested manifest marks that folder.
import { writeFileSync } from "node:fs";

writeFileSync(new URL("../dist/cjs/package.json", import.meta.url), `${JSON.stringify({ type: "commonjs" })}\n`);
