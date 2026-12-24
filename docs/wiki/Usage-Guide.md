# Usage guide

[Home](Home.md) · [Installation and setup](Installation-and-Setup.md) · [Troubleshooting](Troubleshooting-and-FAQ.md)

## Create a local vault
Use a new vault name and strong passphrase. Keys and records stay in the browser profile for that origin. Lock the vault when finished. Keep the passphrase for encrypted-backup recovery; there is no reset service.

![ClassRupted browser demo on desktop](https://raw.githubusercontent.com/djshellshoxxx/CLASSifiedisRUPTed/main/docs/assets/classrupted-app-desktop.png)

## Create and share a listing
1. Save a draft and edit it while unpublished.
2. Review public fields before selecting **Publish signed file**.
3. The app downloads signed JSON. Choose how to transfer it; nothing is sent automatically.
4. The recipient imports the file into their own vault. A signature binds content to a key, but does not prove ownership or availability.
5. Editing a published item changes only this device until you select **Publish changes**; peers keep the previously signed file until then. To withdraw a listing, unpublish it and share the signed withdrawal evidence where available.

Use fictional items and values in the demo. It is not a public marketplace and does not process payments.

## Local barter
Exchange compatible listing and want files, then review bounded suggestions. Each participant separately checks the cycle, reserves their item, signs consent and shares evidence. Local holds do not coordinate devices or guarantee physical exchange.

## Backup and restore
Restore an encrypted backup into a new vault. Current backup covers registered domain records and identity, not complete media, outbox or device-rotation recovery. Review coverage and retain the original passphrase.

See the [barter walkthrough](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/blob/main/docs/BARTER_ALPHA.md), [value editing guide](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/blob/main/docs/LISTING_VALUE_EDITING.md), and [vault guide](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/blob/main/packages/vault/README.md).
