# Editing an optional declared value

The local listing editor supports draft, unpublished and published listings. Choose **Remove
declared value** and then **Save listing changes** to delete a stored value. The
amount field is disabled while removal is selected. Unchecking removal restores
the amount you were editing; cancelling or locking the vault discards the unsaved
removal. An empty amount alone never removes a stored value. An amount of `0`
remains a declared value, with its exact currency.

You can keep editing while a save is in progress. The submitted changes are saved,
and newer inputs remain in the editor with an unsaved-changes message. A later
save uses the confirmed listing revision and the currency displayed by the open
editor. Adding a value makes an empty amount require explicit removal; a delayed
save or list refresh does not discard your newer draft.

Saving changes only the local listing. For a listing published before, removal
creates an owner-only history snapshot marked as a material `value` change. Older
snapshots and signed files retain their original values. Republishing a wanted
or giveaway listing produces a new signed projection without the removed value.
Sale listings still require a declared value before publication; supply one before
republishing. An active inventory hold must be released or expire before editing.

## Alpha command contract

The existing `bazaar.listing.edit` command accepts an additive `removeValue`
boolean alongside its existing flat editable fields and `expectedRevision`:

- Omitted `value`, including a programmatic `undefined`, preserves the existing
  value. Omitted or false `removeValue` does not request removal.
- `removeValue: true` removes the optional value. It is not stored as listing data.
- A replacement `value` and `removeValue: true` together are rejected as
  `VALIDATION_FAILED`; the caller must choose one operation.
- A replacement amount remains a decimal minor-unit string. No conversion through
  a JavaScript number occurs, and zero is not treated as absence.

Ownership, optimistic revision checks, publication-state restrictions and active
inventory holds apply to removal exactly as to other local edits. Saving a
removal on a published listing updates the vault-local record only without
re-signing or bypassing publication validation; use **Publish changes** to
issue an updated signed file. The listing update, required history snapshot and
events commit together; failure preserves the previous listing. Public signed
schemas and backup record formats are unchanged.

This alpha command is not the broader proposed patch API in the canonical
listing-editing specification; buyer material-change offer reconfirmation
(`bazaar.offer.reconfirm`, `PS-011-04.R03`) is implemented in `packages/bazaar`
and wired in the PWA offers view.
