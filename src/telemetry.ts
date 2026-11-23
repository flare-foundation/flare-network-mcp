let sdk: { shutdown(): Promise<void> } | undefined;

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  const { register } = await import("import-in-the-middle/register-hooks.mjs");
  register({ include: ["http", "node:http"] });

  const [{ NodeSDK }, { HttpInstrumentation }, { UndiciInstrumentation }] = await Promise.all([
    import("@opentelemetry/sdk-node"),
    import("@opentelemetry/instrumentation-http"),
    import("@opentelemetry/instrumentation-undici"),
  ]);
  const nodeSdk = new NodeSDK({
    instrumentations: [new HttpInstrumentation({ ignoreIncomingRequestHook: (req) => req.url === "/health" }), new UndiciInstrumentation()],
  });
  nodeSdk.start();
  sdk = nodeSdk;
}

export const shutdownTelemetry = async () => sdk?.shutdown();
