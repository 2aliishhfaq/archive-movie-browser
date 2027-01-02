# Adsterra zone setup for ReelBox

ReelBox mounts Popunder and Social Bar as document-level singletons. Native Banner placements are isolated in their own referrer-preserving frames.

## Existing configured zones

- Popunder: `VITE_ADSTERRA_POPUNDER_SCRIPT_URL`
- Social Bar: `VITE_ADSTERRA_SOCIAL_BAR_SCRIPT_URL`
- Existing Native Banner (footer only): `VITE_ADSTERRA_DISPLAY_BANNER_SCRIPT_URL` and `VITE_ADSTERRA_DISPLAY_BANNER_CONTAINER_ID`

The existing NativeBanner_1 code is used once, in the footer slot. Adsterra recommends unique scripts when one ad format is placed more than once; do not reuse this zone in other placements.

## Additional unique Native Banner placements

Create a separate Native Banner ad unit for each placement in the Adsterra publisher dashboard, then configure these Vercel environment variables:

- Player modal (one unique zone): `VITE_ADSTERRA_NATIVE_BANNER_MODAL_SCRIPT_URL`, `VITE_ADSTERRA_NATIVE_BANNER_MODAL_CONTAINER_ID`
- Shelf slots: `VITE_ADSTERRA_NATIVE_BANNER_SHELF_ZONES_JSON`

The shelf variable must be a JSON array with one unique script URL and matching container ID for every rendered shelf placement. For example:

```json
[
  {
    "placement": "shelf-2",
    "scriptUrl": "https://YOUR-ADSTERRA-HOST/YOUR-UNIQUE-ZONE",
    "containerId": "container-YOUR-UNIQUE-ZONE"
  },
  {
    "placement": "shelf-4",
    "scriptUrl": "https://YOUR-ADSTERRA-HOST/YOUR-OTHER-UNIQUE-ZONE",
    "containerId": "container-YOUR-OTHER-UNIQUE-ZONE"
  }
]
```

Replace every example with the exact code from Adsterra. Missing zones are intentionally skipped rather than duplicating another zone. Shelf ads are mounted after every second shelf; the modal ad appears below Download Video.

## Classic Display Banner

No separate classic Display Banner zone is currently configured. Classic display tags use their own publisher-generated `atOptions` and invoke script; they are not interchangeable with Native Banner tags. Obtain the exact Display Banner code, unique zone key, width, and height from Adsterra before enabling it. Each display zone must be isolated from other `atOptions` globals.

Use only exact generated tags from the Adsterra dashboard and confirm the website/ad unit status is Active/Approved before expecting impressions.
