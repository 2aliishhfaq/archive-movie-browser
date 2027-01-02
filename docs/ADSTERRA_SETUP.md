# Adsterra zone setup for ReelBox

ReelBox mounts Popunder and Social Bar as document-level singletons. Native Banner placements are isolated in their own referrer-preserving frames.

## Existing configured zones

- Popunder: `VITE_ADSTERRA_POPUNDER_SCRIPT_URL`
- Social Bar: `VITE_ADSTERRA_SOCIAL_BAR_SCRIPT_URL`
- Existing Native Banner (footer only): `VITE_ADSTERRA_DISPLAY_BANNER_SCRIPT_URL` and `VITE_ADSTERRA_DISPLAY_BANNER_CONTAINER_ID`

The existing NativeBanner_1 code is used once, in the footer slot. Do not reuse its zone in other placements: Adsterra recommends unique scripts when the same ad format is placed more than once so reporting remains accurate.

## Additional unique Native Banner placements

Create a separate Native Banner ad unit in the Adsterra publisher dashboard for each additional placement, then add the exact script URL and matching `container-<ZONE_ID>` ID to Vercel:

- Shelf placement (one unique zone): `VITE_ADSTERRA_NATIVE_BANNER_SHELF_SCRIPT_URL`, `VITE_ADSTERRA_NATIVE_BANNER_SHELF_CONTAINER_ID`
- Player modal (one unique zone): `VITE_ADSTERRA_NATIVE_BANNER_MODAL_SCRIPT_URL`, `VITE_ADSTERRA_NATIVE_BANNER_MODAL_CONTAINER_ID`

The shelf zone is mounted after every second shelf; the modal zone appears below Download Video. Missing zone configuration is intentionally skipped rather than duplicating the footer zone.

## Classic Display Banner

No separate classic Display Banner zone is currently configured. Classic display tags use their own publisher-generated `atOptions` and invoke script; they are not interchangeable with Native Banner tags. Obtain a separate display zone and its exact dimensions/tag from Adsterra before enabling it. Each display zone must be isolated from other `atOptions` globals.

Use only the exact generated tag from the Adsterra dashboard and confirm that the website/ad unit status is Active/Approved before expecting impressions.
