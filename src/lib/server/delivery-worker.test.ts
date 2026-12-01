import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const db = { rpc: vi.fn() };
vi.mock("./billing", () => ({ adminClient: () => db }));
vi.mock("@/lib/domain/delivery", async (original) => ({
  ...(await original<typeof import("@/lib/domain/delivery")>()),
  emailConfig: () => ({ mode: "test", allowlist: [], apiKey: "re_test" }),
}));
import { runDeliveryWorker } from "./delivery";

// Legacy-provider jobs finish immediately without provider or PDF work.
const job = (n: number) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  provider: "brevo",
  lease_token: `10000000-0000-4000-8000-00000000000${n}`,
  attempts: 1,
});
function queue(
  batches: unknown[][],
  finishes: ({ message: string } | null)[] = [],
) {
  const finished: { id: string; state: string }[] = [];
  db.rpc.mockImplementation(
    async (name: string, args?: Record<string, string>) => {
      if (name === "run_due_web_reminders") return { data: 0, error: null };
      if (name === "claim_web_deliveries")
        return { data: batches.shift() ?? [], error: null };
      finished.push({ id: args!.target_delivery, state: args!.next_state });
      const error = finishes.shift() ?? null;
      return { data: !error, error };
    },
  );
  return finished;
}
afterEach(() => {
  db.rpc.mockReset();
  vi.restoreAllMocks();
});

describe("invoice delivery worker", () => {
  it("keeps claiming batches until the queue is empty", async () => {
    const finished = queue([[job(1), job(2)], [job(3)]]);
    const result = await runDeliveryWorker();
    expect(result.claimed).toBe(3);
    expect(finished.map((f) => f.state)).toEqual([
      "needs_review",
      "needs_review",
      "needs_review",
    ]);
  });

  it("continues the batch when saving one outcome fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    queue([[job(1), job(2)]], [{ message: "connection reset" }, null]);
    const result = await runDeliveryWorker();
    expect(result.outcomes).toEqual(["finish_failed", "needs_review"]);
    expect(log).toHaveBeenCalledOnce();
    expect(String(log.mock.calls[0][0])).toContain(job(1).id);
  });

  it("returns unstarted jobs to the queue near the time limit", async () => {
    let now = 0;
    const finished = queue([[job(1), job(2)], [job(3)]]);
    db.rpc.mockImplementationOnce(async () => {
      now = 41_000; // reminders took most of the run
      return { data: 0, error: null };
    });
    const result = await runDeliveryWorker(() => now);
    // The first claim happened before the budget check; nothing more is claimed.
    expect(result.claimed).toBe(0);
    expect(finished).toEqual([]);
    now = 0;
    const second = queue([[job(1), job(2)]]);
    let calls = 0;
    const clock = () => (++calls > 2 ? 41_000 : 0);
    const deferred = await runDeliveryWorker(clock);
    expect(deferred.claimed).toBe(2);
    expect(second.map((f) => f.state)).toEqual(["queued", "queued"]);
  });
});
