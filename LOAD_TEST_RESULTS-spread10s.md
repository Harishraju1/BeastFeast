# Workshop load test — spread over 10 s

Run 2026-12-01T18:30:29.664Z on win32 x64, Node v26.1.0. next start (production build), in-memory auth store, mock email provider. Simulated Auth/database latency 120 ms per call. Arrivals: spread over 10 s. Every student in a stage shares one campus IP.

| Students at once | Sign-up success | Double-click handled | Email sent | Resend held | Signup p50 / p95 / p99 | Status p95 | API error rate | HTTP 429 | Email delay p50 / p95 | Peak server memory | Wall time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 285 / 1341 / 1511 ms | 189 ms | 0.0 % | 0 | 5958 / 6378 ms | 280 MB | 15.6 s |
| 250 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 351 / 1578 / 1725 ms | 309 ms | 0.0 % | 0 | 5937 / 6877 ms | 334 MB | 17.5 s |
| 500 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 1794 / 2114 / 2135 ms | 2188 ms | 0.0 % | 0 | 9410 / 11748 ms | 410 MB | 22 s |
| 750 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 1867 / 2314 / 2584 ms | 2174 ms | 0.0 % | 0 | 11472 / 11881 ms | 426 MB | 27.5 s |
| 1000 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 2343 / 4094 / 4195 ms | 2569 ms | 0.0 % | 0 | 11672 / 14240 ms | 510 MB | 27.9 s |

Not covered here: Supabase Auth's password sign-in endpoint and the real email provider (both external services with their own limits).
