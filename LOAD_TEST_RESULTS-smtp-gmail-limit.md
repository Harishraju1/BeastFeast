# Workshop load test — spread over 10 s

Run 2026-12-01T21:36:09.979Z on win32 x64, Node v26.1.0. next start (production build), in-memory auth store, real SMTP (STARTTLS + login) to a local test SMTP server (400 ms reply; limits 600/min, 450/day; queue configured 600/min, 450/day). Simulated Auth/database latency 120 ms per call. Arrivals: spread over 10 s. Every student in a stage shares one campus IP.

| Students at once | Sign-up success | Double-click handled | Email sent | Resend held | Signup p50 / p95 / p99 | Status p95 | API error rate | HTTP 429 | Email delay p50 / p95 | Peak server memory | Wall time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1000 | 100.0 % | 100.0 % | 45.0 % | 100.0 % | 3689 / 7994 / 8019 ms | 2119 ms | 0.0 % | 0 | 118904 / 195153 ms | 615 MB | 450.1 s |


| Students | Accepted by test SMTP server | Duplicate emails | Emails with a confirmation link | Refused (minute / day limit) | SMTP reply p50 / p95 |
| --- | --- | --- | --- | --- | --- |
| 1000 | 450 (45.0 %) | 0 | 450 | 0 / 0 | 1280 / 1947 ms |

Not covered here: Supabase Auth's password sign-in endpoint and the real SMTP server's inbox delivery (external services with their own limits). No real email is sent by this test.
