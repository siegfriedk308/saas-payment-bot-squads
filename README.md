# SaaS payment bot (with Squads support)

This is [SolanaVault/saas-payment-bot](https://github.com/SolanaVault/saas-payment-bot)
plus a **Squads mode** for validators that operate from a
[Squads](https://squads.so) multisig and therefore can't put a `PRIVATE_KEY`
in GitHub secrets. See [Squads mode](#squads-mode-multisigs) below.

> Note: the GitHub Actions workflow from the upstream repo lives in
> `.github/workflows-disabled/` here, so nothing runs automatically in this
> repo. If you want the automated single-wallet bot, use the upstream repo —
> Squads mode is run manually by design (a multisig has to collect signatures
> anyway).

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
put a private key anywhere. Squads mode builds the exact same invoice payment,
but instead of sending it, it prints a **base58-encoded transaction** that you
import into your Squad, where it goes through your normal propose → approve →
execute flow.

**No private key is required or used anywhere in this mode.** The script only
reads public on-chain data and prints text — it cannot move funds by itself.

### What the transaction does

The script looks up your validator's outstanding invoices (last 20 epochs) and
checks the vSOL balance of your squad vault. The printed transaction then
contains, only as needed:

1. Create the vault's vSOL token account (only if it doesn't exist yet)
2. Swap SOL → vSOL via the stake pool for any shortfall (only if the vault's
   vSOL doesn't cover the total)
3. One `pay_invoice` instruction per outstanding invoice (max 6 per transaction)

### Prerequisites

- [Node.js](https://nodejs.org) 18+ and `yarn` (or `npm`)
- Your **squad address** — open your Squad at `app.squads.so`; it's the
  address in the URL: `app.squads.so/squads/<THIS ADDRESS>/home`
- Your validator's **vote account** public key

### Step 1 — Run the script

```bash
git clone https://github.com/siegfriedk308/saas-payment-bot-squads.git
cd saas-payment-bot-squads
yarn install

VOTE_KEY=<your vote account> SQUADS_VAULT=<your squad address> yarn squads
```

You can also put the variables in a `.env` file instead:

```
VOTE_KEY=validator vote account public key
SQUADS_VAULT=your squad address   # the one in your app.squads.so URL
RPC_URL=your rpc url              # optional, defaults to the public mainnet RPC
```

### Step 2 — Read the output

The script prints a summary first — **check it before importing**:

```
Outstanding invoices for <vote account>:
  epoch 980: 0.030619114 vSOL
  ...
  total: 0.153559157 vSOL
Paid from the 8.670998512 vSOL already in the vault.

Base58 transaction (paste into Squads TX Builder):

<long base58 string>
```

If the vault's vSOL doesn't cover the total, you'll instead see a line like
`adding a 0.179344352 SOL -> vSOL swap` — **make sure the vault holds at least
that much SOL before executing**, or the transaction will fail.

### Step 3 — Import into Squads

1. Open your Squad → **Developers** → **TX Builder**
2. Click **+ Create transaction** (any type is fine — it's just a draft)
3. Click **+ Add instruction** → **Import base58 encoded tx**
4. Paste the base58 string and click **Next**
5. You should see the instructions from the summary (1–7 depending on your
   vault) — **nothing needs to be deleted**; no compute budget instructions
   are included
6. Save the draft, then initiate it, collect signatures from your members, and
   execute it like any other multisig transaction

### Troubleshooting

- **"Not a valid base58 string" on import** — almost always a stray space or
  newline from copy/paste. Copy the string again as a single unbroken line.
- **Simulation in TX Builder shows a blockhash error** — harmless; Squads
  re-signs with a fresh blockhash at execution time.
- **Execution fails with insufficient funds** — the vault's SOL balance
  dropped below the printed swap amount; top it up and re-execute, or re-run
  the script for a fresh transaction.
- **More than 6 invoices outstanding** — the script pays the oldest 6 and
  tells you how many remain; run it again after the first transaction
  executes.
- **You pasted the multisig address instead of the squad address** — the
  script detects this and automatically switches to the squad's default vault
  (it prints a note when it does).

### Good to know

- Invoices are issued every epoch, so re-run whenever you want to settle up.
- Signature collection takes time, and the vSOL/SOL price rises slightly
  every epoch — the swap therefore includes a 1% buffer. Any excess vSOL
  simply stays in your vault.
- Partially paid invoices are handled: the script pays the remaining balance,
  not the original invoice amount.
- The transaction can be verified instruction-by-instruction inside the TX
  Builder before anyone signs — nothing is hidden in the import.
