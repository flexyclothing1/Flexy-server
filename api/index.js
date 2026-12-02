// Vercel serverless entry. `npm run vercel-build` bundles the Express app into
// dist/index.js (tsup), and every request is routed here by vercel.json.
// Local development still uses src/server.ts (npm run dev / npm start).
import app from "../dist/index.js";

export default app;
