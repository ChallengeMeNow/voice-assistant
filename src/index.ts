import { loadConfig } from "./config.js";
import { SessionStore } from "./session-store.js";
import { makeBrain } from "./brain.js";
import { createApp } from "./server.js";

const cfg = loadConfig();
const store = new SessionStore(cfg.sessionStorePath);
const brain = makeBrain(cfg, store);
const app = createApp(cfg, brain);

app.listen(cfg.port, "127.0.0.1", () => {
  console.log(`Hlasový asistent počúva na http://127.0.0.1:${cfg.port}`);
});
