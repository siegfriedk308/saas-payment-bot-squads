# SaaS payment bot (with Squads support)

This is [SolanaVault/saas-payment-bot](https://github.com/SolanaVault/saas-payment-bot)
plus a **Squads mode** for validators that operate from a
[Squads](https://squads.so) multisig and therefore can't put a `PRIVATE_KEY`
in GitHub secrets. See [Squads mode](#squads-mode-multisigs) below.

This bot automates the payment of your SaaS invoices. To set it up, do the following:

1. Fork this repo
2. Add the env variables below to the repo **secrets** (in the repo settings -> Secrets and Variables -> secrets)
3. Keep the SOL balance of the payer wallet topped up and you never have to think about invoices again!

If you mark the repository as private and have a free Github account, please keep in mind that github stops cron automations after 60 days. You can circumvent this by making the repo public, paying a github subscription, or making a random commit at least every 60 days.

## Env vars

```
RPC_URL=your rpc url
PRIVATE_KEY=private key of payer wallet
VOTE_KEY=validator vote account public key
```

The payer wallet can be any wallet that pays the SaaS invoices, so it does not have to be a wallet connected to your validator. The private key should be in the `[1,2,3,...]` format.

You can of course run this script locally in your own environment as well.

## Containerized version

The main branch contains code to run the bot inside Github actions. If you want to automate the bot in your own containerised environment with more modern dev tools, @mindrunner created this PR that introduces significant changes to modernize and enhance the SaaS Payment Bot project, including improvements in build processes, deployment options, and code quality. Key updates include the introduction of Docker support, a shift to Node.js 24, improved environment configuration, and the addition of a recurring job feature via cron. Below is a categorized summary of the most important changes:

See PR here: https://github.com/SolanaVault/saas-payment-bot/pull/1

## Squads mode (multisigs)

If your validator is operated from a Squads multisig you can't (and shouldn't)
put a private key in GitHub secrets. Squads mode builds the exact same invoice
payment, but prints a **base58-encoded transaction** that you import into your
Squad instead of sending it:

```
RPC_URL=your rpc url            # optional, defaults to the public mainnet RPC
VOTE_KEY=validator vote account public key
SQUADS_VAULT=your squad address # the one in your app.squads.so URL
```

Then run locally:

```
yarn squads
```

The script looks up your outstanding invoices (last 20 epochs), checks the
vSOL balance of your squad vault, and prints a base58 string containing, as
needed: create the vault's vSOL token account, swap SOL → vSOL for any
shortfall (with a 1% buffer — the vSOL price keeps rising while signatures
are collected; leftover vSOL stays in your vault), and one `pay_invoice` per
outstanding invoice.

To execute it:

1. Open your Squad → **Developers** → **TX Builder**
2. **+ Create transaction** (any type — it's just a draft)
3. **+ Add instruction** → **Import base58 encoded tx** → paste the string
4. Nothing needs to be deleted (no compute budget instructions are included)
5. Initiate, collect signatures, and execute like any other multisig transaction

Notes:

- No private key is required or used anywhere in this mode.
- Invoices are issued every epoch, so re-run whenever you want to settle up.
  A maximum of 6 invoices are paid per transaction.
- Since signature collection can take a while, the transaction swaps slightly
  more SOL than strictly needed; the excess stays in your vault as vSOL.
- Make sure the vault holds enough SOL to cover the printed swap amount
  before executing.
