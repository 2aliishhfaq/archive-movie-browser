# Adsterra integration for ReelBox

ReelBox loads Social Bar and Popunder as document-level singletons. The Native Banner uses one isolated, referrer-preserving iframe and one canonical container.

## Exact configured publisher units

- Popunder: `https://aarems.org/1/88e66ab7b14641fe6a744cb797541fb9`
- Social Bar: `https://bancadeltempoidea.org/14/10fad009d58c7ec558e405db6bf3466a`
- Native Banner: `https://bancadeltempoidea.org/21/58e04f4bf1f5bb00db9df46d9d7008b3`
- Native Banner container: `container-58e04f4bf1f5bb00db9df46d9d7008b3`

The Native Banner component is mounted exactly once. It moves the same DOM host and iframe between the browse anchor (above the footer) and the player-modal anchor (below Download Video). Moving the host preserves the iframe and provider script; it does not clone the zone or issue a second script request. A duplicate-ID guard stops the Native Banner loader unless exactly one matching container exists inside that isolated document.

## Responsive behaviour

- Mobile (up to 767px): full width, 90px minimum reserved height, 12px side gutters.
- Tablet/laptop (768–1919px): centered, 64rem max width, 110px minimum reserved height.
- Desktop/TV (1920px+): centered, 80rem max width (90rem on very wide panels), 130px minimum reserved height and overscan-safe `clamp(16px, 4vw, 64px)` padding.
- The iframe reports its actual creative height to the parent, capped at 400px, so larger creatives are not clipped by the reserved minimum height.

## Popunder and Social Bar

- Popunder uses `reelbox_popunder_last_ts` with a strict 600000ms cooldown. It is eligible only for browse/navigation controls; player, video, posters, episode controls, close buttons and Download Video are excluded.
- Social Bar is loaded once for the lifetime of the SPA. Its surface is kept below the player modal and inside TV overscan margins.
- Debug messages are emitted only when `?debug=1` is present.

## Display Banner

No separate classic Display Banner unit is configured. Classic Display Banner tags require their own publisher-generated `atOptions`, key, dimensions and invoke script; they cannot be derived from the Native Banner unit. Do not invent or reuse the Native Banner zone for a different format.

Confirm the website and each ad unit are Active/Approved in the Adsterra publisher dashboard. A successful script load is not itself proof of a billable impression; impression reporting is controlled by Adsterra.
