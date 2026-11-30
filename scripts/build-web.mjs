// Build the browser modules: `npm run build`. The work lives in src/build/web.ts
// so the server can run the same build at startup if the output is missing.
import { buildWeb } from "../src/build/web.ts";

await buildWeb();
