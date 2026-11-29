# Queue

The queue module owns walk-in registration and the bounded receptionist lifecycle.

Receptionist and clinic-admin commands are clinic/session/entry scoped and support
`waiting -> checked_in -> called -> in_consultation -> completed`. A checked-in or
called entry may become `no_show`; a waiting, checked-in, or called entry may be
cancelled with a required patient/clinic source and operational reason. Commands
lock the session and entry in PostgreSQL, use durable actor-scoped idempotency
receipts, and emit metadata-only audit events. Partial unique indexes prevent more
than one called or in-consultation entry in a session.

Authorized priority overrides use the canonical optional `priority_order`, kept
separate from immutable `registration_order` and arrival `eligibility_order`.
Priority changes lock the session in PostgreSQL, require a metadata-only
operational reason, validate an optimistic queue version, persist an exact-retry
receipt, and audit both the prior and resulting priority cohort. Call selection
uses eligible priority entries first and normal eligibility order second.

Walk-in restore (`restore.ts`, `POST .../queue/[entryId]/restore`) returns a
cancelled or no-show walk-in entry to `waiting`, or to `checked_in` at a fresh
eligibility tail, for receptionist/clinic_admin with a reason and an idempotency
key; live priority is never carried back and appointment-backed entries are
refused (they restore through appointment recovery). Walk-in transfer
(`transfer.ts`, `POST .../queue/[entryId]/transfer`) moves a waiting, checked-in
or called walk-in entry to another planned/open/paused session of the same
doctor: the source is cancelled with a `transfer` cause in the audit event, and
the target entry is `waiting` (from waiting) or `checked_in` at the target tail
(from checked-in or called); called status and priority never carry over, and
consulting, terminal and appointment-backed entries are refused. ETA,
notifications and appointment-specific no-show rules remain outside this
bounded work unit.

Queue `call` and `cancel` commands write one provider-neutral `patient_called` /
`queue_entry_cancelled` outbox intent in the same transaction as the state change,
audit event and command receipt (`NotificationOutboxRepository.enqueueNextVersionInTransaction`).
The payload is `{locale}` only. An outbox failure rolls the whole command back, and an
exact retry is answered from the receipt without a second intent. Delivery, consent and
destination resolution stay downstream.

Walk-in registration with a phone or email writes one `queue_entry_created` intent in
the registration transaction (payload `{locale}` only; contact-less walk-ins write none),
so it commits or rolls back with the patient, entry, audit event and receipt.

Whole-session cancellation (`SessionService.command` `cancel`) likewise writes one `session_cancelled`
intent (payload `{locale}` only) per cascaded active entry in the same transaction; an outbox failure
rolls the cancellation back and an exact retry adds none.

Doctor delay `declare`/`update` (`SessionService.delay`) writes one `session_delayed` intent (payload
`{locale, delayMinutes}` only) per waiting, checked-in or called entry in the same transaction; `clear`
writes none, an outbox failure rolls the delay back and an exact retry adds none.

## Defer contract (TAB-P1-09, slice 1)

`defer-contract.ts` (`queue-defer/v1`) is the pure, database-free rule for the
receptionist defer workflow: `planQueueDeferral` accepts only a `checked_in` or
`called` entry in an `open` session, with clinic policy enabled, a permitted actor and
a 1..500 character reason. The plan keeps/returns the entry to `checked_in` at a fresh
eligibility tail, clears any priority slot and the called slot, never marks no-show and
requires an ETA source-epoch bump.

Slice 2 adds `defer.ts` (`QueueDeferService.defer`) and migration 0064
(`clinics.queue_defer_enabled`, default off). It locks the session then the entry,
reads the eligibility tail under lock, applies the plan, compacts the priority
cohort, bumps `queue_order_version` (the entry triggers move the ETA epoch), audits
`queue_entry.defer` with the reason and stores an idempotent receipt. Slice 3 exposes it as
`POST .../queue/[entryId]/defer` (body `{reason}`, `Idempotency-Key` header, reception
and clinic admin only). The UI is a later slice.
