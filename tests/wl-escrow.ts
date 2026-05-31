import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { WlEscrow } from "../target/types/wl_escrow";
import {
  createMint,
  createAssociatedTokenAccount,
  mintTo,
  getAccount,
  transfer,
} from "@solana/spl-token";
import { assert } from "chai";

describe("wl-escrow", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.WlEscrow as Program<WlEscrow>;

  const seller = anchor.web3.Keypair.generate();
  const buyer = anchor.web3.Keypair.generate();
  const funder = anchor.AnchorProvider.env().wallet.payer;

  let paymentMint: anchor.web3.PublicKey;
  let sellerAta: anchor.web3.PublicKey;
  let buyerAta: anchor.web3.PublicKey;
  let escrowPda: anchor.web3.PublicKey;
  let vault: anchor.web3.PublicKey;

  const AMOUNT = new anchor.BN(50_000_000);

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
    await fundWallet(seller.publicKey, 2 * anchor.web3.LAMPORTS_PER_SOL);
    await fundWallet(buyer.publicKey, 2 * anchor.web3.LAMPORTS_PER_SOL);

    paymentMint = await createMint(provider.connection, seller, seller.publicKey, null, 6);
    sellerAta = await createAssociatedTokenAccount(provider.connection, seller, paymentMint, seller.publicKey);
    buyerAta = await createAssociatedTokenAccount(provider.connection, buyer, paymentMint, buyer.publicKey);

    // Buyer gets payment tokens
    await mintTo(provider.connection, seller, paymentMint, buyerAta, seller.publicKey, 500_000_000);

    const buyerBal = await getAccount(provider.connection, buyerAta);
    assert(Number(buyerBal.amount) === 500_000_000);
  });

  // ==================== SCENARIO 1: Seller lists, buyer locks & confirms ====================
  it("Seller creates listing", async () => {
    [escrowPda] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("wl-escrow"), seller.publicKey.toBuffer()],
      program.programId
    );
    vault = anchor.utils.token.associatedAddress({ mint: paymentMint, owner: escrowPda });

    await program.methods
      .list(AMOUNT, { seller: {} })
      .accounts({
        maker: seller.publicKey, mint: paymentMint, vault: vault, escrow: escrowPda,
        systemProgram: anchor.web3.SystemProgram.programId,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
      } as any)
      .signers([seller])
      .rpc();

    const esc = await program.account.wlEscrow.fetch(escrowPda);
    assert(esc.maker.equals(seller.publicKey));
    assert(esc.status.open !== undefined);
  });

  it("Buyer locks payment", async () => {
    const balBefore = await getAccount(provider.connection, buyerAta);

    await program.methods
      .lock()
      .accounts({
        taker: buyer.publicKey, mint: paymentMint, escrow: escrowPda, vault: vault,
        takerAta: buyerAta, tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      } as any)
      .signers([buyer])
      .rpc();

    const esc = await program.account.wlEscrow.fetch(escrowPda);
    assert(esc.taker.equals(buyer.publicKey));
    assert(esc.status.locked !== undefined);

    const vaultBal = await getAccount(provider.connection, vault);
    assert(Number(vaultBal.amount) === 50_000_000);

    const balAfter = await getAccount(provider.connection, buyerAta);
    assert(Number(balAfter.amount) === Number(balBefore.amount) - 50_000_000);
  });

  it("Buyer confirms → seller gets paid", async () => {
    const sellerBalBefore = await getAccount(provider.connection, sellerAta);

    await program.methods
      .confirm()
      .accounts({
        signer: buyer.publicKey, seller: seller.publicKey, mint: paymentMint,
        escrow: escrowPda, vault: vault, sellerAta: sellerAta,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      } as any)
      .signers([buyer])
      .rpc();

    const sellerBalAfter = await getAccount(provider.connection, sellerAta);
    assert(Number(sellerBalAfter.amount) === Number(sellerBalBefore.amount) + 50_000_000);

    try {
      await program.account.wlEscrow.fetch(escrowPda);
      assert.fail("Escrow should be closed");
    } catch (e: any) {
      assert(e.message.includes("Account does not exist"));
    }
  });

  // ==================== SCENARIO 2: Buyer lists, buyer locks, buyer disputes ====================
  it("Buyer creates listing (I want WL)", async () => {
    [escrowPda] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("wl-escrow"), buyer.publicKey.toBuffer()],
      program.programId
    );
    vault = anchor.utils.token.associatedAddress({ mint: paymentMint, owner: escrowPda });

    // Mint more tokens to buyer
    await mintTo(provider.connection, seller, paymentMint, buyerAta, seller.publicKey, 100_000_000);

    await program.methods
      .list(AMOUNT, { buyer: {} })
      .accounts({
        maker: buyer.publicKey, mint: paymentMint, vault: vault, escrow: escrowPda,
        systemProgram: anchor.web3.SystemProgram.programId,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
      } as any)
      .signers([buyer])
      .rpc();

    const esc = await program.account.wlEscrow.fetch(escrowPda);
    assert(esc.maker.equals(buyer.publicKey));
    assert(esc.role.buyer !== undefined);
  });

  it("Buyer locks their own payment", async () => {
    const balBefore = await getAccount(provider.connection, buyerAta);

    // Buyer locks their own payment (they're the one paying)
    await program.methods
      .lock()
      .accounts({
        taker: buyer.publicKey, mint: paymentMint, escrow: escrowPda, vault: vault,
        takerAta: buyerAta, tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      } as any)
      .signers([buyer])
      .rpc();

    const esc = await program.account.wlEscrow.fetch(escrowPda);
    assert(esc.status.locked !== undefined);

    const vaultBal = await getAccount(provider.connection, vault);
    assert(Number(vaultBal.amount) === 50_000_000);

    const balAfter = await getAccount(provider.connection, buyerAta);
    assert(Number(balAfter.amount) === Number(balBefore.amount) - 50_000_000);
  });

  it("Buyer disputes → gets refund", async () => {
    const buyerBalBefore = await getAccount(provider.connection, buyerAta);

    await program.methods
      .dispute()
      .accounts({
        signer: buyer.publicKey, mint: paymentMint, escrow: escrowPda, vault: vault,
        buyerAta: buyerAta, tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      } as any)
      .signers([buyer])
      .rpc();

    const buyerBalAfter = await getAccount(provider.connection, buyerAta);
    assert(Number(buyerBalAfter.amount) === Number(buyerBalBefore.amount) + 50_000_000);

    try {
      await program.account.wlEscrow.fetch(escrowPda);
      assert.fail("Escrow should be closed");
    } catch (e: any) {
      assert(e.message.includes("Account does not exist"));
    }
  });

  // ==================== SCENARIO 3: Cancel ====================
  it("Maker cancels before lock", async () => {
    const maker3 = anchor.web3.Keypair.generate();
    await fundWallet(maker3.publicKey, 2 * anchor.web3.LAMPORTS_PER_SOL);

    const [ep] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("wl-escrow"), maker3.publicKey.toBuffer()],
      program.programId
    );
    const v = anchor.utils.token.associatedAddress({ mint: paymentMint, owner: ep });

    await program.methods
      .list(AMOUNT, { seller: {} })
      .accounts({
        maker: maker3.publicKey, mint: paymentMint, vault: v, escrow: ep,
        systemProgram: anchor.web3.SystemProgram.programId,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
      } as any)
      .signers([maker3])
      .rpc();

    await program.methods
      .cancel()
      .accounts({
        maker: maker3.publicKey, escrow: ep, vault: v,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      } as any)
      .signers([maker3])
      .rpc();

    try {
      await program.account.wlEscrow.fetch(ep);
      assert.fail("Escrow should be closed");
    } catch (e: any) {
      assert(e.message.includes("Account does not exist"));
    }
  });
});