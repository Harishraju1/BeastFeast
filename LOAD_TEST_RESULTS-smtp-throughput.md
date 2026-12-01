# Workshop load test — spread over 10 s

Run 2026-12-01T21:21:35.905Z on win32 x64, Node v26.1.0. next start (production build), in-memory auth store, real SMTP (STARTTLS + login) to a local test SMTP server (400 ms reply; limits none/min, none/day; queue configured 100000/min, 100000/day). Simulated Auth/database latency 120 ms per call. Arrivals: spread over 10 s. Every student in a stage shares one campus IP.

| Students at once | Sign-up success | Double-click handled | Email sent | Resend held | Signup p50 / p95 / p99 | Status p95 | API error rate | HTTP 429 | Email delay p50 / p95 | Peak server memory | Wall time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 307 / 1390 / 1454 ms | 163 ms | 0.0 % | 0 | 14783 / 27849 ms | 308 MB | 37.4 s |
| 250 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 535 / 1827 / 1846 ms | 1391 ms | 0.0 % | 0 | 53426 / 86166 ms | 358 MB | 95.9 s |
| 500 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 1863 / 2315 / 2346 ms | 1749 ms | 0.0 % | 0 | 108568 / 182844 ms | 490 MB | 195.9 s |
| 1000 | 100.0 % | 100.0 % | 100.0 % | 100.0 % | 2153 / 3643 / 3661 ms | 2591 ms | 0.7 % | 0 | 214391 / 357305 ms | 700 MB | 389 s |


| Students | Accepted by test SMTP server | Duplicate emails | Emails with a confirmation link | Refused (minute / day limit) | SMTP reply p50 / p95 |
| --- | --- | --- | --- | --- | --- |
| 100 | 100 (100.0 %) | 0 | 100 | 0 / 0 | 546 / 1539 ms |
| 250 | 250 (100.0 %) | 0 | 250 | 0 / 0 | 728 / 1647 ms |
| 500 | 500 (100.0 %) | 0 | 500 | 0 / 0 | 747 / 1827 ms |
| 1000 | 1000 (100.0 %) | 0 | 1000 | 0 / 0 | 1200 / 1851 ms |

Not covered here: Supabase Auth's password sign-in endpoint and the real SMTP server's inbox delivery (external services with their own limits). No real email is sent by this test.
