# Workshop load test — spread over 10 s

Run 2026-12-01T21:43:53.788Z on win32 x64, Node v26.1.0. next start (production build), in-memory auth store, real SMTP (STARTTLS + login) to a local test SMTP server (400 ms reply; limits 600/min, 450/day; queue configured 600/min, 1000/day). Simulated Auth/database latency 120 ms per call. Arrivals: spread over 10 s. Every student in a stage shares one campus IP.

| Students at once | Sign-up success | Double-click handled | Email sent | Resend held | Signup p50 / p95 / p99 | Status p95 | API error rate | HTTP 429 | Email delay p50 / p95 | Peak server memory | Wall time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1000 | 100.0 % | 100.0 % | 45.0 % | 100.0 % | 2606 / 4673 / 5932 ms | 2254 ms | 0.3 % | 0 | 124967 / 193324 ms | 584 MB | 449.5 s |


| Students | Accepted by test SMTP server | Duplicate emails | Emails with a confirmation link | Refused (minute / day limit) | SMTP reply p50 / p95 |
| --- | --- | --- | --- | --- | --- |
| 1000 | 450 (45.0 %) | 0 | 450 | 0 / 84 | 1180 / 2232 ms |

Not covered here: Supabase Auth's password sign-in endpoint and the real SMTP server's inbox delivery (external services with their own limits). No real email is sent by this test.
