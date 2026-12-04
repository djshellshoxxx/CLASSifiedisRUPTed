# Installation and setup

[Home](Home.md) · [Usage guide](Usage-Guide.md) · [Troubleshooting](Troubleshooting-and-FAQ.md)

## Hosted demo
Open the [Pages demo](https://djshellshoxxx.github.io/CLASSifiedisRUPTed/) over HTTPS and choose **Open the demo**. Vault data is scoped to your browser profile and origin. Use a separate demo vault and fictional data.

## Run locally
Install Git, Node.js 22.18.0 or newer, and the repository-pinned pnpm 10.28.0 through Corepack.

```sh
git clone https://github.com/djshellshoxxx/CLASSifiedisRUPTed.git
cd CLASSifiedisRUPTed
git switch main
corepack pnpm install --frozen-lockfile
corepack pnpm run setup --non-interactive
corepack pnpm run doctor
corepack pnpm dev
```

Open the URL printed by `dev`, normally `http://127.0.0.1:4173/`. Use `pnpm run setup` and `pnpm run doctor`; bare names conflict with pnpm built-ins.

## Build
```sh
corepack pnpm run build
corepack pnpm preview
```

The static app should be hosted over HTTPS. No database, server account, Docker, relay or paid service is required for the current alpha. See the [CLI setup reference](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/blob/main/docs/CLI_SETUP.md).
