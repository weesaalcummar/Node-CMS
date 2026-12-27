# BasketHunt Enterprise CMS v1.1.8 — Login & Sidebar UI Refinements Evidence

## 1. Login Page Branding
- Moved the organization/BasketHunt logo inside `.bh-auth-card` (`views/layouts/auth.njk`), centered above the sign-in and MFA headings with `24px` bottom margin.
- Removed `.bh-auth-top` and `.bh-auth-brand-box` floating container, border, and shadow.
- Preserved organization branding (`activeBranding.headerLogoUrl`), fallback (`/assets/images/baskethunt-wordmark.svg`), and responsive aspect ratio (`max-height: 40px; max-width: 220px; object-fit: contain`).

## 2. Computed Sidebar Dimensions (Before vs. After)

| Element / Property | Before (v1.1.7) | After (v1.1.8) |
| --- | --- | --- |
| Parent menu header height (single-line) | `28px` | **`32px`** |
| Parent font size | `10px` | **`11px`** |
| Submenu item height (single-line) | `26px` | **`30px`** |
| Submenu font size | `12px` | **`13px`** |
| Group bottom margin | `3px` | **`3px`** |
| Long label wrapping (`Module Center`) | Truncated (`nowrap`) | **Natural wrap (`white-space: normal`, no clipping)** |

## 3. Screenshots
### Before (v1.1.7)
- [Login (1440x900)](before/login-1440x900.png)
- [Expanded Sidebar (1440x900)](before/expanded-sidebar-1440x900.png)
- [Collapsed Sidebar (1440x900)](before/collapsed-sidebar-1440x900.png)
- [Module Center Long Labels (1440x900)](before/modules-long-labels-1440x900.png)
- [Mobile Navigation (390x844)](before/mobile-nav-390x844.png)

### After (v1.1.8)
- [Login (1440x900)](after/login-1440x900.png)
- [Expanded Sidebar (1366x768)](after/expanded-sidebar-1366x768.png)
- [Expanded Sidebar (1440x900)](after/expanded-sidebar-1440x900.png)
- [Expanded Sidebar (1920x1080)](after/expanded-sidebar-1920x1080.png)
- [Collapsed Sidebar (1440x900)](after/collapsed-sidebar-1440x900.png)
- [Module Center Long Labels (1440x900)](after/modules-long-labels-1440x900.png)
- [Mobile Navigation (390x844)](after/mobile-nav-390x844.png)
