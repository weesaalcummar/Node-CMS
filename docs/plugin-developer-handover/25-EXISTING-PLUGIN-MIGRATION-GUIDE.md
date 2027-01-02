# Existing Plugin Migration Guide

SDK `1.0`/`1.1` plugins work without modification. To adopt widgets, guard `sdk.dashboard?.registerWidget(...)` and bump `sdkVersion` to `^1.2.0` only when required.
