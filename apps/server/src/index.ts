import { buildApp } from "./app.js";
import { checkRootPolicy, loadConfig } from "./config.js";

async function main(): Promise<void> {
  const policy = checkRootPolicy({
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
    allowRoot: process.env.ALLOW_ROOT,
  });
  if (!policy.ok) {
    console.error(policy.message);
    process.exit(1);
  }
  if (policy.warning) console.warn(policy.warning);

  const config = loadConfig();
  const { app } = await buildApp(config);
  await app.listen({ port: config.port, host: config.host });
  console.log(
    `[server] SUNSET Linux Manager 시작: http://localhost:${config.port} (files=${config.filesRoot})`,
  );
}

main().catch((err: unknown) => {
  console.error(`[server] 시작 실패: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
