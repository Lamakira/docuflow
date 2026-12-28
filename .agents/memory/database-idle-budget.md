---
name: Database idle budget
description: Cost constraint for background polling and database-free verification
---

Idle database cost is a product constraint: recurring background scans should leave at least 30 minutes between runs, and visible-client fallback reads should be more than five minutes apart. Hidden tabs must not auto-refetch.

**Why:** The user reported production database compute staying active almost continuously because queries arrived within its five-minute sleep window. Exactly five-minute polling offers no safety margin.

**How to apply:** Preserve immediate command/mutation-driven updates and distinguish genuine active time-tracking writes from idle reads. Do not slow required active heartbeats in a way that loses time or evidence. Explain delayed background delivery rather than promising unchanged latency. Never point the database-resetting test harness at production. The desktop agent's heartbeat is one a minute while someone is at the computer (web-started Timers and Online depend on it) and every 30 minutes otherwise; do not slow it again.
