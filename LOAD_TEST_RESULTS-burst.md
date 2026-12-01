# Workshop load test — all at the same instant

Run 2026-12-01T18:28:07.510Z on win32 x64, Node v26.1.0. next start (production build), in-memory auth store, mock email provider. Simulated Auth/database latency 120 ms per call. Arrivals: all at the same instant. Every student in a stage shares one campus IP.

| Students at once | Sign-up success | Double-click handled | Email sent | Resend held | Signup p50 / p95 / p99 | Status p95 | API error rate | HTTP 429 | Email delay p50 / p95 | Peak server memory | Wall time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 684 / 729 / 740 ms | 526 ms | 0.0 % | 0 | 6809 / 7132 ms | 315 MB | 9.4 s |
| 250 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 1873 / 2763 / 2767 ms | 646 ms | 0.0 % | 0 | 7175 / 9299 ms | 353 MB | 11.4 s |
| 500 | 100.0 % | 100.0 % | 100.0 % | 99.4 % | 2302 / 3439 / 3459 ms | 2350 ms | 1.0 % | 0 | 9825 / 12103 ms | 467 MB | 15.9 s |
| 750 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 4397 / 4753 / 4851 ms | 2415 ms | 5.3 % | 0 | 11727 / 12739 ms | 504 MB | 22 s |
| 1000 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 5885 / 6584 / 6696 ms | 6264 ms | 5.9 % | 0 | 14894 / 20488 ms | 537 MB | 28.4 s |

Not covered here: Supabase Auth's password sign-in endpoint and the real email provider (both external services with their own limits).
