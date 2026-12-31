# REC-15 — 20 Interrupted Restoration Scenarios (`RST-01` .. `RST-20`)

Executed across **SQLite**, **MariaDB 10.11**, and **MySQL 8.0** (**60 total executions**).

| ID | Scenario |
|----|----------|
| RST-01 | Create and verify complete baseline State A backup |
| RST-02 | Prepare independently identifiable State B |
| RST-03 | Create & verify pre-restoration safety backup of State B |
| RST-04 | Verify durable restoration journal created outside DB with no credentials |
| RST-05 | Interrupt immediately after safety backup creation |
| RST-06 | Interrupt during schema restoration |
| RST-07 | Interrupt during genuine record restoration after actual DB mutations |
| RST-08 | Interrupt during media restoration |
| RST-09 | Interrupt during config restoration |
| RST-10 | Interrupt during final verification before completion |
| RST-11 | Detect interrupted restoration automatically on real app startup & enable maintenance |
| RST-12 | Execute supported `rollback_to_safety` recovery to consistent State B |
| RST-13 | Verify recovery handles a second interruption during recovery itself |
| RST-14 | Verify complete database record integrity (exact State B digest) |
| RST-15 | Verify schema, indexes & tables consistency |
| RST-16 | Verify administrator authentication & dashboard accessibility after recovery |
| RST-17 | Verify media & plugin storage consistency |
| RST-18 | Verify recovery lock & maintenance cleanup |
| RST-19 | Verify accurate recovery journal & backup preservation |
| RST-20 | Perform subsequent complete backup & clean restoration to State A |
