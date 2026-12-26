// Entry point: node apps/relay/src/main.ts <config.json>   (or CLASSRUP_RELAY_CONFIG=<config.json>)
// Operator actions: node apps/relay/src/main.ts <config.json> <action> [arguments] (see ADMIN_USAGE)
import { consoleSink, createLogger, createSystemClock, createUuidV7Generator } from '@classrup/kernel';
import { ADMIN_USAGE, runAdminCommand } from './admin.ts';
import { loadRelayConfig } from './config.ts';
import { startRelay } from './server.ts';

async function main(): Promise<void> {
  const path = process.argv[2] ?? process.env['CLASSRUP_RELAY_CONFIG'];
  if (!path) throw new Error(`usage: node apps/relay/src/main.ts <config.json> [${ADMIN_USAGE}]  (or set CLASSRUP_RELAY_CONFIG)`);
  // Database, WAL and shared-memory files are readable by the relay's own account only.
  process.umask(0o077);
  const config = loadRelayConfig(path);
  const clock = createSystemClock();
  // Process lifecycle and operator action lines; the relay binds its own ids for requests and passes.
  const log = createLogger({ sink: consoleSink, clock, bindings: { module: 'relay', correlationId: createUuidV7Generator({ now: () => clock.now() }).next() } });
  const command = process.argv.slice(3);
  if (command.length > 0) return runAdminCommand(config, command, clock, log);
  const relay = await startRelay({ config, clock, logger: log });
  log.info('relay.listening', { host: config.host, port: relay.port, peers: Object.keys(config.peers).length });

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    relay.close().then(
      () => log.info('relay.stopped'),
      (error: unknown) => {
        log.error('relay.stop_failed', { error });
        process.exitCode = 1;
      },
    );
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error: unknown) => {
  // Startup errors only (usage, config field paths, port in use); no request data exists yet.
  process.stderr.write(`${error instanceof Error ? error.message : 'relay failed to start'}\n`);
  process.exitCode = 1;
});
