# Troubleshooting and FAQ

[Home](Home.md) · [Installation and setup](Installation-and-Setup.md) · [Usage guide](Usage-Guide.md)

## I cannot find my vault
Vaults belong to a browser profile and origin. Check the same profile, hostname, scheme and port. Another port or domain has separate storage.

## I forgot my passphrase
There is no password reset. The vault cannot be decrypted without its passphrase. Keep an encrypted backup and the original passphrase safe.

## A signed listing file was rejected
Use the original exported file. Editing signed content invalidates its signature. Check supported type, author binding, expiry and revision. A signature proves key control, not ownership or physical availability.

## I cannot unlock a restored vault
Restore into a new vault, then use its name and the backup passphrase. Newly created archive records have a local-clock restore window; legacy records do not receive an invented deadline.

## The port is occupied
Run `corepack pnpm run configure --port 4181`, then `corepack pnpm run doctor` and restart. The new port has separate browser storage.

## Does the demo send data to a marketplace?
No marketplace, account server, configured relay or automatic delivery is provided. Publishing downloads a signed file. Use fictional data and share only through a channel you choose.

## Where are remaining issues tracked?
See [project status](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/blob/main/docs/status/PROJECT_STATUS.md), [remaining work](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/blob/main/docs/development/REMAINING_WORK.md), and [GitHub issues](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/issues).
