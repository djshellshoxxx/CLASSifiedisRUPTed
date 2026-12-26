# Features and architecture

[Home](Home.md) · [Usage guide](Usage-Guide.md)

## Current alpha workflows
- **Browser vault:** Ed25519 identity, encrypted key storage, idle lock, encrypted row storage, backup and restore into a new vault.
- **Classified listings:** local draft editing, signed public projections, explicit export/import, peer verification, revision checks, history, archive and recovery.
- **Local barter:** bounded cycle suggestions, signed proposal and consent steps, local reservations and evidence-file exchange.
- **Privacy controls:** coarse-area preferences and optional position reduction to a coarse tile. Precise sharing is not implemented.
- **Local inbox:** accepted signed updates, read controls and preferences. Push and email delivery are not configured.
- **Public-file CLI:** verify, list, show and search selected signed files without opening browser vaults or network access.
- **Gated foundations:** money arithmetic, signed-consent core, feature catalog and experimental BlindMatch components. BlindMatch remains off.

## Boundaries
The browser is the primary client; signed files move only when a user chooses to exchange them. The alpha does not provide a public marketplace, central account, configured relay, automatic delivery, payment custody or atomic physical exchange. Local reservations do not coordinate inventory across devices.

The catalog contains 19 features, 150 modules and 1,345 dependency edges. Specification coverage, source presence and passing domain tests do not establish a complete end-to-end workflow. See the [project status](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/blob/main/docs/status/PROJECT_STATUS.md) and [README](https://github.com/djshellshoxxx/CLASSifiedisRUPTed#implemented-scope-and-limits).

## Screenshots
![ClassRupted desktop app entry](https://raw.githubusercontent.com/djshellshoxxx/CLASSifiedisRUPTed/main/docs/assets/classrupted-app-desktop.png)
![ClassRupted mobile app entry](https://raw.githubusercontent.com/djshellshoxxx/CLASSifiedisRUPTed/main/docs/assets/classrupted-app-mobile.png)
