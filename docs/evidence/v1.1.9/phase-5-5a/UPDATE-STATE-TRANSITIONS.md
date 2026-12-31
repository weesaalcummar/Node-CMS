# Update Center State Transitions (Verified in Phase 5.5A)

```text
idle / up_to_date
   │  checkForUpdates() -> HTTP 200 (Bearer auth)
   ▼
update_available  (availableCommitSha = <sha>, availableVersion = <semver>)
   │  downloadAndStageUpdate() -> HTTP 200 tarball (retries on 502)
   ▼
ready_for_activation  (downloadProgress = 100, pendingReleaseId = <releaseId>)
   │
   ├── plugin incompatible (manual / POST /super-admin/updates/git/activate / AutoUpdateScheduler)
   │      └── BLOCKED (remains on current CMS version; plugin_incompatible:<id>)
   │
   ├── concurrent activation lock active
   │      └── BLOCKED (exclusive PID lock)
   │
   └── plugin compatible & lock acquired
          ▼
       activated  (currentCommitSha = <sha>, downloadStage = 'activated', version synced)
          │  rollbackRelease()
          ▼
       rolled_back  (pointer + configStore.version restored to previous release)
```
