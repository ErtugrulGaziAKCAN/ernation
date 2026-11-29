# Spike: Durable Object CPU allowance (free plan)

Throwaway. Worker `ernation-spike-cpu` (deleted after the run) with a SQLite-backed DO `Burn`;
`/burn?ms=N&rpm=370` runs SHA-256 rounds inside the DO (`ms * rpm` rounds).
Workers clocks do not advance during pure CPU work, so the loop counts rounds, not time;
370 rounds/ms was calibrated (noisy: actual cpuTime is +-30%). The table lists the cpuTime Cloudflare reported.

| requested ms | run 1 cpu/wall ms | run 2 | run 3 | outcome |
|---|---|---|---|---|
| 5 | 4/8 | 5/9 | 9/13 | ok x3 |
| 50 | 100/110 | 55/58 | 47/51 | ok x3 |
| 500 | 697/714 | 549/555 | 977/995 | ok x3 |
| 5000 | 7475/8403 | 7426/8437 | 7461/8482 | ok x3 |
| 15000 | 22096/24840 | | | ok |
| 25000 | 32500/36672 | | | `exceededCpu`: "Durable Object exceeded its CPU time limit and was reset." |

Result: the free plan gives a DO about 30 s CPU per request; 500 ms is far inside it.
Decision: **yes**, the Workspace DO computes formula/rollup results server-side.
The calling Worker is a separate invocation and used 0-1 ms CPU throughout.
