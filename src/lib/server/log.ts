import "server-only";
// Structured server log for operational failures. Callers pass identifiers only:
// never request bodies, email addresses, secrets or provider payloads.
export function logFailure(
  event: string,
  details: Record<string, string | number | null | undefined>,
  error?: unknown,
) {
  const reason =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && "message" in error
        ? String((error as { message: unknown }).message)
        : undefined;
  console.error(
    JSON.stringify({
      level: "error",
      event,
      ...details,
      ...(reason ? { error: reason.slice(0, 300) } : {}),
      at: new Date().toISOString(),
    }),
  );
}
