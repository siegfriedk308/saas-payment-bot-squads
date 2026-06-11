/**
 * squads.ts — Squads mode for the SaaS payment bot.
 *
 * Builds the same invoice payment as bot.ts, but instead of signing with a
 * hot wallet it prints a base58-encoded transaction that a Squads multisig
 * can import via Developers -> TX Builder -> "Import base58 encoded tx".
 *
 * No PRIVATE_KEY needed. Env vars:
 *
 *   VOTE_KEY=validator vote account public key
 *   SQUADS_VAULT=your squad address (the one in your app.squads.so URL)
 *   RPC_URL=optional, defaults to the public mainnet RPC
 *
 * Run with: yarn squads
 *
 * Differences from bot.ts, all required by multisig execution:
 *   - The vault is the only signer, so the stake pool DepositSol instruction
 *     is crafted directly (the JS helper can add an ephemeral signer).
 *   - No compute budget instructions (Squads adds its own; duplicates fail).
 *   - Pays balance_outstanding instead of amount_vsol, so partially paid
 *     invoices are handled correctly.
 *   - Swaps slightly more SOL than needed (+1%) because the vSOL price keeps
 *     rising while signatures are collected; leftover vSOL stays in the vault.
 */

import {
  AccountInfo,
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { utils } from "@coral-xyz/anchor";
import { getATAAddressSync } from "@saberhq/token-utils";
import { stakePoolInfo } from "@solana/spl-stake-pool";
import * as dotenv from "dotenv";
import vaultInvoicerIDL from "./IDL/vaultInvoicer.json";

const FIRST_INVOICE_EPOCH = 780;
const MAX_INVOICES_PER_TX = 6;
const DEPOSIT_MARGIN = 1.01;

dotenv.config();

const { VOTE_KEY, SQUADS_VAULT } = process.env;
const RPC_URL = process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com";

if (!VOTE_KEY) {
  throw Error("No VOTE_KEY set");
}
if (!SQUADS_VAULT) {
  throw Error("No SQUADS_VAULT set (your squad address from the app.squads.so URL)");
}

const STAKE_POOL_PROGRAM = new PublicKey(
  "SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy",
);
const STAKE_POOL_ADDRESS = new PublicKey(
  "Fu9BYC6tWBo1KMKaP3CFoKfRhqv9akmy3DuYwnCyWiyC",
);
const STAKE_POOL_MINT = new PublicKey(
  "vSoLxydx6akxyMD9XEcPvGYNGq6Nn66oqVb3UkGkei7",
);
const INVOICER_BASE_KEY = new PublicKey(
  "vocefgUvSTg7q4ZfeTLg2RAgeYN6V7t6rNVNb3dzrh1",
);
const SQUADS_V4_PROGRAM = new PublicKey(
  "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf",
);
const TOKEN_PROGRAM = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
);
const ATA_PROGRAM = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);
const INVOICER_PROGRAM = new PublicKey(vaultInvoicerIDL.address);

// anchor: global:pay_invoice (from IDL)
const PAY_INVOICE_DISC = Buffer.from("68063eefc5ced0dc", "hex");
// spl-stake-pool instruction enum
const DEPOSIT_SOL_TAG = 14;

interface Invoice {
  address: PublicKey;
  epoch: number;
  amountVsol: bigint;
  balanceOutstanding: bigint;
}

const u64le = (n: bigint | number): Buffer => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(n));
  return buffer;
};

const findInvoicerAddress = () => {
  const [key] = PublicKey.findProgramAddressSync(
    [new TextEncoder().encode("invoicer"), INVOICER_BASE_KEY.toBytes()],
    INVOICER_PROGRAM,
  );
  return key;
};

const findInvoiceAddress = (
  invoicer: PublicKey,
  voteAccount: PublicKey,
  epoch: number,
) => {
  const [key] = PublicKey.findProgramAddressSync(
    [
      new TextEncoder().encode("invoice"),
      invoicer.toBytes(),
      voteAccount.toBytes(),
      u64le(epoch),
    ],
    INVOICER_PROGRAM,
  );
  return key;
};

const parseInvoice = (address: PublicKey, data: Uint8Array): Invoice => {
  const view = new DataView(data.buffer, data.byteOffset + 72, 8 * 3);
  return {
    address,
    epoch: Number(view.getBigUint64(0, true)),
    amountVsol: view.getBigUint64(8, true),
    balanceOutstanding: view.getBigUint64(16, true),
  };
};

const getOutstandingInvoices = async (
  connection: Connection,
  voteAccount: PublicKey,
): Promise<Invoice[]> => {
  const invoicer = findInvoicerAddress();
  const currentEpoch = (await connection.getEpochInfo()).epoch;
  const epochs = Array.from(new Array(20), (_, i) => currentEpoch - i - 1);
  const addresses = epochs.map((epoch) =>
    findInvoiceAddress(invoicer, voteAccount, epoch),
  );
  const infos = await connection.getMultipleAccountsInfo(addresses);
  return infos
    .map((info, i) =>
      info ? parseInvoice(addresses[i], (info as AccountInfo<Buffer>).data) : null,
    )
    .filter((inv): inv is Invoice => !!inv)
    .filter(
      (inv) =>
        inv.balanceOutstanding > 0n && inv.epoch >= FIRST_INVOICE_EPOCH,
    )
    .sort((a, b) => a.epoch - b.epoch);
};

/** If the user pasted the multisig account, switch to its default vault. */
const resolveVaultAuthority = async (
  connection: Connection,
  address: PublicKey,
): Promise<PublicKey> => {
  const info = await connection.getAccountInfo(address);
  if (info && info.owner.equals(SQUADS_V4_PROGRAM)) {
    const [vault] = PublicKey.findProgramAddressSync(
      [
        new TextEncoder().encode("multisig"),
        address.toBytes(),
        new TextEncoder().encode("vault"),
        Buffer.from([0]),
      ],
      SQUADS_V4_PROGRAM,
    );
    console.log(
      `${address.toBase58()} is the multisig account — using its default vault ${vault.toBase58()} instead.`,
    );
    return vault;
  }
  return address;
};

const createAtaIdempotentIx = (
  payer: PublicKey,
  ata: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
): TransactionInstruction =>
  new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]), // CreateIdempotent
  });

/**
 * Hand-crafted spl-stake-pool DepositSol with the vault as the (only) funder
 * and signer. The library helper can introduce an ephemeral signer, which a
 * multisig import cannot provide.
 */
const depositSolIx = (
  vault: PublicKey,
  destinationAta: PublicKey,
  reserveStake: PublicKey,
  managerFeeAccount: PublicKey,
  lamports: bigint,
): TransactionInstruction => {
  const [withdrawAuthority] = PublicKey.findProgramAddressSync(
    [STAKE_POOL_ADDRESS.toBytes(), new TextEncoder().encode("withdraw")],
    STAKE_POOL_PROGRAM,
  );
  return new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM,
    keys: [
      { pubkey: STAKE_POOL_ADDRESS, isSigner: false, isWritable: true },
      { pubkey: withdrawAuthority, isSigner: false, isWritable: false },
      { pubkey: reserveStake, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: true, isWritable: true },
      { pubkey: destinationAta, isSigner: false, isWritable: true },
      { pubkey: managerFeeAccount, isSigner: false, isWritable: true },
      { pubkey: destinationAta, isSigner: false, isWritable: true }, // referral = destination
      { pubkey: STAKE_POOL_MINT, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([DEPOSIT_SOL_TAG]), u64le(lamports)]),
  });
};

const payInvoiceIx = (
  vault: PublicKey,
  invoicer: PublicKey,
  invoice: Invoice,
  source: PublicKey,
  vsolReserves: PublicKey,
): TransactionInstruction =>
  new TransactionInstruction({
    programId: INVOICER_PROGRAM,
    keys: [
      { pubkey: invoicer, isSigner: false, isWritable: false },
      { pubkey: invoice.address, isSigner: false, isWritable: true },
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: true, isWritable: false },
      { pubkey: vsolReserves, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([PAY_INVOICE_DISC, u64le(invoice.balanceOutstanding)]),
  });

const buildSquadsTx = async () => {
  const connection = new Connection(RPC_URL);
  const voteAccount = new PublicKey(VOTE_KEY);
  const vault = await resolveVaultAuthority(
    connection,
    new PublicKey(SQUADS_VAULT),
  );

  const allInvoices = await getOutstandingInvoices(connection, voteAccount);
  if (allInvoices.length === 0) {
    console.log(
      `No outstanding invoices for ${voteAccount.toBase58()} (checked the last 20 epochs). Nothing to pay!`,
    );
    return;
  }
  const invoices = allInvoices.slice(0, MAX_INVOICES_PER_TX);
  const totalOutstanding = invoices.reduce(
    (acc, inv) => acc + inv.balanceOutstanding,
    0n,
  );

  console.log(`Outstanding invoices for ${voteAccount.toBase58()}:`);
  for (const inv of invoices) {
    console.log(
      `  epoch ${inv.epoch}: ${Number(inv.balanceOutstanding) / 1e9} vSOL`,
    );
  }
  console.log(`  total: ${Number(totalOutstanding) / 1e9} vSOL`);
  if (allInvoices.length > invoices.length) {
    console.log(
      `  (${allInvoices.length - invoices.length} more invoice(s) didn't fit — run again after this one executes)`,
    );
  }

  const sourceAta = getATAAddressSync({
    mint: STAKE_POOL_MINT,
    owner: vault,
  });
  const balance = await connection
    .getTokenAccountBalance(sourceAta)
    .then((res) => BigInt(res.value.amount))
    .catch(() => null);

  const instructions: TransactionInstruction[] = [];

  const shortfall = totalOutstanding - (balance ?? 0n);
  if (shortfall > 0n) {
    const pool = await stakePoolInfo(connection, STAKE_POOL_ADDRESS);
    if (pool.solDepositAuthority) {
      throw Error(
        "The stake pool now has a SOL deposit authority — the SOL->vSOL swap cannot be built for a multisig.",
      );
    }
    const price = Number(pool.totalLamports) / Number(pool.poolTokenSupply);
    const depositLamports = BigInt(
      Math.ceil(Number(shortfall) * price * DEPOSIT_MARGIN),
    );
    console.log(
      `Vault holds ${Number(balance ?? 0n) / 1e9} vSOL — adding a ${Number(depositLamports) / 1e9} SOL -> vSOL swap (make sure the vault holds at least that much SOL).`,
    );
    if (balance === null) {
      instructions.push(
        createAtaIdempotentIx(vault, sourceAta, vault, STAKE_POOL_MINT),
      );
    }
    instructions.push(
      depositSolIx(
        vault,
        sourceAta,
        new PublicKey(pool.reserveStake),
        new PublicKey(pool.managerFeeAccount),
        depositLamports,
      ),
    );
  } else {
    console.log(
      `Paid from the ${Number(balance ?? 0n) / 1e9} vSOL already in the vault.`,
    );
  }

  const invoicer = findInvoicerAddress();
  const vsolReserves = getATAAddressSync({
    mint: STAKE_POOL_MINT,
    owner: invoicer,
  });
  for (const invoice of invoices) {
    instructions.push(
      payInvoiceIx(vault, invoicer, invoice, sourceAta, vsolReserves),
    );
  }

  const tx = new Transaction({
    feePayer: vault,
    recentBlockhash: (await connection.getLatestBlockhash()).blockhash,
  }).add(...instructions);
  const encoded = utils.bytes.bs58.encode(tx.serializeMessage());

  console.log("");
  console.log("Base58 transaction (paste into Squads TX Builder):");
  console.log("");
  console.log(encoded);
  console.log("");
  console.log("How to use it (Squads app):");
  console.log("  1. Open your Squad -> Developers -> TX Builder");
  console.log("  2. + Create transaction (any type, it's just a draft)");
  console.log(
    "  3. + Add instruction -> 'Import base58 encoded tx' -> paste the string above",
  );
  console.log(
    `  4. You should see ${instructions.length} instruction(s) - nothing needs to be deleted`,
  );
  console.log(
    "  5. Initiate, collect signatures, execute as a normal multisig transaction",
  );
};

buildSquadsTx();
