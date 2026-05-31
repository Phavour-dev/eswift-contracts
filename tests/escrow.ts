import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Escrow } from "../target/types/escrow";
import {
  createMint,
  createAssociatedTokenAccount,
  mintTo,
  getAccount,
} from "@solana/spl-token";
import { assert } from "chai";

describe("escrow", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.Escrow as Program<Escrow>;

  // Your funded wallet (from ~/.config/solana/id.json)
  const funder = anchor.web3.Keypair.fromSecretKey(
    anchor.AnchorProvider.env().wallet.payer.secretKey
  );

  const maker = anchor.web3.Keypair.generate();
  const taker = anchor.web3.Keypair.generate();

  let mintA: anchor.web3.PublicKey;
  let mintB: anchor.web3.PublicKey;

  let makerAtaA: anchor.web3.PublicKey;
  let makerAtaB: anchor.web3.PublicKey;
  let takerAtaA: anchor.web3.PublicKey;
  let takerAtaB: anchor.web3.PublicKey;

  let vault: anchor.web3.PublicKey;
  let escrowPda: anchor.web3.PublicKey;
  let escrowBump: number;

  const AMOUNT_A = new anchor.BN(100_000_000);
  const AMOUNT_B = new anchor.BN(50_000_000);

  // Helper to fund a wallet from the funder
  async function fundWallet(wallet: anchor.web3.PublicKey, lamports: number) {
    const tx = new anchor.web3.Transaction().add(
      anchor.web3.SystemProgram.transfer({
        fromPubkey: funder.publicKey,
        toPubkey: wallet,
        lamports,
      })
    );
    await provider.sendAndConfirm(tx, [funder]);
  }

  before(async () => {
    // Fund test wallets from your main wallet
    await fundWallet(maker.publicKey, 2 * anchor.web3.LAMPORTS_PER_SOL);
    await fundWallet(taker.publicKey, 2 * anchor.web3.LAMPORTS_PER_SOL);
  });

  it("Creates token mints and accounts", async () => {
    mintA = await createMint(
      provider.connection,
      maker,
      maker.publicKey,
      null,
      6
    );

    mintB = await createMint(
      provider.connection,
      maker,
      maker.publicKey,
      null,
      6
    );

    makerAtaA = await createAssociatedTokenAccount(
      provider.connection,
      maker,
      mintA,
      maker.publicKey
    );

    takerAtaB = await createAssociatedTokenAccount(
      provider.connection,
      taker,
      mintB,
      taker.publicKey
    );

    await mintTo(
      provider.connection,
      maker,
      mintA,
      makerAtaA,
      maker.publicKey,
      100_000_000
    );

    await mintTo(
      provider.connection,
      maker,
      mintB,
      takerAtaB,
      maker.publicKey,
      50_000_000
    );

    const makerBalanceA = await getAccount(provider.connection, makerAtaA);
    assert(Number(makerBalanceA.amount) === 100_000_000);

    const takerBalanceB = await getAccount(provider.connection, takerAtaB);
    assert(Number(takerBalanceB.amount) === 50_000_000);
  });

  it("Maker creates escrow", async () => {
    [escrowPda, escrowBump] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("escrow"), maker.publicKey.toBuffer()],
      program.programId
    );

    vault = anchor.utils.token.associatedAddress({
      mint: mintA,
      owner: escrowPda,
    });

    await program.methods
      .make(AMOUNT_A, AMOUNT_B)
      .accounts({
        maker: maker.publicKey,
        mintA: mintA,
        mintB: mintB,
        makerAtaA: makerAtaA,
        vault: vault,
        escrow: escrowPda,
        systemProgram: anchor.web3.SystemProgram.programId,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
      } as any)
      .signers([maker])
      .rpc();

    const vaultBalance = await getAccount(provider.connection, vault);
    assert(Number(vaultBalance.amount) === 100_000_000);

    const makerBalanceA = await getAccount(provider.connection, makerAtaA);
    assert(Number(makerBalanceA.amount) === 0);

    const escrowAccount = await program.account.escrow.fetch(escrowPda);
    assert(escrowAccount.maker.equals(maker.publicKey));
    assert(escrowAccount.mintA.equals(mintA));
    assert(escrowAccount.mintB.equals(mintB));
    assert(escrowAccount.amountA.eq(AMOUNT_A));
    assert(escrowAccount.amountB.eq(AMOUNT_B));
  });

  it("Taker fulfills escrow", async () => {
    takerAtaA = anchor.utils.token.associatedAddress({
      mint: mintA,
      owner: taker.publicKey,
    });

    makerAtaB = anchor.utils.token.associatedAddress({
      mint: mintB,
      owner: maker.publicKey,
    });

    await program.methods
      .take()
      .accounts({
        taker: taker.publicKey,
        maker: maker.publicKey,
        escrow: escrowPda,
        mintA: mintA,
        mintB: mintB,
        vault: vault,
        takerAtaA: takerAtaA,
        takerAtaB: takerAtaB,
        makerAtaB: makerAtaB,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
        systemProgram: anchor.web3.SystemProgram.programId,
      } as any)
      .signers([taker])
      .rpc();

    const takerBalanceA = await getAccount(provider.connection, takerAtaA);
    assert(Number(takerBalanceA.amount) === 100_000_000);

    const makerBalanceB = await getAccount(provider.connection, makerAtaB);
    assert(Number(makerBalanceB.amount) === 50_000_000);

    const takerBalanceB = await getAccount(provider.connection, takerAtaB);
    assert(Number(takerBalanceB.amount) === 0);

    try {
      await program.account.escrow.fetch(escrowPda);
      assert.fail("Escrow account should be closed");
    } catch (e: any) {
      assert(e.message.includes("Account does not exist"));
    }
  });

  it("Maker cancels escrow", async () => {
    const maker2 = anchor.web3.Keypair.generate();
    await fundWallet(maker2.publicKey, 2 * anchor.web3.LAMPORTS_PER_SOL);

    const mintC = await createMint(
      provider.connection,
      maker2,
      maker2.publicKey,
      null,
      6
    );

    const maker2AtaC = await createAssociatedTokenAccount(
      provider.connection,
      maker2,
      mintC,
      maker2.publicKey
    );

    await mintTo(
      provider.connection,
      maker2,
      mintC,
      maker2AtaC,
      maker2.publicKey,
      100_000_000
    );

    const [escrowPda2] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("escrow"), maker2.publicKey.toBuffer()],
      program.programId
    );

    const vault2 = anchor.utils.token.associatedAddress({
      mint: mintC,
      owner: escrowPda2,
    });

    const mintD = await createMint(
      provider.connection,
      maker2,
      maker2.publicKey,
      null,
      6
    );

    await program.methods
      .make(new anchor.BN(100_000_000), new anchor.BN(50_000_000))
      .accounts({
        maker: maker2.publicKey,
        mintA: mintC,
        mintB: mintD,
        makerAtaA: maker2AtaC,
        vault: vault2,
        escrow: escrowPda2,
        systemProgram: anchor.web3.SystemProgram.programId,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
      } as any)
      .signers([maker2])
      .rpc();

    const vaultBefore = await getAccount(provider.connection, vault2);
    assert(Number(vaultBefore.amount) === 100_000_000);

    await program.methods
      .cancel()
      .accounts({
        maker: maker2.publicKey,
        escrow: escrowPda2,
        mintA: mintC,
        vault: vault2,
        makerAtaA: maker2AtaC,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      } as any)
      .signers([maker2])
      .rpc();

    const makerBalanceAfter = await getAccount(provider.connection, maker2AtaC);
    assert(Number(makerBalanceAfter.amount) === 100_000_000);

    try {
      await program.account.escrow.fetch(escrowPda2);
      assert.fail("Escrow account should be closed");
    } catch (e: any) {
      assert(e.message.includes("Account does not exist"));
    }

    try {
      await getAccount(provider.connection, vault2);
      assert.fail("Vault should be closed");
    } catch (e: any) {
      // Expected
    }
  });
});