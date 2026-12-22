import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import {
  InMemoryRepository,
  JsonFileRepository,
  PostgresRepository,
  type Repository,
} from "./db/repository.js";
import { logger } from "./services/logger.js";
import {
  EncryptedObjectStorageAdapter,
  LocalDiskObjectStorage,
  S3CompatibleObjectStorage,
  type ObjectStorageAdapter,
} from "./services/storage.js";
import { MetricsRegistry } from "./services/metrics.js";
import { SorobanTransactionService } from "./services/soroban-tx.js";
import { initTelemetry } from "./services/telemetry.js";
import { TtlMaintenanceWorker } from "./services/ttl-worker.js";

const telemetry = initTelemetry();
const config = loadConfig();

async function selectRepository(): Promise<Repository> {
  if (process.env.USE_IN_MEMORY_DB === "true") {
    return new InMemoryRepository();
  }
  if (process.env.USE_POSTGRES_DB === "true") {
    const pgRepo = new PostgresRepository(config.databaseUrl);
    void pgRepo.ensureSchema().catch((err) => {
      logger.error({ err }, "Failed to initialize PostgreSQL schema");
    });
    return pgRepo;
  }
  return new JsonFileRepository(".data/veritag-db.json");
}

async function main(): Promise<void> {
  const repo = await selectRepository();
  const storage =
    process.env.USE_S3_STORAGE === "true"
      ? new S3CompatibleObjectStorage({
          endpoint: config.s3Endpoint,
          bucket: config.s3Bucket,
          accessKeyId: config.s3AccessKeyId,
          secretAccessKey: config.s3SecretAccessKey,
          region: config.s3Region,
          localFallbackDir: config.localStorageDir,
        })
      : new LocalDiskObjectStorage(config.localStorageDir, config.s3Bucket);

  // Optional AES-256-GCM encryption at rest (#245). Wrap whichever backend is in
  // use so uploads are encrypted before they hit disk or object storage.
  const encryptionKey = config.objectEncryptionKey;
  const storageAdapter: ObjectStorageAdapter =
    config.enableObjectEncryption && encryptionKey
      ? new EncryptedObjectStorageAdapter(storage, encryptionKey)
      : storage;

  const metrics = new MetricsRegistry();
  const sorobanTx = new SorobanTransactionService(config);
  const ttlWorker = new TtlMaintenanceWorker({ config, repo, sorobanTx, metrics });
  ttlWorker.start();

  const app = createApp({
    config,
    repo,
    storage: storageAdapter,
    sorobanTx,
    ttlWorker,
    metrics,
  });

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
    },
    (info) => {
      logger.info(
        { port: info.port, network: config.stellarNetwork },
        `Veritag backend listening on http://localhost:${info.port} (${config.stellarNetwork})`,
      );
    },
  );

  function handleShutdown(signal: NodeJS.Signals): void {
    logger.info({ signal }, "Received shutdown signal, shutting down Veritag backend gracefully...");
    ttlWorker.stop();
    server.close(() => {
      void (async () => {
        await telemetry?.shutdown().catch((err) => {
          logger.warn({ err }, "Error shutting down OpenTelemetry SDK");
        });
        await repo.close?.().catch((err) => {
          logger.warn({ err }, "Error closing repository");
        });
        process.exit(0);
      })();
    });
  }

  process.on("SIGTERM", () => handleShutdown("SIGTERM"));
  process.on("SIGINT", () => handleShutdown("SIGINT"));
}

main().catch((err) => {
  console.error("Failed to start Veritag backend:", err);
  process.exit(1);
});
