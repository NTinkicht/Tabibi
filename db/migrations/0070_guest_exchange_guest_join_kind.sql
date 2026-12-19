-- TAB-P1-02 slice 3: a guest who joins a virtual queue with a signed
-- single-use ticket receives one system-issued status exchange for the new
-- entry. Staff-issued phone and email exchanges keep requiring a staff actor.
ALTER TABLE guest_exchange_ids
  DROP CONSTRAINT guest_exchange_ids_contact_kind_check;
ALTER TABLE guest_exchange_ids
  ADD CONSTRAINT guest_exchange_ids_contact_kind_check
  CHECK (contact_kind IN ('phone', 'email', 'push', 'guest_join'));
ALTER TABLE guest_exchange_ids
  DROP CONSTRAINT guest_exchange_ids_issuer_required;
ALTER TABLE guest_exchange_ids
  ADD CONSTRAINT guest_exchange_ids_issuer_required
  CHECK (contact_kind IN ('push', 'guest_join') OR issued_by_user_id IS NOT NULL);
