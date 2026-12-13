-- A loyalty card can be redeemed once, and a booking can carry one redemption.
--
-- The redeem route read "which cards are already redeemed" and then inserted,
-- with nothing to stop two requests at the same moment both passing the check
-- and both getting a free walk from one card.
--
-- Safe to run more than once.

CREATE UNIQUE INDEX IF NOT EXISTS loyalty_redemptions_owner_card_key
    ON hunters_hounds.loyalty_redemptions (owner_id, card_index);
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_redemptions_booking_key
    ON hunters_hounds.loyalty_redemptions (booking_id);
