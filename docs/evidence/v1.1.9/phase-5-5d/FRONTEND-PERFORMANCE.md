# Phase 5.5D — Frontend Performance Report (Playwright 19×7)

Script: `tools/phase5-5d/frontend-19x7-benchmark.mjs`  
Raw data: [frontend-19x7-results.json](./frontend-19x7-results.json)

## Environment

- Playwright Core `1.66.1` + Chromium (`chromium-1260`)
- 19 routes × 7 viewports (`360x740`, `390x844`, `768x1024`, `1024x768`, `1366x768`, `1440x900`, `1920x1080`) = **133 checks**
- **Failed network requests**: **`0`**

## Real Findings

1. **Horizontal overflow at `1024x768` (5 / 133 checks)**:
   - All 5 Tenant Admin routes (`/admin/users`, `/admin/branding`, `/admin/ip-security`, `/admin/audit`, `/admin/settings`) overflow by `29px` (`1053 > 1024`) at `1024x768`.
   - Zero overflow on all other 6 viewports (`360x740`, `390x844`, `768x1024`, `1366x768`, `1440x900`, `1920x1080`) and zero overflow on all Super Admin / public / login routes.
   - Left unmodified to preserve the approved 200px sidebar layout pending UI review.
2. **CSP inline event handler console error**:
   - Helmet's default `script-src-attr 'none'` logs console violations for inline `on*` attributes (existing app behavior; preserved without relaxing CSP).
3. **Performance metrics at `1440x900`**:
   - Login: TTFB `0.5 ms`, DOM Ready `3.6 ms`, `1,445 bytes`, `6 reqs`
   - Super Admin Dashboard: TTFB `1.5 ms`, DOM Ready `8.3 ms`, `9,350 bytes`, `7 reqs`
   - Tenant Admin Users: TTFB `1.1 ms`, DOM Ready `6.3 ms`, `6,370 bytes`, `7 reqs`
   - Update Center: TTFB `13.7 ms`, DOM Ready `24.4 ms`, `31,917 bytes`, `8 reqs`
   - Media Library: TTFB `1.7 ms`, DOM Ready `10.0 ms`, `17,135 bytes`, `7 reqs`
