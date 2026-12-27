-- Internal replay evidence only. The normal case needs no value, and erasure
-- or expiry of the retained event also removes this history.
ALTER TABLE events ADD COLUMN pruned_delivery_destinations uuid[];
