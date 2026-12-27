-- Run only when rolling back to a release from before the Shopify web pixel.
-- Stop the Shopify app first, or roll it back: any provision turns the pixel back on.
-- Then stop Connections, run this file, and start the older release. See "Rolling back" in shopify-app-bridge.md.
BEGIN;
-- An older release does not know these sources. It would take anything their public keys send.
UPDATE sources SET disabled_at = now() WHERE name = '__archway_shopify_pixel' AND disabled_at IS NULL;
COMMIT;
