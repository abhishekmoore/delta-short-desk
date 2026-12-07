import { startDeskWorker } from "./worker.server.ts";

startDeskWorker();
setInterval(() => undefined, 2 ** 30);
